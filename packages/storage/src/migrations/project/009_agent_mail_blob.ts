// project.db 009: a mail body too large to keep inline (a worker's report with its changes and findings) goes to
// `blobs/`, named by `agent_mail.body_hash`; the row's `body` then keeps only a short lead-in. The partial index lets the
// blob sweep probe it per candidate hash. Existing rows keep their bodies inline (NULL hash). Forward-only: never edited.
export default `
ALTER TABLE agent_mail ADD COLUMN body_hash TEXT CHECK (body_hash IS NULL OR length(body_hash) = 64);
CREATE INDEX agent_mail_body_hash ON agent_mail (body_hash) WHERE body_hash IS NOT NULL;
`;
