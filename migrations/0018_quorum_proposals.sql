CREATE TABLE quorum_proposals (
    id TEXT PRIMARY KEY,
    expires_at_ms INTEGER NOT NULL,
    state_json TEXT NOT NULL CHECK (json_valid(state_json))
);

CREATE INDEX quorum_proposals_expiry ON quorum_proposals (expires_at_ms);
