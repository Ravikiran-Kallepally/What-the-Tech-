import { Router, Request, Response } from 'express';
import { z } from 'zod';
import pool from '../db';
import { requireAuth } from '../middleware/auth';
import { rowsToCamel } from '../utils/camel';

const router = Router();
router.use(requireAuth);

const SavedQuerySchema = z.object({
  cursor: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(5).max(30).default(20),
});

// ── GET /saved ────────────────────────────────────────────────────────────────
// Uses idx_swipes_user_saved partial index for fast pagination.

router.get('/', async (req: Request, res: Response) => {
  const parsed = SavedQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid query params', issues: parsed.error.issues });
    return;
  }

  const { cursor, limit } = parsed.data;
  const cursorTs = cursor ?? new Date().toISOString();
  const userId = req.user!.id;

  const { rows } = await pool.query(
    `SELECT
       c.id, c.source_type, c.source_url, c.source_name,
       c.headline, c.metadata, c.published_at,
       s.swiped_at
     FROM swipes s
     JOIN cards c ON c.id = s.card_id
     WHERE s.user_id  = $1
       AND s.direction = 'right'
       AND s.swiped_at < $2
     ORDER BY s.swiped_at DESC
     LIMIT $3`,
    [userId, cursorTs, limit],
  );

  const nextCursor = rows.length === limit
    ? (rows[rows.length - 1].swiped_at as string)
    : null;

  res.json({
    cards: rowsToCamel(rows),
    pagination: { nextCursor, hasMore: nextCursor !== null },
  });
});

export default router;
