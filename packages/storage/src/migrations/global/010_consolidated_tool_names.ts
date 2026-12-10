// global.db 010: M46 folded Relay's 71 MCP tools into ~22 domain tools, so the built-in agents' instructions name the
// new tools and actions. Each phrase a built-in shipped with before is swapped for its shipped replacement on hosts
// seeded before; an owner's own agents (`custom = 1`), and any phrase an owner already rewrote, are left alone. The
// phrases are frozen here, not read from `DEFAULT_AGENTS`, because a shipped migration never changes. Forward-only:
// once shipped, never edited.
const RENAMES: readonly (readonly [string, string])[] = [
  ['(ai_tools, agent_save, agent_reset, topic_save, house_rules,\nproject_setting_set)', '(ai_tools, agent, workflow,\nsubscription, knowledge, project)'],
  ['write it with slice_save (', 'write it with slice "save" ('],
  ['start it with slice_build.', 'start it with slice_run "build".'],
  ['Read roadmap_status or roadmap_item before', 'Read the roadmap (roadmap) before'],
  ['after fixing what stopped one, try_again.', 'after fixing what stopped one, slice_run "retry".'],
  ['a task: run_create, task_create per piece, worker_start.', 'a task: workers "create_run", "create_task" per piece, "start".'],
  [
    'Never poll. Record the question and answer with investigation_save, choices with decision_save, and close\n   the run with run_finish.',
    'Never poll. Keep what was found with artifact "write_report", choices with milestone "decision", and\n   close the run with workers "finish_run".',
  ],
  ['(show the mock-up with\n   show_file)', '(show the mock-up with\n   artifact "show_file")'],
  ['writes reports (write_report).', 'writes reports (artifact "write_report").'],
  ['knowledge (propose_note).', 'knowledge (knowledge "propose").'],
  ['go to propose_note.', 'go to knowledge "propose".'],
  ['with save_design { title, html }', 'with artifact "save_design" { title, html }'],
  ['give the path save_design returned', 'give the path it returned'],
  ['Save reports with write_report and', 'Save reports with artifact "write_report" and'],
];

const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`;

export default `
UPDATE agents SET instructions = ${RENAMES.reduce((sql, [from, to]) => `replace(${sql}, ${quoted(from)}, ${quoted(to)})`, 'instructions')}
WHERE custom = 0;
`;
