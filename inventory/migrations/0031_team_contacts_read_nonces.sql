-- Single-use nonces for the signed identity/team-unit-contacts/v1 read
-- (GET /internal/team/unit-contacts). A nonce is kept until its signed
-- timestamp leaves the 300-second authentication window (expires_at, in unix
-- seconds); the route deletes expired rows before each insert. The primary key
-- makes consuming a nonce atomic, so a replayed signed request is rejected.
-- Apply before setting TEAM_CONTACTS_READ_ENABLED=true: without this table the
-- enabled route fails closed with 503 TEAM_CONTACTS_UNAVAILABLE.
-- Numbered 0031 on purpose: main already ships 0029_crm_users_identity_subject
-- and 0030_crm_identity_session_epochs, while this change sits on the
-- production line whose last migration is 0028. Wrangler records applied
-- migrations by file name, so the gap is harmless and no number is shared.
CREATE TABLE IF NOT EXISTS crm_team_contacts_read_nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crm_team_contacts_read_nonces_expires
  ON crm_team_contacts_read_nonces(expires_at);
