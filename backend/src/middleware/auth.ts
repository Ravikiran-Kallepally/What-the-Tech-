import { Request, Response, NextFunction } from 'express';
import { verifyAccessToken } from '../utils/jwt';
import { rowToCamel } from '../utils/camel';
import pool from '../db';
import type { AuthUser } from '../types';

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const header = req.headers.authorization;

  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing or invalid Authorization header' });
    return;
  }

  const token = header.slice(7);

  try {
    const payload = verifyAccessToken(token);

    const { rows } = await pool.query(
      `SELECT id, email, username, display_name, avatar_url, is_sharing_on
       FROM users
       WHERE id = $1 AND is_active = true AND deleted_at IS NULL`,
      [payload.sub],
    );

    if (!rows[0]) {
      res.status(401).json({ error: 'Account not found or has been deactivated' });
      return;
    }

    req.user = rowToCamel<AuthUser>(rows[0]);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired access token' });
  }
}
