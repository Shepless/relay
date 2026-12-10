// project.db 003: a chat's queued and running turns, read without walking its finished ones. The chat queue
// (`ChatQueue`) and the runner read only these, however long the chat. `OR` rather than `IN`, so SQLite's partial-index
// matcher serves `state = 'queued'` and `state = 'running'` lookups each directly. Forward-only: never edited.
export default `
CREATE INDEX turns_active ON turns (session_id, state, ordinal) WHERE state = 'queued' OR state = 'running';
`;
