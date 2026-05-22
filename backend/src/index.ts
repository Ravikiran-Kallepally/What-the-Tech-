import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';

import pool  from './db';
import redis from './redis';

import authRouter          from './routes/auth';
import feedRouter          from './routes/feed';
import cardsRouter         from './routes/cards';
import savedRouter         from './routes/saved';
import friendsRouter       from './routes/friends';
import accountRouter       from './routes/account';
import notificationsRouter from './routes/notifications';

const app  = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

// ── Middleware ────────────────────────────────────────────────────────────────

app.use(cors({
  origin: process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',')
    : '*',
}));

app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(express.json());

// Tight rate limit on auth routes — prevents brute-force and enumeration
const authLimiter = rateLimit({
  windowMs:       15 * 60 * 1000, // 15 minutes
  max:            20,
  standardHeaders: true,
  legacyHeaders:  false,
  message:        { error: 'Too many requests — please try again in 15 minutes' },
});

// ── Health check (Railway uses this to verify the service is up) ──────────────

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', ts: new Date().toISOString() });
});

// ── Routes ────────────────────────────────────────────────────────────────────

app.use('/auth',          authLimiter, authRouter);
app.use('/feed',          feedRouter);
app.use('/cards',         cardsRouter);
app.use('/saved',         savedRouter);
app.use('/friends',       friendsRouter);
app.use('/account',       accountRouter);
app.use('/notifications', notificationsRouter);

// ── Centralised error handler ─────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[unhandled]', err.message, err.stack);
  res.status(500).json({ error: 'Internal server error' });
});

// ── Startup ───────────────────────────────────────────────────────────────────

async function start(): Promise<void> {
  // Fail fast if required env vars are missing — surfaces config problems at boot
  const required = [
    'DATABASE_URL',
    'REDIS_URL',
    'JWT_ACCESS_SECRET',
    'JWT_REFRESH_SECRET',
  ];
  for (const key of required) {
    if (!process.env[key]) {
      console.error(`[startup] Missing required env var: ${key}`);
      process.exit(1);
    }
  }

  // Verify database is reachable
  try {
    await pool.query('SELECT 1');
    console.log('[startup] PostgreSQL connected');
  } catch (err) {
    console.error('[startup] PostgreSQL connection failed:', err);
    process.exit(1);
  }

  // Connect Redis
  try {
    await redis.connect();
  } catch (err) {
    console.error('[startup] Redis connection failed:', err);
    process.exit(1);
  }

  const server = app.listen(PORT, () => {
    console.log(`[startup] WTT backend on port ${PORT} (${process.env.NODE_ENV})`);
  });

  // Graceful shutdown — Railway sends SIGTERM before killing the container
  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[shutdown] Received ${signal}, closing gracefully...`);
    server.close(async () => {
      await pool.end();
      await redis.quit();
      console.log('[shutdown] Done');
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
}

start().catch((err) => {
  console.error('[startup] Fatal error:', err);
  process.exit(1);
});
