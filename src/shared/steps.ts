import type { Item } from './contracts/journal';
import { relayToolOf } from './relayToolName';

/** What Relay's own tools do, in plain words: a chat shows what happened, not a tool's name. */
const RELAY_STEPS: Record<string, string> = {
  run_create: 'Started a job',
  consult: 'Asked another agent a question',
  task_create: 'Wrote up a task',
  worker_start: 'Handed the task over',
  worker_stop: 'Stopped a helper',
  worker_read: "Read a helper's work",
  run_finish: 'Closed the job',
  send: 'Sent a message to an agent',
  reply: 'Answered an agent',
  inbox: 'Read its messages',
  gate_create: 'Asked you for a decision',
  gate_resolve: 'Recorded a decision',
  review_loop_start: 'Started a build, check and review',
  spec_signoff_start: 'Asked for a spec to be signed off',
  check_start: 'Started the tests',
  roadmap_status: 'Read the plan',
  roadmap_item: 'Read one item of the plan',
  milestone_save: 'Saved a milestone',
  milestone_remove: 'Asked to delete a milestone',
  slice_save: 'Saved a slice',
  slice_remove: 'Asked to delete a slice',
  slice_build: 'Started building a slice',
  try_again: 'Tried a failed item again',
  slice_mark: 'Marked a slice by hand',
  investigation_save: 'Wrote down a question looked into',
  decision_save: 'Wrote down a decision',
  product_run: 'Worked the running product',
  tests_run: 'Started the tests',
  git_status: 'Read what git holds',
  knowledge_status: 'Read how the knowledge stands',
  relay_health: 'Read what Relay noticed about itself',
  efficiency_report: 'Read what the slices cost',
  show_file: 'Opened a file for you to see',
  propose_note: 'Suggested a note for the knowledge',
  propose_knowledge: 'Suggested a knowledge topic',
  write_report: 'Saved a report',
  report_done: 'Reported back',
  task_done: 'Ticked a task of the plan',
  evidence_record: 'Recorded evidence for a check',
  ask: 'Asked its coordinator a question',
  status: 'Gave a progress update',
  ask_user: 'Asked you a question',
  knowledge_get: 'Read a knowledge topic',
};

/** A step's title as the chat shows it: Relay's own tools by what they do, anything else as the tool named it. */
export function stepTitle(item: Pick<Item, 'payload'>): string {
  const raw = (typeof item.payload.title === 'string' && item.payload.title ? item.payload.title : String(item.payload.runnerTool ?? item.payload.toolKind ?? 'Tool')).split('\n')[0];
  const relay = relayToolOf(item.payload);
  if (relay && RELAY_STEPS[relay]) {
    const input = item.payload.rawInput as { agent?: unknown; title?: unknown } | undefined;
    return relay === 'worker_start' && typeof input?.agent === 'string' ? `Handed the task to ${input.agent}` : relay === 'task_create' && typeof input?.title === 'string' ? `Wrote up a task: ${input.title}` : RELAY_STEPS[relay];
  }
  return raw === 'ToolSearch' ? 'Looked up its tools' : raw;
}
