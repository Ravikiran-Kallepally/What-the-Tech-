import { Router, Request, Response } from 'express';
import { z } from 'zod';
import pool from '../db';
import { requireAuth } from '../middleware/auth';
import { hashPassword, verifyPassword } from '../utils/password';
import { rowToCamel } from '../utils/camel';

const router = Router();
router.use(requireAuth);

// ── GET /account ──────────────────────────────────────────────────────────────

router.get('/', async (req: Request, res: Response) => {
  const userId = req.user!.id;

  const { rows } = await pool.query(
    `SELECT
       u.id, u.email, u.username, u.display_name, u.avatar_url, u.is_sharing_on,
       (SELECT count(*)::int FROM swipes
        WHERE user_id = u.id AND direction = 'right')       AS saved_count,
       (SELECT count(*)::int FROM notifications
        WHERE user_id = u.id AND is_read = false)           AS unread_count
     FROM users u
     WHERE u.id = $1`,
    [userId],
  );

  res.json({ user: rowToCamel(rows[0]) });
});

// ── PATCH /account ────────────────────────────────────────────────────────────

router.patch('/', async (req: Request, res: Response) => {
  const parsed = z
    .object({
      displayName: z.string().min(1).max(50).optional(),
      avatarUrl:   z.string().url().nullable().optional(),
    })
    .safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues });
    return;
  }

  const { displayName, avatarUrl } = parsed.data;
  const userId = req.user!.id;

  const { rows } = await pool.query(
    `UPDATE users
     SET
       display_name = COALESCE($1, display_name),
       avatar_url   = CASE WHEN $2::text IS NOT NULL THEN $2 ELSE avatar_url END,
       updated_at   = NOW()
     WHERE id = $3
     RETURNING id, email, username, display_name, avatar_url, is_sharing_on`,
    [displayName ?? null, avatarUrl ?? null, userId],
  );

  res.json({ user: rowToCamel(rows[0]) });
});

// ── PATCH /account/password ───────────────────────────────────────────────────

router.patch('/password', async (req: Request, res: Response) => {
  const parsed = z
    .object({
      currentPassword: z.string().min(1),
      newPassword:     z.string().min(8, 'New password must be at least 8 characters'),
    })
    .safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues });
    return;
  }

  const { currentPassword, newPassword } = parsed.data;
  const userId = req.user!.id;

  const { rows } = await pool.query(
    'SELECT password_hash, provider FROM users WHERE id = $1',
    [userId],
  );

  if (!rows[0]?.password_hash) {
    res.status(400).json({ error: 'This account uses social login — no password to change' });
    return;
  }

  const valid = await verifyPassword(currentPassword, rows[0].password_hash as string);
  if (!valid) {
    res.status(400).json({ error: 'Current password is incorrect' });
    return;
  }

  const newHash = await hashPassword(newPassword);
  await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [newHash, userId]);

  res.json({ message: 'Password updated successfully' });
});

// ── PATCH /account/privacy ────────────────────────────────────────────────────

router.patch('/privacy', async (req: Request, res: Response) => {
  const parsed = z
    .object({ isSharingOn: z.boolean() })
    .safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({ error: 'isSharingOn (boolean) required' });
    return;
  }

  const userId = req.user!.id;

  const { rows } = await pool.query(
    `UPDATE users
     SET is_sharing_on = $1, updated_at = NOW()
     WHERE id = $2
     RETURNING id, username, display_name, avatar_url, is_sharing_on`,
    [parsed.data.isSharingOn, userId],
  );

  res.json({ user: rowToCamel(rows[0]) });
});

// ── DELETE /account ───────────────────────────────────────────────────────────
// Soft delete: scrubs PII immediately in this request.
// A nightly Python worker (pii_scrub_worker.py) later hard-deletes the relational
// rows (swipes, connections, comments, notifications) once deletedAt is > 7 days old.
// This keeps the HTTP response fast and avoids locking the DB on a cascade delete.

router.delete('/', async (req: Request, res: Response) => {
  const userId = req.user!.id;

  await pool.query(
    `UPDATE users SET
       is_active              = false,
       deleted_at             = NOW(),
       email                  = 'deleted_' || id || '@wtt.invalid',
       username               = 'deleted_' || id,
       display_name           = 'Deleted User',
       avatar_url             = NULL,
       password_hash          = NULL,
       reset_token            = NULL,
       reset_token_expires_at = NULL,
       updated_at             = NOW()
     WHERE id = $1`,
    [userId],
  );

  res.status(204).end();
});

export default router;
