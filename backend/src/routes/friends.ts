import { Router, Request, Response } from 'express';
import { z } from 'zod';
import pool from '../db';
import redis from '../redis';
import { requireAuth } from '../middleware/auth';
import { rowToCamel, rowsToCamel } from '../utils/camel';

const router = Router();
router.use(requireAuth);

// Bust both users' friend caches — called whenever the social graph changes
async function bustFriendCaches(...userIds: string[]): Promise<void> {
  if (userIds.length) {
    await Promise.all(userIds.map((id) => redis.del(`friends:${id}`)));
  }
}

// ── GET /friends ──────────────────────────────────────────────────────────────

router.get('/', async (req: Request, res: Response) => {
  const userId = req.user!.id;

  const { rows: accepted } = await pool.query(
    `SELECT u.id, u.username, u.display_name, u.avatar_url
     FROM connections c
     JOIN users u ON u.id = CASE
       WHEN c.requester_id = $1 THEN c.addressee_id
       ELSE c.requester_id
     END
     WHERE (c.requester_id = $1 OR c.addressee_id = $1)
       AND c.status = 'accepted'`,
    [userId],
  );

  const { rows: pending } = await pool.query(
    `SELECT u.id, u.username, u.display_name, u.avatar_url, c.id AS connection_id
     FROM connections c
     JOIN users u ON u.id = c.requester_id
     WHERE c.addressee_id = $1 AND c.status = 'pending'`,
    [userId],
  );

  res.json({
    accepted: rowsToCamel(accepted),
    pending: rowsToCamel(pending),
  });
});

// ── POST /friends/request ─────────────────────────────────────────────────────

router.post('/request', async (req: Request, res: Response) => {
  const parsed = z
    .object({ addresseeId: z.string().uuid() })
    .safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({ error: 'addresseeId (UUID) required' });
    return;
  }

  const { addresseeId } = parsed.data;
  const requesterId = req.user!.id;

  if (addresseeId === requesterId) {
    res.status(400).json({ error: 'Cannot follow yourself' });
    return;
  }

  // Verify target exists and is active
  const { rows: target } = await pool.query(
    'SELECT 1 FROM users WHERE id = $1 AND is_active = true AND deleted_at IS NULL',
    [addresseeId],
  );
  if (!target[0]) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO connections (requester_id, addressee_id, status)
       VALUES ($1, $2, 'pending')
       RETURNING id`,
      [requesterId, addresseeId],
    );

    await pool.query(
      `INSERT INTO notifications (user_id, type, actor_id)
       VALUES ($1, 'follow_request', $2)`,
      [addresseeId, requesterId],
    );

    res.status(201).json({ connectionId: rows[0].id });
  } catch {
    // idx_connections_pair unique violation — connection already exists
    res.status(409).json({ error: 'A connection with this user already exists' });
  }
});

// ── POST /friends/accept ──────────────────────────────────────────────────────

router.post('/accept', async (req: Request, res: Response) => {
  const parsed = z
    .object({ connectionId: z.string().uuid() })
    .safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({ error: 'connectionId (UUID) required' });
    return;
  }

  const { connectionId } = parsed.data;
  const userId = req.user!.id;

  const { rows } = await pool.query(
    `UPDATE connections
     SET status = 'accepted', updated_at = NOW()
     WHERE id = $1 AND addressee_id = $2 AND status = 'pending'
     RETURNING requester_id`,
    [connectionId, userId],
  );

  if (!rows[0]) {
    res.status(404).json({ error: 'Pending connection not found' });
    return;
  }

  const requesterId = rows[0].requester_id as string;

  // Graph changed — bust both users' friend-ID caches
  await bustFriendCaches(userId, requesterId);

  await pool.query(
    `INSERT INTO notifications (user_id, type, actor_id)
     VALUES ($1, 'follow_accepted', $2)`,
    [requesterId, userId],
  );

  res.status(204).end();
});

// ── DELETE /friends/:id ───────────────────────────────────────────────────────

router.delete('/:id', async (req: Request, res: Response) => {
  const otherId = req.params.id;
  const userId = req.user!.id;

  const result = await pool.query(
    `DELETE FROM connections
     WHERE ((requester_id = $1 AND addressee_id = $2)
         OR (requester_id = $2 AND addressee_id = $1))
       AND status = 'accepted'`,
    [userId, otherId],
  );

  if (!result.rowCount) {
    res.status(404).json({ error: 'Friendship not found' });
    return;
  }

  // Graph changed — bust both caches
  await bustFriendCaches(userId, otherId);

  res.status(204).end();
});

// ── GET /friends/discover ─────────────────────────────────────────────────────
// Uses idx_users_username_trgm — supports leading-wildcard ILIKE without full table scan.
// NOTE: this route must be defined BEFORE /:id to avoid Express matching 'discover' as an id.

router.get('/discover', async (req: Request, res: Response) => {
  const q = (req.query.q as string) || '';

  if (q.length < 2) {
    res.status(400).json({ error: 'Search query must be at least 2 characters' });
    return;
  }

  const userId = req.user!.id;

  const { rows } = await pool.query(
    `SELECT
       u.id, u.username, u.display_name, u.avatar_url,
       c.status AS connection_status
     FROM users u
     LEFT JOIN connections c ON (
       (c.requester_id = $2 AND c.addressee_id = u.id) OR
       (c.addressee_id = $2 AND c.requester_id = u.id)
     )
     WHERE u.username ILIKE $1
       AND u.id       != $2
       AND u.is_active = true
       AND u.deleted_at IS NULL
     LIMIT 20`,
    [`%${q}%`, userId],
  );

  res.json({ users: rowsToCamel(rows) });
});

// ── GET /friends/:id/profile ──────────────────────────────────────────────────

router.get('/:id/profile', async (req: Request, res: Response) => {
  const friendId = req.params.id;
  const userId = req.user!.id;

  // 1. Fetch friend's profile
  const { rows: userRows } = await pool.query(
    `SELECT id, username, display_name, avatar_url, is_sharing_on
     FROM users
     WHERE id = $1 AND is_active = true AND deleted_at IS NULL`,
    [friendId],
  );

  if (!userRows[0]) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  // 2. Verify an accepted friendship exists (uses idx_connections_requester / addressee)
  const { rows: connRows } = await pool.query(
    `SELECT 1 FROM connections
     WHERE ((requester_id = $1 AND addressee_id = $2)
         OR (requester_id = $2 AND addressee_id = $1))
       AND status = 'accepted'`,
    [userId, friendId],
  );

  if (!connRows[0]) {
    res.status(403).json({ error: 'You must be friends to view this profile' });
    return;
  }

  const friend = rowToCamel(userRows[0]);

  // 3. Privacy gate
  if (!userRows[0].is_sharing_on) {
    res.json({ user: friend, cards: null, sharingOff: true });
    return;
  }

  // 4. Fetch their saved cards
  const { rows: cardRows } = await pool.query(
    `SELECT c.id, c.source_type, c.source_url, c.source_name,
            c.headline, c.metadata, c.published_at, s.swiped_at
     FROM swipes s
     JOIN cards c ON c.id = s.card_id
     WHERE s.user_id   = $1
       AND s.direction = 'right'
     ORDER BY s.swiped_at DESC
     LIMIT 20`,
    [friendId],
  );

  res.json({ user: friend, cards: rowsToCamel(cardRows), sharingOff: false });
});

export default router;
