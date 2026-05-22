import Redis from 'ioredis';

const redis = new Redis(process.env.REDIS_URL!, {
  maxRetriesPerRequest: 3,
  retryStrategy: (times) => Math.min(times * 100, 3_000),
  lazyConnect: true,
});

redis.on('error', (err) => {
  console.error('[redis] Error:', err.message);
});

redis.on('connect', () => {
  console.log('[redis] Connected');
});

export default redis;
