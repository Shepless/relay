// global.db 030: Codex's ACP adapter moved from the abandoned `@zed-industries/codex-acp` to `@agentclientprotocol/codex-acp`. Stored
// subscriptions are repointed (a pinned spec like `...@0.16.0` loses its pin so the current adapter runs) and their cached version
// probe is cleared, because it described the old package. 004 stays as it was. Forward-only: once shipped, never edited.
export default `
UPDATE subscriptions SET
  launch_args_json = (
    SELECT json_group_array(CASE
      WHEN a.value = '@zed-industries/codex-acp' OR a.value LIKE '@zed-industries/codex-acp@%' THEN '@agentclientprotocol/codex-acp'
      ELSE a.value END)
    FROM (SELECT value FROM json_each(subscriptions.launch_args_json) ORDER BY key) AS a
  ),
  version_package_name = CASE WHEN version_package_name = '@zed-industries/codex-acp' THEN '@agentclientprotocol/codex-acp' ELSE version_package_name END,
  version_available = NULL,
  version_trying = NULL,
  version_note_json = NULL
WHERE launch_args_json LIKE '%@zed-industries/codex-acp%' OR version_package_name = '@zed-industries/codex-acp';
`;
