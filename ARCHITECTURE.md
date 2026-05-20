# What the Tech (WTT) — System Architecture

## Product Overview

"What the Tech" is a mobile-first tech news and startup discovery aggregator.
Core mechanic: a Tinder-style swipe interface for bite-sized tech news cards.
Users swipe right to save, left to dismiss. A privacy-first social layer lets
users follow friends and see what their network is saving.

---

## High-Level System Diagram

```
┌─────────────────────────────────────────────────────────────────────┐
│                         CLIENTS                                     │
│              React Native (Expo) — iOS & Android                    │
│         60fps swipe UI · Optimistic state · TypeScript              │
└───────────────────────────┬─────────────────────────────────────────┘
                            │ REST / JSON
                            ▼
┌─────────────────────────────────────────────────────────────────────┐
│                    MAIN APP BACKEND                                  │
│                  Node.js + Express (TypeScript)                      │
│   Auth · Session delivery · Feed API · Friend graph · Swipe writes  │
└──────────┬───────────────────────────────────┬──────────────────────┘
           │ SQL (pg)                          │ Cache (ioredis)
           ▼                                  ▼
┌─────────────────────┐            ┌─────────────────────┐
│     PostgreSQL      │            │        Redis         │
│  Users, Cards,      │            │  Friend ID cache     │
│  Swipes, Connections│            │  (5-min TTL)         │
│  JSONB card metadata│            └─────────────────────┘
└─────────────────────┘
           ▲
           │ INSERT (asyncpg)
           │
┌─────────────────────────────────────────────────────────────────────┐
│                   AI INGESTION PIPELINE                              │
│                Python background worker (asyncio)                    │
│  feedparser → raw text → Gemini 2.0 Flash → Pydantic validation      │
│  → structured card JSON → PostgreSQL INSERT ON CONFLICT DO NOTHING   │
│                                                                      │
│  Sources: TechCrunch RSS · The Verge RSS · Ars Technica RSS          │
│           YC Startup Directory (scraper)                             │
└─────────────────────────────────────────────────────────────────────┘
```

---

## Technology Stack

| Layer              | Technology                                      |
|--------------------|-------------------------------------------------|
| Mobile Frontend    | React Native (TypeScript) + Expo                |
| Animations         | react-native-reanimated v3 (UI thread worklets) |
| Gestures           | react-native-gesture-handler                    |
| App Backend        | Node.js + Express (TypeScript)                  |
| AI / Ingestion     | Python 3.12 + asyncio + Google Gemini API       |
| Validation         | Pydantic v2 (Python) · Zod (Node.js)            |
| Database           | PostgreSQL (JSONB for card metadata)            |
| Cache              | Redis (friend graph, feed TTLs)                 |
| RSS Parsing        | feedparser (Python)                             |
| DB Drivers         | asyncpg (Python) · node-postgres / pg (Node.js) |

---

## Database Schema

### users
```sql
id               UUID  PRIMARY KEY
email            TEXT  UNIQUE NOT NULL
username         TEXT  UNIQUE NOT NULL
display_name     TEXT  NOT NULL
avatar_url       TEXT
is_sharing_on    BOOLEAN  DEFAULT false
created_at       TIMESTAMPTZ
updated_at       TIMESTAMPTZ
```

### cards
```sql
id           UUID  PRIMARY KEY
source_type  TEXT  CHECK (IN 'news', 'yc_startup')
source_url   TEXT  UNIQUE NOT NULL          -- deduplication key
source_name  TEXT  NOT NULL
headline     TEXT  NOT NULL                 -- AI-rewritten, max 80 chars
metadata     JSONB NOT NULL DEFAULT '{}'
  -- news shape:      { bullet_points[3], tags[], reading_time_sec, image_url }
  -- yc_startup shape:{ bullet_points[3], tags[], batch, stage, one_liner }
published_at TIMESTAMPTZ NOT NULL
ingested_at  TIMESTAMPTZ DEFAULT NOW()
is_active    BOOLEAN  DEFAULT true
```

### swipes
```sql
id         UUID  PRIMARY KEY
user_id    UUID  REFERENCES users(id) ON DELETE CASCADE
card_id    UUID  REFERENCES cards(id) ON DELETE CASCADE
direction  TEXT  CHECK (IN 'left', 'right', 'skip')
swiped_at  TIMESTAMPTZ DEFAULT NOW()
UNIQUE (user_id, card_id)
```

### connections
```sql
id           UUID  PRIMARY KEY
requester_id UUID  REFERENCES users(id) ON DELETE CASCADE
addressee_id UUID  REFERENCES users(id) ON DELETE CASCADE
status       TEXT  CHECK (IN 'pending', 'accepted', 'blocked')
created_at   TIMESTAMPTZ
updated_at   TIMESTAMPTZ
UNIQUE (requester_id, addressee_id)
```

### Critical Indexes
```sql
-- Feed scan: active cards by recency (partial index)
CREATE INDEX idx_cards_feed          ON cards(published_at DESC) WHERE is_active = true;

-- Feed exclusion: has this user already seen this card?
CREATE INDEX idx_swipes_user_card    ON swipes(user_id, card_id);

-- Friend activity: who saved this card?
CREATE INDEX idx_swipes_card_right   ON swipes(card_id, user_id) WHERE direction = 'right';

-- User's saved bookmarks
CREATE INDEX idx_swipes_user_right   ON swipes(user_id, swiped_at DESC) WHERE direction = 'right';

-- Bidirectional friend lookups
CREATE INDEX idx_connections_req     ON connections(requester_id, status);
CREATE INDEX idx_connections_addr    ON connections(addressee_id, status);

-- Full-text / tag search on card metadata
CREATE INDEX idx_cards_metadata_gin  ON cards USING GIN(metadata);
```

---

## AI Ingestion Pipeline

### Flow
```
RSS Feed / YC Directory
        │
        ▼ feedparser.parse()
Raw article text (title + summary + body, capped at 4000 chars)
        │
        ▼ google.generativeai (Gemini 2.0 Flash)
           response_mime_type = "application/json"
           response_schema    = { headline, bullet_points[3], tags[], reading_time_sec, source_type }
           temperature        = 0.2
        │
        ▼ Pydantic CardPayload validation
           - headline: 10–80 chars, no clickbait prefixes
           - bullet_points: exactly 3, each 20–120 chars
           - tags: 1–5 items
        │
        ▼ asyncpg INSERT
           ON CONFLICT (source_url) DO NOTHING   ← idempotent
```

### Retry Strategy
- tenacity: 3 attempts, exponential backoff (1s → 8s)
- Validation failures are logged and the card is discarded (not retried)
- 20 articles per feed per run (prevents thundering herd on Gemini quota)

---

## Feed API Design

### GET /feed

**Query params:** `cursor` (ISO datetime, defaults to NOW) · `limit` (5–30, default 20)

**Algorithm:**
1. Resolve friend IDs from Redis (5-min TTL) or Postgres fallback
2. Single SQL query with CTE:
   - `friend_saves` CTE: aggregate right-swipes by accepted friends, grouped by card
   - Outer query: active cards the current user has NOT seen, LEFT JOINed with friend saves
   - Sort: friend-validated cards surfaced first, then pure recency (published_at DESC)
   - Cursor on `published_at` (stable under concurrent inserts, unlike OFFSET)
3. Flatten JSONB metadata to top-level fields in JSON response
4. Return `nextCursor` for infinite-scroll pagination

**Why NOT EXISTS over LEFT JOIN / NOT IN:**
- `NOT EXISTS` with `(user_id, card_id)` index short-circuits on first match
- `NOT IN` loads the full subquery result set into memory
- At scale (power user with 50k swipes), the difference is significant

**Target latency:** < 200ms p95

### POST /feed/swipe

- `ON CONFLICT (user_id, card_id) DO UPDATE` — idempotent, handles client retries
- On `direction = 'right'`: burst Redis friend-cache for all accepted friends
  so their feeds immediately reflect the new save

---

## React Native Swipe Interface

### Component Hierarchy
```
SwipeFeed                        ← manages card stack state, pagination trigger
  └── SwipeCard (×3 in stack)   ← animated card, gesture handler
        ├── PanGestureHandler    ← active on top card only
        ├── CardFront            ← headline, bullets, tags, friend badge
        └── Swipe indicators    ← SAVE (green) / SKIP (red) overlays
```

### Animation Strategy
- All gesture math runs in `useAnimatedGestureHandler` worklets (UI thread)
- Zero JS bridge crossings during a drag = guaranteed 60fps
- Rotation interpolated from translateX: ±15° at screen edges
- Cards beneath top card: scaled down (0.95, 0.90) and offset downward (+10px per level)
- Swipe-out: `withTiming` exit at 220ms
- Snap-back: `withSpring` (damping 15, stiffness 120)

### Swipe Thresholds
```
Distance threshold:  35% of screen width   (SWIPE_THRESHOLD)
Velocity threshold:  800 px/s              (VELOCITY_THRESHOLD)
Trigger condition:   distance OR velocity  (fast flick bypasses distance)
```

### Optimistic UI Pattern
```
User lifts finger → direction confirmed
        │
        ├─► State advances immediately (topIndex++)
        │     Card stack re-renders with next card — user sees no delay
        │
        └─► POST /feed/swipe fired in background
              Success: no-op (already reflected in UI)
              Failure: logged silently (acceptable for swipe interactions)
```

### Prefetch Trigger
When `cards.length - topIndex <= 3`, `onEndReached()` fires to fetch the next
page before the user runs out of cards.

---

## Performance Bottlenecks & Mitigations

| Bottleneck | Threshold | Mitigation |
|---|---|---|
| Feed `NOT EXISTS` scan | Power user, 50k+ swipes | Materialized `seen_cards` table or Redis Bloom filter pre-filter |
| Friend ID resolution | Friend graph > 500 friends | Already cached in Redis; increase TTL if graph is stable |
| Gemini API latency | High-volume ingestion runs | Concurrent asyncio tasks per feed; respect per-minute quota |
| Card deduplication | Rapid re-runs of worker | `UNIQUE(source_url)` + `ON CONFLICT DO NOTHING` at DB level |
| Feed stale after friend saves | Real-time requirement | Cache burst on POST /feed/swipe for affected friend IDs |

---

## Directory Structure (Planned)

```
what-the-tech/
├── mobile/                     # React Native + Expo
│   ├── src/
│   │   ├── components/
│   │   │   └── SwipeFeed/
│   │   │       ├── index.tsx       # SwipeFeed container
│   │   │       ├── SwipeCard.tsx   # Animated card + gesture handler
│   │   │       └── CardFront.tsx   # Card content
│   │   ├── screens/
│   │   ├── hooks/
│   │   └── api/
│   └── app.json
│
├── backend/                    # Node.js + Express
│   ├── src/
│   │   ├── routes/
│   │   │   └── feed.router.ts
│   │   ├── middleware/
│   │   └── db/
│   └── package.json
│
├── workers/                    # Python AI ingestion
│   ├── ai_ingestion_worker.py
│   ├── requirements.txt
│   └── Dockerfile
│
├── migrations/                 # PostgreSQL
│   └── 001_initial_schema.sql
│
└── ARCHITECTURE.md             # This file
```

---

## Environment Variables

### Backend (Node.js)
```
DATABASE_URL      postgresql://user:pass@host:5432/wtt
REDIS_URL         redis://host:6379
JWT_SECRET        <secret>
PORT              3000
```

### Worker (Python)
```
DATABASE_URL      postgresql://user:pass@host:5432/wtt
GEMINI_API_KEY    <google-ai-studio-key>
```
