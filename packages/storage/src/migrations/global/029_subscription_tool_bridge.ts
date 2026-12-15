// global.db 029: how a subscription's agents reach Relay's tools: through relay-mcp registered with the runner (`mcp`, the
// default every stored row keeps) or through a `relay-tool` command on its PATH (`cli`). Forward-only: once shipped, never edited.
export default `
ALTER TABLE subscriptions ADD COLUMN tool_bridge TEXT NOT NULL DEFAULT 'mcp' CHECK (tool_bridge IN ('mcp', 'cli'));
`;
