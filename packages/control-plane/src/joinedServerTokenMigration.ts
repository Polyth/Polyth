// Append-only v17: a third kind of access token, `joined-server`: another
// Polyth server acting for one person in the Spaces that person joined from
// there. SQLite cannot widen a CHECK in place, so the table is rebuilt with
// every row and column unchanged. Nothing references `access_tokens`.
export const joinedServerTokenMigration = String.raw`
CREATE TABLE access_tokens_next (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK(kind IN ('device','automation','joined-server')),
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  grants_json TEXT NOT NULL CHECK(json_valid(grants_json)),
  space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE,
  auth_epoch INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  last_used_at_ms INTEGER,
  expires_at_ms INTEGER,
  revoked_at_ms INTEGER,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0)
) STRICT;
INSERT INTO access_tokens_next(id,user_id,kind,label,token_hash,grants_json,space_id,auth_epoch,created_at_ms,last_used_at_ms,expires_at_ms,revoked_at_ms,revision)
  SELECT id,user_id,kind,label,token_hash,grants_json,space_id,auth_epoch,created_at_ms,last_used_at_ms,expires_at_ms,revoked_at_ms,revision FROM access_tokens;
DROP TABLE access_tokens;
ALTER TABLE access_tokens_next RENAME TO access_tokens;
CREATE INDEX access_tokens_by_user ON access_tokens(user_id,created_at_ms);
`;
