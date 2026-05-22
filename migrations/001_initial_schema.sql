-- =============================================================================
-- WTT Initial Schema
-- Run once against a fresh PostgreSQL database
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";   -- gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS "pg_trgm";    -- trigram index for username search

-- =============================================================================
-- TABLES
-- =============================================================================

CREATE TABLE users (
  id                    UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  email                 TEXT         NOT NULL,
  username              TEXT         NOT NULL,
  display_name          TEXT         NOT NULL,
  avatar_url            TEXT,
  password_hash         TEXT,                          -- NULL for OAuth-only accounts
  provider              TEXT         NOT NULL DEFAULT 'email', -- 'email' | 'google' | 'apple'
  is_sharing_on         BOOLEAN      NOT NULL DEFAULT false,
  reset_token           TEXT,
  reset_token_expires_at TIMESTAMPTZ,
  is_active             BOOLEAN      NOT NULL DEFAULT true,
  deleted_at            TIMESTAMPTZ,                   -- set on soft delete, NULL = active
  created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE cards (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type  TEXT        NOT NULL CHECK (source_type IN ('news', 'yc_startup')),
  source_url   TEXT        NOT NULL,
  source_name  TEXT        NOT NULL,
  headline     TEXT        NOT NULL,                   -- AI-written, max 80 chars
  metadata     JSONB       NOT NULL DEFAULT '{}',
  -- news shape:       { "bullet_points": [...], "tags": [...], "reading_time_sec": N, "image_url": "..." }
  -- yc_startup shape: { "bullet_points": [...], "tags": [...], "batch": "W25", "stage": "seed", "one_liner": "..." }
  published_at TIMESTAMPTZ NOT NULL,
  ingested_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_active    BOOLEAN     NOT NULL DEFAULT true
);

CREATE TABLE swipes (
  id        UUID        NOT NULL DEFAULT gen_random_uuid(),
  user_id   UUID        NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
  card_id   UUID        NOT NULL REFERENCES cards(id)  ON DELETE CASCADE,
  direction TEXT        NOT NULL CHECK (direction IN ('left', 'right', 'skip')),
  swiped_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (id),
  UNIQUE (user_id, card_id)
);

CREATE TABLE connections (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_id UUID        NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
  addressee_id UUID        NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
  status       TEXT        NOT NULL CHECK (status IN ('pending', 'accepted', 'blocked')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (requester_id, addressee_id),
  CONSTRAINT no_self_connect CHECK (requester_id != addressee_id)
);

CREATE TABLE comments (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID        NOT NULL REFERENCES users(id)  ON DELETE CASCADE,
  card_id    UUID        NOT NULL REFERENCES cards(id)  ON DELETE CASCADE,
  body       TEXT        NOT NULL CHECK (length(body) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE notifications (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID        NOT NULL REFERENCES users(id)  ON DELETE CASCADE, -- recipient
  type       TEXT        NOT NULL CHECK (type IN ('follow_request', 'follow_accepted', 'friend_save', 'comment')),
  actor_id   UUID        NOT NULL REFERENCES users(id)  ON DELETE CASCADE, -- who triggered it
  card_id    UUID        REFERENCES cards(id)  ON DELETE SET NULL,         -- optional context
  is_read    BOOLEAN     NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE failed_ingestion (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  source_url    TEXT,
  raw_text      TEXT,
  error_message TEXT        NOT NULL,
  attempted_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- INDEXES
-- =============================================================================

-- Users: case-insensitive unique email
CREATE UNIQUE INDEX idx_users_email_lower       ON users (LOWER(email));

-- Users: case-insensitive unique username (for signup check)
CREATE UNIQUE INDEX idx_users_username_lower    ON users (LOWER(username));

-- Users: trigram index — enables ILIKE '%query%' without full table scan
CREATE INDEX idx_users_username_trgm            ON users USING GIN (username gin_trgm_ops);

-- Users: active accounts only (SplashScreen verify)
CREATE INDEX idx_users_active                   ON users (id) WHERE is_active = true AND deleted_at IS NULL;

-- Cards: active cards by recency — the main feed scan
CREATE INDEX idx_cards_feed                     ON cards (published_at DESC) WHERE is_active = true;

-- Cards: deduplication at ingest time
CREATE UNIQUE INDEX idx_cards_source_url        ON cards (source_url);

-- Cards: JSONB tag and metadata search
CREATE INDEX idx_cards_metadata_gin             ON cards USING GIN (metadata);

-- Swipes: feed exclusion — "has this user seen this card?"
CREATE INDEX idx_swipes_user_card               ON swipes (user_id, card_id);

-- Swipes: friend activity — "who saved this card?" (partial: right swipes only)
CREATE INDEX idx_swipes_card_right              ON swipes (card_id, user_id) WHERE direction = 'right';

-- Swipes: saved screen — user's bookmarks in time order
CREATE INDEX idx_swipes_user_saved              ON swipes (user_id, swiped_at DESC) WHERE direction = 'right';

-- Connections: bidirectional friend lookups
CREATE INDEX idx_connections_requester          ON connections (requester_id, status);
CREATE INDEX idx_connections_addressee          ON connections (addressee_id, status);

-- Connections: prevents A→B and B→A creating two separate edges
-- The CASE expression normalises the pair regardless of who initiated the request
CREATE UNIQUE INDEX idx_connections_pair ON connections (
  CASE WHEN requester_id < addressee_id THEN requester_id ELSE addressee_id END,
  CASE WHEN requester_id < addressee_id THEN addressee_id ELSE requester_id END
);

-- Comments: fetch all comments on a card in time order
CREATE INDEX idx_comments_card                  ON comments (card_id, created_at ASC);

-- Notifications: unread-first inbox scan
CREATE INDEX idx_notifications_user             ON notifications (user_id, created_at DESC) WHERE is_read = false;

-- =============================================================================
-- TRIGGERS: auto-update updated_at
-- =============================================================================

CREATE OR REPLACE FUNCTION touch_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE TRIGGER users_updated_at
  BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TRIGGER connections_updated_at
  BEFORE UPDATE ON connections
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
