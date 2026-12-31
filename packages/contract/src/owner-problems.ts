// What went wrong, in the owner's words. Producers name a closed `ProblemReason` plus named values; this module is the
// only place that turns them into sentences. Raw text (paths, command output) may ride only in `details`.
import { anyOf, number, object, oneOf, optional, record, string, type Infer } from './schema';

export type ProblemParams = Readonly<Record<string, string | number>>;

interface ProblemText {
  readonly title: string;
  readonly body: string;
  readonly nextStep?: string;
}

const RELOAD = 'Reload the page and try again.';
const RETRY = 'Try again in a moment.';
const REFRESH = 'Refresh and try again.';

const auditProblems = {
  disabled: (): ProblemText => ({ title: 'Architecture is off', body: 'Reviews are turned off for this project.', nextStep: 'Turn on Architecture in project settings.' }),
  invalid_input: (): ProblemText => ({ title: 'Check your entries', body: 'Some review information is missing or invalid.', nextStep: 'Check the values and try again.' }),
  forbidden: (): ProblemText => ({ title: 'Approval needed', body: 'You don’t have permission to make this change.', nextStep: 'Ask the project owner to review it.' }),
  not_found: (): ProblemText => ({ title: 'Item not found', body: 'This item isn’t in the review.', nextStep: 'Reload the review and choose another item.' }),
  stale_entity: (): ProblemText => ({ title: 'This item has changed', body: 'The current map no longer shows this item.', nextStep: 'Open the original evidence in the issue.' }),
  stale_snapshot: (): ProblemText => ({ title: 'The map has changed', body: 'New results are available.', nextStep: 'Reload the map.' }),
  stale_config: (): ProblemText => ({ title: 'Settings have changed', body: 'The review settings changed while you were working.', nextStep: 'Reload the settings and check your choices.' }),
  stale_issue: (): ProblemText => ({ title: 'This issue has changed', body: 'The decision or evidence has changed.', nextStep: 'Reopen the issue and check the latest details.' }),
  stale_run: (): ProblemText => ({ title: 'The review has changed', body: 'The review moved on since you opened it.', nextStep: 'Refresh to see the available actions.' }),
  expired: (): ProblemText => ({ title: 'This choice has expired', body: 'The time allowed for this decision has passed.', nextStep: 'Check the current issue before deciding again.' }),
  no_commit: (): ProblemText => ({ title: 'No saved commit yet', body: 'The branch has no saved version to review.', nextStep: 'Commit your changes first.' }),
  target_unavailable: (): ProblemText => ({ title: 'Branch unavailable', body: 'Relay couldn’t open the selected branch on this computer.', nextStep: 'Select a local branch in project settings.' }),
  inventory_incomplete: (): ProblemText => ({ title: 'Some files are missing', body: 'Relay couldn’t finish listing the files to review.', nextStep: 'Check access to the project and run the review again.' }),
  evidence_changed: (): ProblemText => ({ title: 'The code has changed', body: 'The evidence comes from an earlier version.', nextStep: 'Run a new review before closing this issue.' }),
  model_unavailable: (): ProblemText => ({ title: 'Model unavailable', body: 'The selected model can’t run here.', nextStep: 'Check its sign-in or choose another model.' }),
  isolation_unavailable: (): ProblemText => ({ title: 'The review can’t start safely', body: 'Relay couldn’t keep the review separate from your files and tools.', nextStep: 'Choose a model that supports isolated reviews.' }),
  context_unknown: (): ProblemText => ({ title: 'Model size limit unknown', body: 'Relay couldn’t confirm how much text the model can read.', nextStep: 'Choose a model with a known limit.' }),
  context_too_small: (): ProblemText => ({ title: 'More space needed', body: 'The model can’t read the required evidence in one turn.', nextStep: 'Choose a model that accepts more text.' }),
  lease_unavailable: (): ProblemText => ({ title: 'No review slot available', body: 'Other work is using the available capacity.', nextStep: 'Resume when a slot is free.' }),
  tool_attempt: (): ProblemText => ({ title: 'The review tried to use a tool', body: 'Reviews can only use the evidence provided.', nextStep: 'Choose a model that can review without tools.' }),
  frame_limit: (): ProblemText => ({ title: 'A message was too large', body: 'One message exceeded the review size limit.', nextStep: 'Check the blocked area before resuming.' }),
  aggregate_limit: (): ProblemText => ({ title: 'The review exchanged too much data', body: 'The conversation reached its size limit.', nextStep: 'Check the unfinished area before resuming.' }),
  answer_limit: (): ProblemText => ({ title: 'The answer was too long', body: 'Relay couldn’t accept the entire answer.', nextStep: 'Check the unfinished area before resuming.' }),
  invalid_reply: (): ProblemText => ({ title: 'Incomplete answer', body: 'The model didn’t return a usable review.', nextStep: 'Check the unfinished area before resuming.' }),
  insufficient_evidence: (): ProblemText => ({ title: 'More evidence needed', body: 'Relay couldn’t verify the claim from the supplied code.', nextStep: 'Check the cited files before resuming.' }),
  budget: (): ProblemText => ({ title: 'Review limit reached', body: 'The review used its allowance for this session.', nextStep: 'Resume to allow more work.' }),
  timeout: (): ProblemText => ({ title: 'The review took too long', body: 'The current step ran out of time.', nextStep: 'Check progress before resuming.' }),
  stopped: (): ProblemText => ({ title: 'Review stopped', body: 'You stopped the review before it finished.', nextStep: 'Resume to check the remaining areas.' }),
  interrupted: (): ProblemText => ({ title: 'Review interrupted', body: 'The last step may have used part of your allowance.', nextStep: 'Check progress before agreeing to retry.' }),
  storage_error: (): ProblemText => ({ title: 'Couldn’t save the review', body: 'Relay couldn’t write the results on this computer.', nextStep: 'Check free space and project access.' }),
} as const;

type AuditReason = keyof typeof auditProblems;
export const AUDIT_REASONS = Object.keys(auditProblems) as [AuditReason, ...AuditReason[]];

/** Each reason's sentence, built from named values (names and folders, never IDs). */
const PROBLEMS = {
  ...auditProblems,
  // Transport
  page_out_of_date: (): ProblemText => ({ title: 'This page is out of date', body: 'Relay couldn’t understand what this page sent.', nextStep: RELOAD }),
  answer_mismatch: (): ProblemText => ({ title: 'Relay and this page are out of step', body: 'Relay answered something this page didn’t ask.', nextStep: RELOAD }),
  not_available_here: (): ProblemText => ({ title: 'Not available in this version', body: 'This version of Relay can’t do that yet.', nextStep: 'Update Relay, then try again.' }),
  relay_unreachable: (): ProblemText => ({ title: 'Relay can’t be reached', body: 'This page lost its connection to Relay.', nextStep: 'Check your connection; Relay reconnects on its own.' }),
  project_restarting: (): ProblemText => ({ title: 'This project is restarting', body: 'Relay couldn’t reach the project just now.', nextStep: RETRY }),
  project_slow: (): ProblemText => ({ title: 'This project took too long to answer', body: 'Relay stopped waiting for the project.', nextStep: 'Try again; if it keeps happening, restart the project from Home.' }),
  something_went_wrong: (): ProblemText => ({ title: 'Relay couldn’t do that', body: 'Something went wrong on Relay’s side.', nextStep: 'Try again.' }),
  // Slices, holds and the timeline
  slice_changed: (): ProblemText => ({ title: 'This slice changed', body: 'It changed while you were looking at it.', nextStep: REFRESH }),
  slice_gone: (): ProblemText => ({ title: 'This slice no longer exists', body: 'It was removed before Relay could act on it.' }),
  slice_edited_elsewhere: (): ProblemText => ({ title: 'Someone else changed this slice', body: 'It was edited a moment ago, so your change wasn’t saved.', nextStep: REFRESH }),
  slice_busy: (): ProblemText => ({ title: 'That can’t be done while the slice is building', body: 'The slice is being worked on right now.', nextStep: 'Stop it first.' }),
  step_needs_model: (p): ProblemText => ({ title: 'No AI model is chosen', body: `No AI model is chosen for the “${text(p, 'step', 'this')}” step.`, nextStep: 'Choose one in Workflows, then try again.' }),
  step_failed_repeatedly: (p): ProblemText => ({ title: 'A step keeps failing', body: `The “${text(p, 'step', 'this')}” step failed ${p['attempts'] === 1 ? 'once' : `${text(p, 'attempts', 'several')} times in a row`}.`, nextStep: 'Open the build to see why.' }),
  workflow_missing: (p): ProblemText => ({ title: 'This build’s workflow is gone', body: `This build uses a workflow (“${text(p, 'workflow', 'unnamed')}”) that this project no longer has.`, nextStep: 'Choose another in Work, then try again.' }),
  workflow_has_no_steps: (p): ProblemText => ({ title: 'This workflow has nothing to run', body: `The “${text(p, 'workflow', 'chosen')}” workflow has no step turned on, so there’s nothing to build the slice with.`, nextStep: 'Turn a step on in Workflows, then try again.' }),
  workflow_cannot_take_changes: (p): ProblemText => ({ title: 'Nowhere to send your changes', body: `The “${text(p, 'workflow', 'chosen')}” workflow has no repair or build step to send your changes to.`, nextStep: 'Add one in Workflows, or approve the step instead.' }),
  slice_not_paused: (): ProblemText => ({ title: 'There’s nothing to retry', body: 'This slice isn’t paused at a step.', nextStep: REFRESH }),
  slice_not_building: (): ProblemText => ({ title: 'This slice isn’t building', body: 'It isn’t being worked on right now, so there’s nothing to stop.', nextStep: REFRESH }),
  slice_waiting_on_others: (): ProblemText => ({ title: 'This slice waits on other work', body: 'Other slices it depends on haven’t finished yet.', nextStep: 'Build it once they’re done, or let it start by itself when they are.' }),
  release_not_paused: (): ProblemText => ({ title: 'There’s nothing to retry', body: 'This release isn’t paused.', nextStep: REFRESH }),
  approval_declined: (): ProblemText => ({ title: 'You declined approval', body: 'The step is waiting on a different decision.', nextStep: 'Retry to run the step again, or put the slice back.' }),
  waiting_for_approval: (p): ProblemText => ({ title: 'Needs your approval', body: `Waiting for your approval at the “${text(p, 'step', 'approval')}” step.` }),
  retry_scheduled: (p): ProblemText => ({ title: 'Will try again automatically', body: `Relay will try again at ${text(p, 'time', 'a later time')}.` }),
  merge_clash: (): ProblemText => ({ title: 'This build clashes with newer work', body: 'Its changes clash with newer work on the main branch, and Relay couldn’t combine them automatically.', nextStep: 'Open the build to see the files, then try again.' }),
  // Chat and documents
  chat_gone: (): ProblemText => ({ title: 'This chat no longer exists', body: 'It was removed.', nextStep: 'Go back to the current chat.' }),
  chat_busy: (): ProblemText => ({ title: 'Lead couldn’t finish this reply', body: 'Relay was busy with other work.', nextStep: 'Send your message again.' }),
  chat_compact_failed: (): ProblemText => ({ title: 'Lead couldn’t compact this chat', body: 'Relay was busy with other work, so the chat wasn’t shortened.', nextStep: 'Try compacting again in a moment.' }),
  side_question_failed: (): ProblemText => ({ title: 'Lead couldn’t answer this side question', body: 'The answer stopped before it finished.', nextStep: 'Ask it again.' }),
  file_exists: (p): ProblemText => ({ title: 'That file is already here', body: `${text(p, 'file', 'A file with that name')} is already in this project.`, nextStep: 'Rename it or replace the existing file.' }),
  files_unreadable: (): ProblemText => ({ title: 'Relay couldn’t read this project’s files', body: 'The folder that holds them couldn’t be opened.', nextStep: 'Press Retry.' }),
  // Projects, the wizard and workers
  folder_missing: (p): ProblemText => ({ title: 'There’s no folder there', body: `There’s no folder at ${text(p, 'folder', 'that address')}.`, nextStep: 'Check the spelling, or pick it from the list.' }),
  folder_not_allowed: (): ProblemText => ({ title: 'Relay can’t open this folder', body: 'This computer doesn’t let Relay look inside it.', nextStep: 'Go up a level and choose another.' }),
  git_missing: (): ProblemText => ({ title: 'Git isn’t installed', body: 'Relay needs Git to work with projects, and this computer doesn’t have it.', nextStep: 'Install Git, then try again.' }),
  git_cannot_open: (): ProblemText => ({ title: 'Git wouldn’t open this folder', body: 'The folder isn’t a Git project Relay can use.', nextStep: 'Check it’s the right folder.' }),
  repository_not_found: (p): ProblemText => p['branch'] === undefined
    ? { title: 'No repository at that address', body: 'Relay couldn’t find a repository there.', nextStep: 'Check the address and try again.' }
    : { title: 'That branch isn’t there', body: `The repository has no branch called “${text(p, 'branch', 'that')}”.`, nextStep: 'Check the branch name, or leave it empty to use the main branch.' },
  repository_needs_sign_in: (): ProblemText => ({ title: 'This repository needs a sign-in', body: 'It needs a sign-in that Relay can’t do for you.', nextStep: 'Use an SSH address, or an HTTPS address that includes an access token.' }),
  project_files_left_behind: (p): ProblemText => ({ title: 'The project was removed, but some files remain', body: `The project was removed from Relay, but some files in ${text(p, 'folder', 'its folder')} couldn’t be deleted.`, nextStep: 'Delete that folder yourself.' }),
  tool_install_failed: (p): ProblemText => ({ title: `Couldn’t install ${text(p, 'tool', 'the tool')}`, body: `Relay couldn’t install ${text(p, 'tool', 'it')} on this computer.`, nextStep: 'Check its internet connection and free disk space, then try again.' }),
  no_projects_folder: (): ProblemText => ({ title: 'No folder for cloned projects', body: 'Relay hasn’t been given a folder to keep cloned projects in.', nextStep: 'Whoever installed Relay needs to set it. You can still add a folder that’s already on this computer.' }),
  worker_unavailable: (): ProblemText => ({ title: 'No computer is ready for this work', body: 'None of the connected computers can do this job right now.', nextStep: 'Check your workers in Settings.' }),
  // Preview, Docker and releases
  docker_not_running: (): ProblemText => ({ title: 'Docker isn’t running', body: 'Relay needs Docker for this, and it isn’t answering.', nextStep: 'Check Docker is installed and running, then try again.' }),
  docker_timed_out: (p): ProblemText => ({ title: 'Docker took too long', body: `Docker took more than ${text(p, 'waited', 'a few minutes')}, so Relay stopped waiting.`, nextStep: 'Try again.' }),
  docker_helper_not_set_up: (): ProblemText => ({ title: 'Relay’s Docker helper is not set up', body: 'This computer has no working connection to the Docker helper.', nextStep: 'Check how Relay was installed, then try again.' }),
  docker_helper_unresponsive: (): ProblemText => ({ title: 'Relay’s Docker helper is not responding', body: 'Relay couldn’t get an answer from it.', nextStep: 'Check it is running, then try again.' }),
  docker_helper_failed: (): ProblemText => ({ title: 'Relay’s Docker helper couldn’t do that', body: 'It reported a problem while working.', nextStep: 'Try again; if it repeats, check the helper’s logs.' }),
  docker_remote_signin: (p): ProblemText => ({ title: 'Docker is set to use another computer', body: `Relay can only sign in to a registry with Docker on this computer, but Docker is set to use ${text(p, 'host', 'another one')}.`, nextStep: 'Switch Docker back to this computer, then try again.' }),
  preview_service_crashed: (p): ProblemText => ({ title: 'The preview stopped', body: `“${text(p, 'service', 'The app')}” stopped, so the preview isn’t running.`, nextStep: 'Open the logs to see what it printed.' }),
  preview_service_killed: (p): ProblemText => ({ title: 'The preview was shut down', body: `“${text(p, 'service', 'The app')}” was shut down from outside Relay.`, nextStep: 'Start the preview again, or open the logs.' }),
  preview_command_missing: (p): ProblemText => ({ title: 'The run command didn’t work', body: `Relay couldn’t run the command for “${text(p, 'service', 'the app')}”.`, nextStep: 'Check it in Configure.' }),
  preview_ipv6_only: (p): ProblemText => ({ title: 'Relay can’t reach the preview', body: `“${text(p, 'service', 'The app')}” listens only on IPv6 loopback (port ${text(p, 'port', 'unknown')}), but Relay connects over IPv4.`, nextStep: 'Make it listen on 127.0.0.1 (use $HOST, or a flag such as --host 127.0.0.1), then start the preview again.' }),
  preview_folder_unusable: (p): ProblemText => ({ title: 'That folder can’t be used', body: `The folder ${text(p, 'folder', 'set for the preview')} cannot be used.`, nextStep: 'Check it exists, then fix it in Configure.' }),
  preview_compose_failed: (): ProblemText => ({ title: 'Docker couldn’t start this preview', body: 'Docker reported a problem with the Compose setup.', nextStep: 'Check the Compose file in Configure, or open the logs for details.' }),
  preview_restart_failed: (p): ProblemText => ({ title: 'Saved, but the preview couldn’t restart', body: text(p, 'cause', 'Open the preview to see why.') }),
  release_image_failed: (p): ProblemText => ({ title: 'The release didn’t finish', body: `${text(p, 'image', 'The image')} couldn’t be published: ${text(p, 'cause', 'Docker reported a problem')}.` }),
  release_command_failed: (p): ProblemText => ({ title: 'The release command failed', body: `Your release command stopped with an error (exit code ${text(p, 'code', 'unknown')}).`, nextStep: 'Fix it, then press Retry.' }),
  preview_failed: (): ProblemText => ({ title: 'The preview didn’t start', body: 'Relay couldn’t get your app running for a preview.', nextStep: 'Open the preview’s details to see why.' }),
  release_failed: (): ProblemText => ({ title: 'The release didn’t finish', body: 'Relay stopped before the release was complete.', nextStep: 'Open the release to see where it stopped.' }),
  registry_sign_in_failed: (p): ProblemText => ({ title: 'Couldn’t sign in to the registry', body: `The sign-in to ${text(p, 'registry', 'the container registry')} was refused.`, nextStep: 'Check the details in Connections.' }),
  // Efficiency advice
  cheaper_model_works: (p): ProblemText => ({ title: 'A cheaper model does as well', body: `${text(p, 'model', 'A cheaper model')} gets it right first time just as often, at ${text(p, 'cheaper', 'less')} a run instead of ${text(p, 'current', 'more')}.` }),
  model_stops_early: (p): ProblemText => ({ title: 'This model often stops early', body: `Stopped early on ${text(p, 'stopped', 'some')} of ${text(p, 'total', 'its')} runs.`, nextStep: 'Make it a later choice for this step in Workflows, or check its sign-in.' }),
  check_uses_too_much: (p): ProblemText => ({ title: 'A check uses too much of the computer', body: `This check uses about ${text(p, 'used', 'more')} processors when Relay set aside ${text(p, 'allowed', 'fewer')}.`, nextStep: 'Ask Lead to make it respect Relay’s limit.' }),
} as const satisfies Record<string, (params: ProblemParams) => ProblemText>;

export type ProblemReason = keyof typeof PROBLEMS;
export const PROBLEM_REASONS = Object.keys(PROBLEMS) as [ProblemReason, ...ProblemReason[]];

function text(params: ProblemParams, key: string, fallback: string): string {
  const value = params[key];
  return value === undefined || value === '' ? fallback : String(value);
}

export interface ProblemDescription {
  readonly title: string;
  readonly body: string;
  readonly nextStep?: string;
  /** The exact technical text, for a collapsed "Technical details" line; never part of a sentence. */
  readonly details?: string;
}

export function describeProblem(reason: ProblemReason, params: ProblemParams = {}, detail?: string): ProblemDescription {
  const found = PROBLEMS[reason](params);
  return detail === undefined || detail === '' ? found : { ...found, details: detail };
}

const DETAILS_MARK = '\n\nTechnical details:\n';

/** A sentence followed by the raw text behind it, for places that keep a single string (a stored last error). */
export const withDetails = (sentence: string, detail?: string): string => (detail ? `${sentence}${DETAILS_MARK}${detail}` : sentence);

/** The parts of a `withDetails` string; `details` is null when it carries none. */
export function splitDetails(value: string): { readonly sentence: string; readonly details: string | null } {
  const at = value.indexOf(DETAILS_MARK);
  return at === -1 ? { sentence: value, details: null } : { sentence: value.slice(0, at), details: value.slice(at + DETAILS_MARK.length) };
}

/** A reason with its named values and raw detail: what a producer throws and what rides on an error reply. */
export const problemPayload = object({
  reason: oneOf(PROBLEM_REASONS),
  params: optional(record(anyOf(string(), number()))),
  detail: optional(string()),
});
export type ProblemPayload = Infer<typeof problemPayload>;

/** Thrown where a failure has a known reason; the error gateway sends the reason, and `message` is the readable sentence. */
export class ProblemError extends Error {
  constructor(readonly payload: ProblemPayload) {
    const found = describeProblem(payload.reason, payload.params, payload.detail);
    super(`${found.title}. ${found.body}`);
    this.name = 'ProblemError';
  }
}

export const problem = (reason: ProblemReason, params?: ProblemParams, detail?: string): ProblemError =>
  new ProblemError({ reason, ...(params ? { params } : {}), ...(detail === undefined ? {} : { detail }) });
