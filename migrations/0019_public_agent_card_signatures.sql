-- Only public metadata: a digest over the static canonical card signing input
-- and its public JWK, plus a public ES256 signature. No request data or keys.
-- Writes are restricted to the canonical hosted card and its same-origin alias.
CREATE TABLE IF NOT EXISTS public_agent_card_signatures (
  cache_key TEXT PRIMARY KEY NOT NULL CHECK (length(cache_key) = 43),
  signature TEXT NOT NULL CHECK (length(signature) = 86)
) WITHOUT ROWID;
