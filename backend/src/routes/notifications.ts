import { Router, Request, Response } from 'express';
import pool from '../db';
import { requireAuth } from '../middleware/auth';
import { rowsToCamel } from '../utils/camel';

const router = Router();
router.use(requireAuth);

// ── GET /notifications ────────────────────────────────────────────────────────

router.get('/', async (req: Request, res: Response) => {
  const userId = req.user!.id;

  const { rows } = await pool.query(
    `SELECT
       n.id,
       n.type,
       n.is_read,
       n.created_at,
       u.username     AS actor_username,
       u.avatar_url   AS actor_avatar_url,
       c.headline     AS card_headline
     FROM notifications n
     JOIN users u ON u.id = n.actor_id
     LEFT JOIN cards c ON c.id = n.card_id
     WHERE n.user_id = $1
     ORDER BY n.created_at DESC
     LIMIT 50`,
    [userId],
  );

  res.json({ notifications: rowsToCamel(rows) });
});

// ── PATCH /notifications/read-all ─────────────────────────────────────────────

router.patch('/read-all', async (req: Request, res: Response) => {
  await pool.query(
    'UPDATE notifications SET is_read = true WHERE user_id = $1 AND is_read = false',
    [req.user!.id],
  );

  res.status(204).end();
});

export default router;
