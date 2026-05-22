import { Router, Request, Response } from 'express';
import { z } from 'zod';
import pool from '../db';
import redis from '../redis';
import { hashPassword, verifyPassword } from '../utils/password';
import { signAccessToken, signRefreshToken, verifyRefreshToken } from '../utils/jwt';
import { sendPasswordResetEmail } from '../utils/email';
import { rowToCamel } from '../utils/camel';
import { requireAuth } from '../middleware/auth';

const router = Router();

// ── Zod schemas ───────────────────────────────────────────────────────────────

const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const SignupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  username: z
    .string()
    .min(3)
    .max(30)
    .regex(/^[a-zA-Z0-9_]+$/, 'Only letters, numbers, and underscores allowed'),
  displayName: z.string().min(1).max(50),
});

const RefreshSchema = z.object({
  refreshToken: z.string(),
});

const ForgotSchema = z.object({
  email: z.string().email(),
});

const ResetSchema = z.object({
  token: z.string().min(1),
  newPassword: z.string().min(8, 'Password must be at least 8 characters'),
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function issueTokens(userId: string) {
  return {
    accessToken: signAccessToken(userId),
    refreshToken: signRefreshToken(userId),
  };
}

// ── GET /auth/verify ──────────────────────────────────────────────────────────
// Called by SplashScreen to validate a stored JWT before routing to MainTabs.

router.get('/verify', requireAuth, (req: Request, res: Response) => {
  res.json({ user: req.user });
});

// ── GET /auth/check-username ──────────────────────────────────────────────────

router.get('/check-username', async (req: Request, res: Response) => {
  const username = (req.query.username as string) || '';

  if (username.length < 3) {
    res.status(400).json({ error: 'Username must be at least 3 characters' });
    return;
  }

  const { rows } = await pool.query(
    'SELECT 1 FROM users WHERE LOWER(username) = LOWER($1)',
    [username],
  );

  res.json({ available: rows.length === 0 });
});

// ── POST /auth/signup ─────────────────────────────────────────────────────────

router.post('/signup', async (req: Request, res: Response) => {
  const parsed = SignupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues });
    return;
  }

  const { email, password, username, displayName } = parsed.data;

  try {
    const password_hash = await hashPassword(password);

    const { rows } = await pool.query(
      `INSERT INTO users (email, username, display_name, password_hash, provider)
       VALUES (LOWER($1), $2, $3, $4, 'email')
       RETURNING id, email, username, display_name, avatar_url, is_sharing_on`,
      [email, username, displayName, password_hash],
    );

    const user = rowToCamel(rows[0]);
    res.status(201).json({ ...issueTokens(rows[0].id as string), user });
  } catch (err: unknown) {
    const pgErr = err as { code?: string; constraint?: string };
    if (pgErr.code === '23505') {
      const field = pgErr.constraint?.includes('email') ? 'Email' : 'Username';
      res.status(409).json({ error: `${field} is already taken` });
      return;
    }
    throw err;
  }
});

// ── POST /auth/login ──────────────────────────────────────────────────────────

router.post('/login', async (req: Request, res: Response) => {
  const parsed = LoginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues });
    return;
  }

  const { email, password } = parsed.data;

  const { rows } = await pool.query(
    `SELECT id, email, username, display_name, avatar_url, is_sharing_on, password_hash
     FROM users
     WHERE LOWER(email) = LOWER($1) AND is_active = true AND deleted_at IS NULL`,
    [email],
  );

  // Constant-time path: always run bcrypt even when no user found to prevent timing attacks
  const hash = rows[0]?.password_hash ?? '$2a$12$invalidhashpadding000000000000000000000000000000000000';
  const valid = await verifyPassword(password, hash);

  if (!rows[0] || !valid) {
    res.status(401).json({ error: 'Invalid email or password' });
    return;
  }

  const user = rowToCamel(rows[0]);
  res.json({ ...issueTokens(rows[0].id as string), user });
});

// ── POST /auth/google ─────────────────────────────────────────────────────────
// TODO: wire up google-auth-library once GOOGLE_CLIENT_ID is set in env.
// Stub returns 501 until then.

router.post('/google', async (_req: Request, res: Response) => {
  if (!process.env.GOOGLE_CLIENT_ID) {
    res.status(501).json({ error: 'Google OAuth not yet configured' });
    return;
  }
  // Full implementation placeholder:
  // const { OAuth2Client } = require('google-auth-library');
  // const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
  // const ticket = await client.verifyIdToken({ idToken: req.body.idToken, audience: process.env.GOOGLE_CLIENT_ID });
  // const { email, name, picture } = ticket.getPayload()!;
  // Upsert user, issue tokens
  res.status(501).json({ error: 'Google OAuth not yet configured' });
});

// ── POST /auth/apple ──────────────────────────────────────────────────────────
// TODO: wire up apple-signin-auth once APPLE_CLIENT_ID is set in env.

router.post('/apple', async (_req: Request, res: Response) => {
  if (!process.env.APPLE_CLIENT_ID) {
    res.status(501).json({ error: 'Apple Sign-In not yet configured' });
    return;
  }
  res.status(501).json({ error: 'Apple Sign-In not yet configured' });
});

// ── POST /auth/refresh ────────────────────────────────────────────────────────
// Issues a new access token. Rotates the refresh token (old one is blacklisted).

router.post('/refresh', async (req: Request, res: Response) => {
  const parsed = RefreshSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'refreshToken required' });
    return;
  }

  try {
    const payload = verifyRefreshToken(parsed.data.refreshToken);

    // Check blacklist by jti (JWT ID)
    const blacklisted = await redis.get(`blacklist:${payload.jti}`);
    if (blacklisted) {
      res.status(401).json({ error: 'Refresh token has been revoked' });
      return;
    }

    // Verify user still exists and is active
    const { rows } = await pool.query(
      'SELECT id FROM users WHERE id = $1 AND is_active = true AND deleted_at IS NULL',
      [payload.sub],
    );
    if (!rows[0]) {
      res.status(401).json({ error: 'Account not found' });
      return;
    }

    // Blacklist old token (rotation — prevents replay)
    const remainingTTL = payload.exp - Math.floor(Date.now() / 1000);
    if (remainingTTL > 0) {
      await redis.set(`blacklist:${payload.jti}`, '1', 'EX', remainingTTL);
    }

    res.json(issueTokens(payload.sub));
  } catch {
    res.status(401).json({ error: 'Invalid or expired refresh token' });
  }
});

// ── POST /auth/logout ─────────────────────────────────────────────────────────

router.post('/logout', async (req: Request, res: Response) => {
  const parsed = RefreshSchema.safeParse(req.body);

  if (parsed.success) {
    try {
      const payload = verifyRefreshToken(parsed.data.refreshToken);
      const remainingTTL = payload.exp - Math.floor(Date.now() / 1000);
      if (remainingTTL > 0) {
        await redis.set(`blacklist:${payload.jti}`, '1', 'EX', remainingTTL);
      }
    } catch {
      // Token already invalid — effectively logged out, no action needed
    }
  }

  res.status(204).end();
});

// ── POST /auth/forgot-password ────────────────────────────────────────────────

router.post('/forgot-password', async (req: Request, res: Response) => {
  const parsed = ForgotSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Valid email required' });
    return;
  }

  const { email } = parsed.data;

  const { rows } = await pool.query(
    `SELECT id, email FROM users
     WHERE LOWER(email) = LOWER($1) AND is_active = true AND deleted_at IS NULL`,
    [email],
  );

  if (rows[0]) {
    // Use a UUID as the reset token — unpredictable, no crypto debt
    const resetToken = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await pool.query(
      `UPDATE users SET reset_token = $1, reset_token_expires_at = $2 WHERE id = $3`,
      [resetToken, expiresAt, rows[0].id],
    );

    await sendPasswordResetEmail(rows[0].email as string, resetToken);
  }

  // Always 200 — never reveal whether the email exists (prevents enumeration)
  res.json({ message: 'If that email is registered, a reset link has been sent' });
});

// ── POST /auth/reset-password ─────────────────────────────────────────────────

router.post('/reset-password', async (req: Request, res: Response) => {
  const parsed = ResetSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', issues: parsed.error.issues });
    return;
  }

  const { token, newPassword } = parsed.data;

  const { rows } = await pool.query(
    `SELECT id FROM users
     WHERE reset_token = $1
       AND reset_token_expires_at > NOW()
       AND is_active = true`,
    [token],
  );

  if (!rows[0]) {
    res.status(400).json({ error: 'Reset token is invalid or has expired' });
    return;
  }

  const password_hash = await hashPassword(newPassword);

  await pool.query(
    `UPDATE users
     SET password_hash = $1, reset_token = NULL, reset_token_expires_at = NULL
     WHERE id = $2`,
    [password_hash, rows[0].id],
  );

  res.json({ message: 'Password updated successfully' });
});

export default router;
