import { Router, Request, Response } from 'express';
import { z } from 'zod';
import pool from '../db';
import redis from '../redis';
import { requireAuth } from '../middleware/auth';
import { rowsToCamel } from '../utils/camel';

const router = Router();
router.use(requireAuth);

const FRIEND_CACHE_TTL_SEC = 300;
// Placeholder UUID used when a user has zero friends to keep the ANY($1::uuid[]) param valid
const EMPTY_UUID = '00000000-0000-0000-0000-000000000000';

const FeedQuerySchema = z.object({
  cursor: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(5).max(30).default(20),
});

const SwipeSchema = z.object({
  cardId: z.string().uuid(),
  direction: z.enum(['left', 'right', 'skip']),
});

// ── Shared helper: resolve friend IDs (Redis cache → DB fallback) ─────────────

async function getFriendIds(userId: string): Promise<string[]> {
  const cacheKey = `friends:${userId}`;
  const cached = await redis.get(cacheKey);

  if (cached) return JSON.parse(cached) as string[];

  const { rows } = await pool.query(
    `SELECT addressee_id AS friend_id FROM connections
     WHERE requester_id = $1 AND status = 'accepted'
     UNION
     SELECT requester_id AS friend_id FROM connections
     WHERE addressee_id = $1 AND status = 'accepted'`,
    [userId],
  );

  const ids = rows.map((r) => r.friend_id as string);
  await redis.set(cacheKey, JSON.stringify(ids), 'EX', FRIEND_CACHE_TTL_SEC);
  return ids;
}

// ── GET /feed ─────────────────────────────────────────────────────────────────

router.get('/', async (req: Request, res: Response) => {
  const parsed = FeedQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid query params', issues: parsed.error.issues });
    return;
  }

  const { cursor, limit } = parsed.data;
  const cursorTs = cursor ?? new Date().toISOString();
  const userId = req.user!.id;

  const friendIds = await getFriendIds(userId);
  const friendParam = friendIds.length ? friendIds : [EMPTY_UUID];

  // Single round-trip: unseen cards + friend-save badge in one CTE query.
  // friend_saves aggregates right-swipes by accepted friends per card — always
  // computed fresh from the swipes table. No badge cache to invalidate on swipe.
  const { rows } = await pool.query(
    `WITH friend_saves AS (
       SELECT
         s.card_id,
         array_agg(u.username ORDER BY s.swiped_at DESC) AS friend_names,
         count(*)::int                                    AS friend_save_count
       FROM swipes s
       JOIN users u ON u.id = s.user_id
       WHERE s.user_id = ANY($1::uuid[])
         AND s.direction = 'right'
       GROUP BY s.card_id
     )
     SELECT
       c.id,
       c.source_type,
       c.source_url,
       c.source_name,
       c.headline,
       c.metadata,
       c.published_at,
       COALESCE(fs.friend_names,       ARRAY[]::text[]) AS friend_names,
       COALESCE(fs.friend_save_count,  0)               AS friend_save_count
     FROM cards c
     LEFT JOIN friend_saves fs ON fs.card_id = c.id
     WHERE c.is_active = true
       AND c.published_at < $2
       AND NOT EXISTS (
         SELECT 1 FROM swipes
         WHERE card_id = c.id AND user_id = $3
       )
     ORDER BY (fs.friend_save_count > 0) DESC, c.published_at DESC
     LIMIT $4`,
    [friendParam, cursorTs, userId, limit],
  );

  const nextCursor = rows.length === limit
    ? (rows[rows.length - 1].published_at as string)
    : null;

  res.json({
    cards: rowsToCamel(rows),
    pagination: { nextCursor, hasMore: nextCursor !== null },
  });
});

// ── POST /feed/swipe ──────────────────────────────────────────────────────────
// No Redis cache burst here — the friend-ID cache is connection-scoped, not
// swipe-scoped. Social badge data is computed fresh in SQL on every feed load.

router.post('/swipe', async (req: Request, res: Response) => {
  const parsed = SwipeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues });
    return;
  }

  const { cardId, direction } = parsed.data;
  const userId = req.user!.id;

  await pool.query(
    `INSERT INTO swipes (user_id, card_id, direction)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id, card_id) DO UPDATE SET direction = EXCLUDED.direction`,
    [userId, cardId, direction],
  );

  res.status(204).end();
});

export { getFriendIds };
export default router;
