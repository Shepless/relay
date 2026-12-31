// Retention can remove the newest event. Never reuse its sequence for a later change.
export default `
CREATE TABLE domain_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE CHECK (length(trim(event_id)) > 0),
  kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
  schema_version INTEGER NOT NULL CHECK (schema_version > 0),
  subject TEXT NOT NULL CHECK (length(trim(subject)) > 0),
  occurrence TEXT NOT NULL CHECK (length(trim(occurrence)) > 0),
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
  payload_json TEXT NOT NULL CHECK (
    octet_length(payload_json) <= 2048 AND instr(payload_json, char(0)) = 0
    AND json_valid(payload_json) AND json_type(payload_json) = 'object'
  ),
  blob_hash TEXT CHECK (octet_length(blob_hash) = 64 AND length(blob_hash) = 64 AND blob_hash NOT GLOB '*[^0-9a-f]*'),
  UNIQUE (kind, subject, occurrence)
) STRICT;
CREATE INDEX domain_events_age ON domain_events (occurred_at, sequence);
CREATE INDEX domain_events_blob_hash ON domain_events (blob_hash) WHERE blob_hash IS NOT NULL;

CREATE TABLE event_deliveries (
  event_id TEXT NOT NULL REFERENCES domain_events (event_id) ON DELETE CASCADE,
  listener TEXT NOT NULL CHECK (length(trim(listener)) > 0),
  destination TEXT NOT NULL CHECK (length(trim(destination)) > 0),
  config_revision INTEGER NOT NULL CHECK (config_revision >= 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  state TEXT NOT NULL DEFAULT 'pending',
  due_at INTEGER CHECK (due_at >= 0),
  terminal_at INTEGER CHECK (terminal_at >= 0),
  reason TEXT CHECK (octet_length(reason) <= 512),
  PRIMARY KEY (event_id, listener, destination),
  -- A claim is due again at expiry. Its attempt number fences late acknowledgements.
  CHECK (state <> 'claimed' OR attempts > 0),
  CHECK (
    (state IN ('pending', 'claimed') AND due_at IS NOT NULL AND terminal_at IS NULL)
    OR (state IN ('delivered', 'skipped', 'dead') AND due_at IS NULL AND terminal_at IS NOT NULL)
  )
) STRICT;
CREATE INDEX event_deliveries_listener_due ON event_deliveries (listener, due_at, event_id, destination)
  WHERE state IN ('pending', 'claimed');
CREATE INDEX event_deliveries_due ON event_deliveries (due_at) WHERE state IN ('pending', 'claimed');
CREATE INDEX event_deliveries_terminal ON event_deliveries (terminal_at, event_id) WHERE terminal_at IS NOT NULL;
`;
