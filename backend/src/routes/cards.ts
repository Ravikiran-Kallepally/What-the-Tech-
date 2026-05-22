import { Router, Request, Response } from 'express';
import { z } from 'zod';
import pool from '../db';
import { requireAuth } from '../middleware/auth';
import { rowToCamel, rowsToCamel } from '../utils/camel';
import { getFriendIds } from './feed';

const router = Router();
router.use(requireAuth);

const CommentSchema = z.object({
  body: z.string().min(1).max(500),
});

// ── GET /cards/:id ────────────────────────────────────────────────────────────

router.get('/:id', async (req: Request, res: Response) => {
  const { id: cardId } = req.params;
  const userId = req.user!.id;

  const { rows: cardRows } = await pool.query(
    'SELECT * FROM cards WHERE id = $1 AND is_active = true',
    [cardId],
  );

  if (!cardRows[0]) {
    res.status(404).json({ error: 'Card not found' });
    return;
  }

  // Only show comments from the current user and their accepted friends
  const friendIds = await getFriendIds(userId);
  const visibleUserIds = [userId, ...friendIds];

  const { rows: commentRows } = await pool.query(
    `SELECT c.id, c.body, c.created_at, u.username, u.avatar_url
     FROM comments c
     JOIN users u ON u.id = c.user_id
     WHERE c.card_id = $1
       AND c.user_id = ANY($2::uuid[])
     ORDER BY c.created_at ASC`,
    [cardId, visibleUserIds],
  );

  res.json({
    card: rowToCamel(cardRows[0]),
    comments: rowsToCamel(commentRows),
  });
});

// ── POST /cards/:id/comments ──────────────────────────────────────────────────

router.post('/:id/comments', async (req: Request, res: Response) => {
  const parsed = CommentSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues });
    return;
  }

  const { id: cardId } = req.params;
  const userId = req.user!.id;

  // Verify card exists before inserting
  const { rows: cardCheck } = await pool.query(
    'SELECT 1 FROM cards WHERE id = $1 AND is_active = true',
    [cardId],
  );
  if (!cardCheck[0]) {
    res.status(404).json({ error: 'Card not found' });
    return;
  }

  const { rows } = await pool.query(
    `INSERT INTO comments (user_id, card_id, body)
     VALUES ($1, $2, $3)
     RETURNING id, body, created_at`,
    [userId, cardId, parsed.data.body],
  );

  res.status(201).json({ comment: rowToCamel(rows[0]) });
});

// ── DELETE /cards/:id/comments/:commentId ─────────────────────────────────────

router.delete('/:id/comments/:commentId', async (req: Request, res: Response) => {
  const { commentId } = req.params;
  const userId = req.user!.id;

  const result = await pool.query(
    'DELETE FROM comments WHERE id = $1 AND user_id = $2',
    [commentId, userId],
  );

  if (!result.rowCount) {
    res.status(404).json({ error: 'Comment not found or does not belong to you' });
    return;
  }

  res.status(204).end();
});

export default router;
