import { anyOf, array, boolean, nullable, number, object, oneOf, optional, record, string, type Infer } from '../schema';
import type { PlaybookFailureCause } from '../pipeline';
import type { HoldCode } from '../slice-status';
import { cleanHighlights } from './format';

/** Visual severity tone shared across every owner-facing slot. */
export const SURFACE_TONES = ['info', 'warning', 'destructive'] as const;
export type SurfaceTone = (typeof SURFACE_TONES)[number];

/** Closed set of declarative recovery and navigation actions a surface may declare. */
export const SURFACE_ACTION_KINDS = [
  'open_slice',
  'open_release',
  'open_playbook',
  'open_checks',
  'open_preview',
  'open_logs',
  'open_chat',
  'ask_lead',
  'retry',
  'resume',
  'run_again',
  'approve',
  'request_changes',
  'open_subscriptions',
  'edit_workflow',
  'change_audit_model',
  'open_project_settings',
  'configure_preview',
  'dismiss',
] as const;
export type SurfaceActionKind = (typeof SURFACE_ACTION_KINDS)[number];

export interface SurfaceAction {
  readonly kind: SurfaceActionKind;
  readonly label: string;
  readonly primary?: boolean;
  readonly target?: string;
}

export type SurfaceParams = Readonly<Record<string, string | number>>;

interface SurfaceTemplate {
  readonly tone: SurfaceTone;
  readonly badge: string;
  readonly title: string;
  readonly body: string;
  readonly nextStep?: string;
  readonly actions: readonly SurfaceAction[];
}

type SurfaceBuilder = (params: SurfaceParams) => SurfaceTemplate;

function text(params: SurfaceParams, key: string, fallback: string): string {
  const value = params[key];
  return value === undefined || value === '' ? fallback : String(value);
}

const act = (kind: SurfaceActionKind, label: string, options?: { readonly primary?: boolean; readonly target?: string }): SurfaceAction => ({
  kind,
  label,
  ...(options?.primary ? { primary: true } : {}),
  ...(options?.target === undefined ? {} : { target: options.target }),
});

/**
 * What stopped a reply or playbook step, read from `params.cause` by `chat.turn_failed` (`auth`) and `playbook.failed`
 * (both): `auth` is a rejected sign-in, `routing` is no usable model. Without it, the surface offers its usual recovery.
 */
const stoppedBy = (params: SurfaceParams, cause: PlaybookFailureCause): boolean => params['cause'] === cause;

const RELOAD = 'Reload the page and try again.';
const RETRY = 'Try again in a moment.';
const REFRESH = 'Refresh and try again.';

const RETRY_ACT = act('retry', 'Try again', { primary: true });
const ASK_LEAD_ACT = act('ask_lead', 'Ask Lead to fix', { primary: true });
const ASK_LEAD_SECONDARY = act('ask_lead', 'Ask Lead to fix');
const OPEN_SUBSCRIPTIONS_PRIMARY = act('open_subscriptions', 'Open Subscriptions', { primary: true });
const EDIT_WORKFLOW_PRIMARY = act('edit_workflow', 'Edit workflow', { primary: true });
const RUN_AGAIN_SECONDARY = act('run_again', 'Run again');
const OPEN_PROJECT_SETTINGS_PRIMARY = act('open_project_settings', 'Project settings', { primary: true });
const OPEN_CONNECTIONS_SECONDARY = act('open_project_settings', 'Open Connections', { target: 'connections' });
const OPEN_LOGS_SECONDARY = act('open_logs', 'Open logs');
const CHANGE_AUDIT_MODEL_PRIMARY = act('change_audit_model', 'Change model', { primary: true });
const CHANGE_AUDIT_MODEL_SECONDARY = act('change_audit_model', 'Change model');
const RESUME_PRIMARY = act('resume', 'Resume', { primary: true });
const RESUME_SECONDARY = act('resume', 'Resume');
const DISMISS_ACT = act('dismiss', 'Dismiss');
const DISMISS_PRIMARY = act('dismiss', 'Dismiss', { primary: true });

/** Canonical entries for every slice hold state (`HOLD_CODES`). */
const HOLD_SURFACES = {
  'hold.escalation_exhausted': (p): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Build stuck',
    title: 'Build paused after repeated failures',
    body: `The “${text(p, 'step', 'current')}” step kept failing, so Relay paused this build.`,
    nextStep: 'Ask Lead to fix the cause, or open the build to inspect the details.',
    actions: [ASK_LEAD_ACT, act('open_slice', 'Open')],
  }),
  'hold.needs_decision': (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Needs decision',
    title: 'Decision needed before continuing',
    body: 'This build stopped with a question that needs your answer.',
    nextStep: 'Reply with your decision to continue, or approve the work as-is.',
    actions: [act('open_slice', 'Reply & continue', { primary: true }), act('approve', 'Approve as-is')],
  }),
  'hold.waiting_owner': (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Ready for review',
    title: 'Ready for your review',
    body: 'The current step finished and is waiting for your approval.',
    nextStep: 'Approve to continue, or request changes with your notes.',
    actions: [act('approve', 'Approve & continue', { primary: true }), act('request_changes', 'Request changes')],
  }),
  /** `failed`: how many checks failed; Lead is offered only when there is a failure to fix. */
  'hold.owner_requested': (p): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Needs sign-off',
    title: 'Confirm checks before merging',
    body: 'One or more checks need your sign-off before this build can merge.',
    nextStep: Number(p['failed'] ?? 0) > 0 ? 'Approve the checks, re-run them, or ask Lead to fix the failures.' : 'Approve the checks, or re-run them.',
    actions: [
      act('approve', 'Approve checks', { primary: true }),
      act('run_again', 'Re-run checks'),
      ...(Number(p['failed'] ?? 0) > 0 ? [ASK_LEAD_SECONDARY] : []),
    ],
  }),
  'hold.no_model': (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'No model ready',
    title: 'No AI model available for this step',
    body: 'None of the configured models for this step are signed in or ready.',
    nextStep: 'Check your subscriptions, then resume this build.',
    actions: [OPEN_SUBSCRIPTIONS_PRIMARY, RESUME_SECONDARY],
  }),
  'hold.no_reviewer': (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Reviewer needed',
    title: 'An independent reviewer is needed',
    body: 'This step requires a reviewer model from a different provider than the builder.',
    nextStep: 'Update the workflow to add another reviewer, then resume.',
    actions: [EDIT_WORKFLOW_PRIMARY, RESUME_SECONDARY],
  }),
  'hold.check_did_not_run': (): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Checks couldn’t run',
    title: 'Project checks couldn’t run',
    body: 'Relay couldn’t start or finish the project’s check command.',
    nextStep: 'Try running the checks again, or ask Lead to fix the setup.',
    actions: [RETRY_ACT, ASK_LEAD_SECONDARY],
  }),
  'hold.merge_failed': (p): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Merge conflict',
    title: `Couldn’t merge cleanly into ${text(p, 'branch', 'the target branch')}`,
    body: 'This build clashes with newer changes on the target branch.',
    nextStep: 'Ask Lead to resolve the conflicts, or try again.',
    actions: [act('ask_lead', 'Ask Lead to resolve', { primary: true }), act('retry', 'Try again')],
  }),
  'hold.quota': (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Paused · usage limit',
    title: 'Waiting for usage limit reset',
    body: 'The configured model hit its usage limit, so this build is paused.',
    nextStep: 'Wait for the reset, resume now, or choose another model in Workflows.',
    actions: [act('resume', 'Resume now', { primary: true }), act('edit_workflow', 'Edit workflow')],
  }),
  'hold.baseline_failing': (p): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Main branch failing',
    title: `Checks on ${text(p, 'branch', 'the main branch')} are failing`,
    body: 'Relay paused new merges until the main branch checks pass again.',
    nextStep: 'View the failing checks, ask Lead to fix them, or recheck now.',
    actions: [act('open_checks', 'View main checks', { primary: true }), ASK_LEAD_SECONDARY, act('run_again', 'Recheck now')],
  }),
  'hold.stopped': (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Stopped',
    title: 'You stopped this build',
    body: 'Work is paused until you retry or put it back into planning.',
    actions: [],
  }),
} as const satisfies Readonly<Record<`hold.${HoldCode}`, SurfaceBuilder>>;

const releaseFailure = (badge: string, title: string, body: string): SurfaceBuilder => () => ({
  tone: 'destructive', badge, title, body,
  nextStep: 'Dismiss cancels and removes this pending release. Its slices stay available for a future release.',
  actions: [ASK_LEAD_ACT, act('retry', 'Try again'), DISMISS_ACT],
});

/** Releases, main-branch checks, playbooks, and scheduled triggers. */
const WORKFLOW_SURFACES = {
  'check.failed': (p): SurfaceTemplate => ({
    tone: 'destructive',
    badge: text(p, 'outcome', 'Failed'),
    title: 'Project check',
    body: text(p, 'phase', 'This check didn’t pass.'),
    actions: [ASK_LEAD_ACT],
  }),
  'release.verify_failed': releaseFailure('Checks failed', 'Release checks failed',
    'Checks didn’t pass for this release, so publishing was paused.'),
  'release.prepare_failed': releaseFailure('Preparation failed', 'Release couldn’t be prepared',
    'Relay stopped while preparing the release for approval.'),
  'release.publish_failed': releaseFailure('Publish failed', 'Release couldn’t be published',
    'Relay stopped before the release finished publishing.'),
  'release.probe_failed': (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Registry check failed',
    title: 'Couldn’t verify container images',
    body: 'Relay couldn’t reach the container registry to check one or more images.',
    nextStep: 'Check the images again, or verify your registry details in Connections.',
    actions: [act('retry', 'Check images again', { primary: true }), OPEN_CONNECTIONS_SECONDARY],
  }),
  'release.awaiting_gate': (p): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Ready to release',
    title: `Ready to publish ${text(p, 'version', 'this release')}`,
    body: 'All checks passed and this release is waiting for your approval.',
    nextStep: 'Open the release to review and publish it.',
    actions: [act('open_release', 'Open release', { primary: true })],
  }),
  'baseline.failed': (p): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Main branch failing',
    title: `Checks failed on ${text(p, 'branch', 'the main branch')}`,
    body: 'One or more project checks failed on the latest version.',
    nextStep: 'Ask Lead to fix the failure, or run the checks again.',
    actions: [ASK_LEAD_ACT, act('run_again', 'Run checks again')],
  }),
  'playbook.failed': (p): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Playbook failed',
    title: `${text(p, 'playbook', 'The playbook')} stopped on ${text(p, 'step', 'a step')}`,
    ...(stoppedBy(p, 'auth') ? {
      body: 'The AI model for this step isn’t signed in.',
      nextStep: 'Sign in again in Subscriptions, then run the playbook again.',
      actions: [OPEN_SUBSCRIPTIONS_PRIMARY, RUN_AGAIN_SECONDARY],
    } : stoppedBy(p, 'routing') ? {
      body: 'None of the AI models chosen for this step are available.',
      nextStep: 'Check your subscriptions or choose another model in the workflow, then run the playbook again.',
      actions: [OPEN_SUBSCRIPTIONS_PRIMARY, act('edit_workflow', 'Edit workflow'), RUN_AGAIN_SECONDARY],
    } : {
      body: 'The playbook couldn’t finish this step.',
      nextStep: 'Ask Lead to fix the problem, or run the playbook again.',
      actions: [ASK_LEAD_ACT, RUN_AGAIN_SECONDARY],
    }),
  }),
  'playbook.awaiting_gate': (p): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Approval needed',
    title: `${text(p, 'playbook', 'This playbook')} is waiting for your approval`,
    body: 'Review the current result before continuing to the next step.',
    actions: [act('approve', 'Approve', { primary: true }), act('request_changes', 'Request changes')],
  }),
  'trigger.failed': (p): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Run failed',
    title: p['trigger'] ? `${text(p, 'trigger', 'Scheduled')} run failed` : 'Scheduled run failed',
    body: 'The scheduled playbook stopped before finishing.',
    nextStep: 'Run it again, or ask Lead to look into what stopped it.',
    actions: [act('run_again', 'Run again', { primary: true }), ASK_LEAD_SECONDARY],
  }),
} as const satisfies Record<string, SurfaceBuilder>;

/** System Architecture problems and notices (each key matches an `AUDIT_REASONS` entry). */
const AUDIT_PROBLEMS = {
  disabled: (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Architecture off',
    title: 'Architecture is off',
    body: 'Reviews are turned off for this project.',
    nextStep: 'Turn on Architecture in project settings.',
    actions: [OPEN_PROJECT_SETTINGS_PRIMARY],
  }),
  invalid_input: (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Check entries',
    title: 'Check your entries',
    body: 'Some review information is missing or invalid.',
    nextStep: 'Check the values and try again.',
    actions: [RETRY_ACT],
  }),
  forbidden: (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Approval needed',
    title: 'Approval needed',
    body: 'You don’t have permission to make this change.',
    nextStep: 'Ask the project owner to review it.',
    actions: [],
  }),
  not_found: (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Not found',
    title: 'Item not found',
    body: 'This item isn’t in the review.',
    nextStep: 'Reload the review and choose another item.',
    actions: [RETRY_ACT],
  }),
  stale_entity: (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Item changed',
    title: 'This item has changed',
    body: 'The current map no longer shows this item.',
    nextStep: 'Open the original evidence in the issue.',
    actions: [RETRY_ACT],
  }),
  stale_snapshot: (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Map changed',
    title: 'The map has changed',
    body: 'New results are available.',
    nextStep: 'Reload the map.',
    actions: [RETRY_ACT],
  }),
  stale_config: (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Settings changed',
    title: 'Settings have changed',
    body: 'The review settings changed while you were working.',
    nextStep: 'Reload the settings and check your choices.',
    actions: [RETRY_ACT],
  }),
  stale_issue: (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Issue changed',
    title: 'This issue has changed',
    body: 'The decision or evidence has changed.',
    nextStep: 'Reopen the issue and check the latest details.',
    actions: [RETRY_ACT],
  }),
  stale_run: (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Review changed',
    title: 'The review has changed',
    body: 'The review moved on since you opened it.',
    nextStep: 'Refresh to see the available actions.',
    actions: [RETRY_ACT],
  }),
  expired: (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Expired',
    title: 'This choice has expired',
    body: 'The time allowed for this decision has passed.',
    nextStep: 'Check the current issue before deciding again.',
    actions: [RETRY_ACT],
  }),
  no_commit: (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'No commit yet',
    title: 'No saved commit yet',
    body: 'The branch has no saved version to review.',
    nextStep: 'Commit your changes first.',
    actions: [RETRY_ACT],
  }),
  target_unavailable: (p): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Branch unavailable',
    title: `Couldn’t open ${text(p, 'branch', 'the selected branch')}`,
    body: 'Relay couldn’t open the selected branch on this computer.',
    nextStep: 'Select a local branch in Project settings.',
    actions: [OPEN_PROJECT_SETTINGS_PRIMARY],
  }),
  inventory_incomplete: (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Files missing',
    title: 'Some files are missing',
    body: 'Relay couldn’t finish listing the files to review.',
    nextStep: 'Check access to the project and run the review again.',
    actions: [RETRY_ACT],
  }),
  evidence_changed: (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Code changed',
    title: 'The code has changed',
    body: 'The evidence comes from an earlier version.',
    nextStep: 'Run a new review before closing this issue.',
    actions: [act('run_again', 'Run review again', { primary: true })],
  }),
  model_unavailable: (p): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Model unavailable',
    title: `${text(p, 'model', 'The selected model')} isn’t signed in or ready`,
    body: 'The selected model can’t run here.',
    nextStep: 'Check your subscription or pick another model.',
    actions: [OPEN_SUBSCRIPTIONS_PRIMARY, CHANGE_AUDIT_MODEL_SECONDARY, RESUME_SECONDARY],
  }),
  isolation_unavailable: (p): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Model not supported',
    title: `${text(p, 'model', 'This model')} can’t run isolated reviews`,
    body: 'Relay couldn’t keep the review separate from your files and tools.',
    nextStep: 'Switch to Claude (Sonnet or Opus) in Settings, then resume.',
    actions: [CHANGE_AUDIT_MODEL_PRIMARY, RESUME_SECONDARY],
  }),
  context_unknown: (p): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Model limit unknown',
    title: `Couldn’t verify context size for ${text(p, 'model', 'this model')}`,
    body: 'Relay couldn’t confirm how much text the model can read.',
    nextStep: 'Choose a model with a known context window.',
    actions: [CHANGE_AUDIT_MODEL_PRIMARY, RESUME_SECONDARY],
  }),
  context_too_small: (p): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Model limit too small',
    title: `${text(p, 'model', 'This model')} can’t fit this review chunk`,
    body: 'The model can’t read the required evidence in one turn.',
    nextStep: 'Choose a model with a larger context window.',
    actions: [CHANGE_AUDIT_MODEL_PRIMARY, RESUME_SECONDARY],
  }),
  lease_unavailable: (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Waiting for slot',
    title: 'No review slot available',
    body: 'Other work is using the available capacity.',
    nextStep: 'Resume when a slot is free.',
    actions: [RESUME_PRIMARY],
  }),
  tool_attempt: (p): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Review paused',
    title: `${text(p, 'model', 'This model')} tried to use a tool`,
    body: 'Reviews can only use the evidence provided.',
    nextStep: 'Choose a model that supports no-tools reviews.',
    actions: [CHANGE_AUDIT_MODEL_PRIMARY, RESUME_SECONDARY],
  }),
  frame_limit: (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Message too large',
    title: 'A message was too large',
    body: 'One message exceeded the review size limit.',
    nextStep: 'Check the blocked area before resuming.',
    actions: [RESUME_PRIMARY],
  }),
  aggregate_limit: (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Size limit reached',
    title: 'The review exchanged too much data',
    body: 'The conversation reached its size limit.',
    nextStep: 'Check the unfinished area before resuming.',
    actions: [RESUME_PRIMARY],
  }),
  answer_limit: (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Answer too long',
    title: 'The answer was too long',
    body: 'Relay couldn’t accept the entire answer.',
    nextStep: 'Check the unfinished area before resuming.',
    actions: [RESUME_PRIMARY],
  }),
  invalid_reply: (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Incomplete answer',
    title: 'Incomplete answer',
    body: 'The model didn’t return a usable review.',
    nextStep: 'Check the unfinished area before resuming.',
    actions: [RESUME_PRIMARY],
  }),
  insufficient_evidence: (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'More evidence needed',
    title: 'More evidence needed',
    body: 'Relay couldn’t verify the claim from the supplied code.',
    nextStep: 'Check the cited files before resuming.',
    actions: [RESUME_PRIMARY],
  }),
  budget: (p): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Paused',
    title: p['checked'] !== undefined && p['total'] !== undefined ? `Checked ${p['checked']} of ${p['total']} areas` : 'Review paused',
    body: 'The review used its allowance for this session.',
    nextStep: 'Progress is saved. Resume anytime to continue.',
    actions: [RESUME_PRIMARY],
  }),
  timeout: (p): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Paused',
    title: p['checked'] !== undefined && p['total'] !== undefined ? `Checked ${p['checked']} of ${p['total']} areas` : 'The review took too long',
    body: 'The current step ran out of time.',
    nextStep: 'Progress is saved. Resume anytime to continue.',
    actions: [RESUME_PRIMARY],
  }),
  stopped: (p): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Paused',
    title: p['checked'] !== undefined && p['total'] !== undefined ? `Checked ${p['checked']} of ${p['total']} areas` : 'Review stopped',
    body: 'You stopped the review before it finished.',
    nextStep: 'Progress is saved. Resume anytime to continue.',
    actions: [RESUME_PRIMARY],
  }),
  interrupted: (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Interrupted',
    title: 'Review interrupted',
    body: 'The last step may have used part of your allowance.',
    nextStep: 'Check progress before agreeing to retry.',
    actions: [RESUME_PRIMARY],
  }),
  storage_error: (): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Save failed',
    title: 'Couldn’t save the review',
    body: 'Relay couldn’t write the results on this computer.',
    nextStep: 'Check free space and project access.',
    actions: [RETRY_ACT],
  }),
} as const satisfies Record<string, SurfaceBuilder>;

type AuditReason = keyof typeof AUDIT_PROBLEMS;
export const AUDIT_REASONS = Object.keys(AUDIT_PROBLEMS) as [AuditReason, ...AuditReason[]];

/** Architecture notices that aren't problem reasons. */
const AUDIT_EXTRA_SURFACES = {
  'audit.paused': (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Paused',
    title: 'Review paused',
    body: 'The review paused before it finished.',
    nextStep: 'Check the current review in System Architecture.',
    actions: [RESUME_PRIMARY],
  }),
  'audit.failed': (): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Check failed',
    title: 'Architecture check couldn’t finish',
    body: 'The previous map is still available.',
    nextStep: 'Try again, or ask Lead to investigate what went wrong.',
    actions: [RETRY_ACT, ASK_LEAD_SECONDARY],
  }),
  'audit.schedule_retired': (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Updated',
    title: 'Automatic schedules were retired',
    body: 'Reviews now start manually or after a milestone.',
    actions: [DISMISS_PRIMARY],
  }),
  'audit.static_scanning': (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Scanning',
    title: 'Mapping codebase structure',
    body: 'Reading the pinned branch to map modules, dependencies, and complex functions locally (no AI tokens).',
    actions: [],
  }),
  'audit.static_empty': (): SurfaceTemplate => ({
    tone: 'info',
    badge: 'Ready to scan',
    title: 'No architecture map yet',
    body: 'Build a local map of packages and dependencies, or run a full AI review.',
    actions: [act('run_again', 'Scan codebase', { primary: true })],
  }),
  'audit.static_failed': (): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Scan failed',
    title: 'Could not scan this codebase',
    body: 'Static analysis could not complete on this repository.',
    nextStep: 'Try scanning again, or ask Lead to check the project setup.',
    actions: [RETRY_ACT, ASK_LEAD_SECONDARY],
  }),
} as const satisfies Record<string, SurfaceBuilder>;

/** Previews, chat, approvals, and A/B tests. */
const INTERACTIVE_SURFACES = {
  'preview.crashed': (): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Preview stopped',
    title: 'Preview stopped running',
    body: 'The preview process exited unexpectedly.',
    nextStep: 'Ask Lead to fix it, restart the preview, or open the logs.',
    actions: [ASK_LEAD_ACT, act('retry', 'Restart'), OPEN_LOGS_SECONDARY],
  }),
  'preview.killed': (): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Preview stopped',
    title: 'Preview stopped running',
    body: 'The preview was shut down from outside Relay.',
    nextStep: 'Ask Lead to fix it, restart the preview, or open the logs.',
    actions: [ASK_LEAD_ACT, act('retry', 'Restart'), OPEN_LOGS_SECONDARY],
  }),
  'preview.config_error': (): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Setup needed',
    title: 'Preview setup couldn’t start',
    body: 'Relay couldn’t start the preview with the current settings.',
    nextStep: 'Update the preview setup, ask Lead to fix it, or open the logs.',
    actions: [act('configure_preview', 'Configure', { primary: true }), ASK_LEAD_SECONDARY, OPEN_LOGS_SECONDARY],
  }),
  'chat.turn_failed': (p): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Reply failed',
    title: 'Lead couldn’t finish that reply',
    ...(stoppedBy(p, 'auth') ? {
      body: 'The AI model for this chat isn’t signed in.',
      nextStep: 'Sign in again in Subscriptions, then resend your message.',
      actions: [OPEN_SUBSCRIPTIONS_PRIMARY],
    } : {
      body: 'The reply stopped before it finished.',
      nextStep: 'Try sending it again.',
      actions: [RETRY_ACT],
    }),
  }),
  'chat.rate_limited': (p): SurfaceTemplate => ({
    tone: 'warning',
    badge: 'Usage limit',
    title: `${text(p, 'model', 'This model')} hit its usage limit`,
    body: `This model can’t answer until ${text(p, 'time', 'its limit resets')}.`,
    nextStep: 'Move this chat to another model, or wait until the limit resets.',
    actions: [
      act('retry', `Move chat to ${text(p, 'fallback', 'another model')}`, { primary: true, target: 'fallback' }),
      act('dismiss', `Wait until ${text(p, 'time', 'reset')}`),
    ],
  }),
  'approval.failed': (): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Action failed',
    title: 'Action couldn’t complete',
    body: 'Relay couldn’t finish that approval action.',
    nextStep: 'Ask Lead to look into what went wrong.',
    actions: [act('ask_lead', 'Ask Lead', { primary: true })],
  }),
  'approval.unconfirmed': (): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'Status unknown',
    title: 'Relay restarted mid-action',
    body: 'Relay restarted before confirming whether that action finished.',
    nextStep: 'Refresh to see the current status.',
    actions: [act('retry', 'Refresh', { primary: true })],
  }),
  'abtest.failed': (): SurfaceTemplate => ({
    tone: 'destructive',
    badge: 'A/B test failed',
    title: 'A/B test couldn’t finish',
    body: 'The replay test stopped before producing a result.',
    actions: [DISMISS_PRIMARY],
  }),
} as const satisfies Record<string, SurfaceBuilder>;

/** All non-audit problem reasons (transport, slices, chat, files, git, docker, releases, coordinator, efficiency). */
const GENERAL_PROBLEMS = {
  // Transport
  page_out_of_date: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Reload needed', title: 'This page is out of date', body: 'Relay couldn’t understand what this page sent.', nextStep: RELOAD, actions: [RETRY_ACT] }),
  answer_mismatch: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Out of step', title: 'Relay and this page are out of step', body: 'Relay answered something this page didn’t ask.', nextStep: RELOAD, actions: [RETRY_ACT] }),
  not_available_here: (): SurfaceTemplate => ({ tone: 'info', badge: 'Unavailable', title: 'Not available in this version', body: 'This version of Relay can’t do that yet.', nextStep: 'Update Relay, then try again.', actions: [DISMISS_ACT] }),
  relay_unreachable: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Disconnected', title: 'Relay can’t be reached', body: 'This page lost its connection to Relay.', nextStep: 'Check your connection; Relay reconnects on its own.', actions: [RETRY_ACT] }),
  project_restarting: (): SurfaceTemplate => ({ tone: 'info', badge: 'Restarting', title: 'This project is restarting', body: 'Relay couldn’t reach the project just now.', nextStep: RETRY, actions: [RETRY_ACT] }),
  project_slow: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Timed out', title: 'This project took too long to answer', body: 'Relay stopped waiting for the project.', nextStep: 'Try again; if it keeps happening, restart the project from Home.', actions: [RETRY_ACT] }),
  something_went_wrong: (p): SurfaceTemplate => ({
    tone: 'destructive', badge: 'Error', title: 'Relay couldn’t do that', body: text(p, 'explanation', 'Something went wrong on Relay’s side.'),
    ...(p['explanation'] === undefined && { nextStep: 'Try again.' }), actions: [RETRY_ACT],
  }),
  // Slices, holds and the timeline
  slice_changed: (): SurfaceTemplate => ({ tone: 'info', badge: 'Updated', title: 'This slice changed', body: 'It changed while you were looking at it.', nextStep: REFRESH, actions: [RETRY_ACT] }),
  slice_gone: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Removed', title: 'This slice no longer exists', body: 'It was removed before Relay could act on it.', actions: [DISMISS_ACT] }),
  slice_edited_elsewhere: (): SurfaceTemplate => ({ tone: 'info', badge: 'Conflict', title: 'Someone else changed this slice', body: 'It was edited a moment ago, so your change wasn’t saved.', nextStep: REFRESH, actions: [RETRY_ACT] }),
  slice_busy: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Busy', title: 'That can’t be done while the slice is building', body: 'The slice is being worked on right now.', nextStep: 'Stop it first.', actions: [DISMISS_ACT] }),
  step_needs_model: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'No model ready', title: 'No AI model is chosen', body: `No AI model is chosen for the “${text(p, 'step', 'this')}” step.`, nextStep: 'Choose one in Workflows, then try again.', actions: [EDIT_WORKFLOW_PRIMARY] }),
  step_failed_repeatedly: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Build stuck', title: 'A step keeps failing', body: `The “${text(p, 'step', 'this')}” step failed ${p['attempts'] === 1 ? 'once' : `${text(p, 'attempts', 'several')} times in a row`}.`, nextStep: 'Open the build to see why.', actions: [act('open_slice', 'Open build', { primary: true }), ASK_LEAD_SECONDARY] }),
  workflow_missing: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Workflow missing', title: 'This build’s workflow is gone', body: `This build uses a workflow (“${text(p, 'workflow', 'unnamed')}”) that this project no longer has.`, nextStep: 'Choose another in Work, then try again.', actions: [EDIT_WORKFLOW_PRIMARY] }),
  workflow_has_no_steps: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'No steps enabled', title: 'This workflow has nothing to run', body: `The “${text(p, 'workflow', 'chosen')}” workflow has no step turned on, so there’s nothing to build the slice with.`, nextStep: 'Turn a step on in Workflows, then try again.', actions: [EDIT_WORKFLOW_PRIMARY] }),
  workflow_cannot_take_changes: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'No repair step', title: 'Nowhere to send your changes', body: `The “${text(p, 'workflow', 'chosen')}” workflow has no repair or build step to send your changes to.`, nextStep: 'Add one in Workflows, or approve the step instead.', actions: [EDIT_WORKFLOW_PRIMARY] }),
  slice_not_paused: (): SurfaceTemplate => ({ tone: 'info', badge: 'Not paused', title: 'There’s nothing to retry', body: 'This slice isn’t paused at a step.', nextStep: REFRESH, actions: [RETRY_ACT] }),
  slice_not_building: (): SurfaceTemplate => ({ tone: 'info', badge: 'Not running', title: 'This slice isn’t building', body: 'It isn’t being worked on right now, so there’s nothing to stop.', nextStep: REFRESH, actions: [RETRY_ACT] }),
  slice_waiting_on_others: (): SurfaceTemplate => ({ tone: 'info', badge: 'Waiting', title: 'This slice waits on other work', body: 'Other slices it depends on haven’t finished yet.', nextStep: 'Build it once they’re done, or let it start by itself when they are.', actions: [DISMISS_ACT] }),
  release_not_paused: (): SurfaceTemplate => ({ tone: 'info', badge: 'Not paused', title: 'There’s nothing to retry', body: 'This release isn’t paused.', nextStep: REFRESH, actions: [RETRY_ACT] }),
  approval_declined: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Declined', title: 'You declined approval', body: 'The step is waiting on a different decision.', nextStep: 'Retry to run the step again, or put the slice back.', actions: [RETRY_ACT] }),
  waiting_for_approval: (p): SurfaceTemplate => ({ tone: 'info', badge: 'Approval needed', title: 'Needs your approval', body: `Waiting for your approval at the “${text(p, 'step', 'approval')}” step.`, actions: [act('approve', 'Approve', { primary: true }), act('request_changes', 'Request changes')] }),
  retry_scheduled: (p): SurfaceTemplate => ({ tone: 'info', badge: 'Retry scheduled', title: 'Will try again automatically', body: `Relay will try again at ${text(p, 'time', 'a later time')}.`, actions: [act('resume', 'Resume now', { primary: true })] }),
  merge_clash: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Merge conflict', title: 'This build clashes with newer work', body: 'Its changes clash with newer work on the main branch, and Relay couldn’t combine them automatically.', nextStep: 'Open the build to see the files, then try again.', actions: [act('ask_lead', 'Ask Lead to resolve', { primary: true }), act('open_slice', 'Open build')] }),
  // Chat and documents
  chat_gone: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Removed', title: 'This chat no longer exists', body: 'It was removed.', nextStep: 'Go back to the current chat.', actions: [act('open_chat', 'Open chat', { primary: true })] }),
  chat_busy: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Busy', title: 'Lead couldn’t finish this reply', body: 'Relay was busy with other work.', nextStep: 'Send your message again.', actions: [RETRY_ACT] }),
  chat_compact_failed: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Busy', title: 'Lead couldn’t compact this chat', body: 'Relay was busy with other work, so the chat wasn’t shortened.', nextStep: 'Try compacting again in a moment.', actions: [RETRY_ACT] }),
  side_question_failed: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Reply failed', title: 'Lead couldn’t answer this side question', body: 'The answer stopped before it finished.', nextStep: 'Ask it again.', actions: [RETRY_ACT] }),
  settings_not_saved: (p): SurfaceTemplate => ({ tone: 'destructive', badge: 'Settings', title: 'Not saved', body: text(p, 'explanation', 'Check the highlighted fields and try again.'), actions: [] }),
  clipboard_unavailable: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Copy failed', title: 'Clipboard unavailable', body: 'Open Relay over HTTPS to copy to the clipboard.', actions: [] }),
  folder_already_added: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Already added', title: 'This folder is already a project', body: 'Open the existing project or choose another folder.', actions: [] }),
  file_missing: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Missing file', title: 'This file is no longer there', body: 'Check whether it was moved or deleted.', actions: [] }),
  blocked_auth_link: (p): SurfaceTemplate => ({ tone: 'destructive', badge: 'Blocked', title: p.verification ? 'Blocked verification link' : 'Blocked sign-in link', body: 'The provider returned a link outside its allowed HTTPS sites.', nextStep: 'Restart sign-in or choose another sign-in method.', actions: [] }),
  file_exists: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Duplicate file', title: 'That file is already here', body: `${text(p, 'file', 'A file with that name')} is already in this project.`, nextStep: 'Rename it or replace the existing file.', actions: [DISMISS_ACT] }),
  files_unreadable: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Read failed', title: 'Relay couldn’t read this project’s files', body: 'The folder that holds them couldn’t be opened.', nextStep: 'Press Retry.', actions: [RETRY_ACT] }),
  // Projects, the wizard and workers
  folder_missing: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Folder missing', title: 'There’s no folder there', body: `There’s no folder at ${text(p, 'folder', 'that address')}.`, nextStep: 'Check the spelling, or pick it from the list.', actions: [DISMISS_ACT] }),
  folder_not_allowed: (): SurfaceTemplate => ({ tone: 'warning', badge: 'No access', title: 'Relay can’t open this folder', body: 'This computer doesn’t let Relay look inside it.', nextStep: 'Go up a level and choose another.', actions: [DISMISS_ACT] }),
  git_missing: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Git missing', title: 'Git isn’t installed', body: 'Relay needs Git to work with projects, and this computer doesn’t have it.', nextStep: 'Install Git, then try again.', actions: [RETRY_ACT] }),
  git_cannot_open: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Invalid repo', title: 'Git wouldn’t open this folder', body: 'The folder isn’t a Git project Relay can use.', nextStep: 'Check it’s the right folder.', actions: [DISMISS_ACT] }),
  repository_not_found: (p): SurfaceTemplate => p['branch'] === undefined
    ? { tone: 'warning', badge: 'Not found', title: 'No repository at that address', body: 'Relay couldn’t find a repository there.', nextStep: 'Check the address and try again.', actions: [RETRY_ACT] }
    : { tone: 'warning', badge: 'Not found', title: 'That branch isn’t there', body: `The repository has no branch called “${text(p, 'branch', 'that')}”.`, nextStep: 'Check the branch name, or leave it empty to use the main branch.', actions: [RETRY_ACT] },
  repository_needs_sign_in: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Sign-in required', title: 'This repository needs a sign-in', body: 'It needs a sign-in that Relay can’t do for you.', nextStep: 'Use an SSH address, or an HTTPS address that includes an access token.', actions: [OPEN_CONNECTIONS_SECONDARY] }),
  project_files_left_behind: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Files remain', title: 'The project was removed, but some files remain', body: `The project was removed from Relay, but some files in ${text(p, 'folder', 'its folder')} couldn’t be deleted.`, nextStep: 'Delete that folder yourself.', actions: [DISMISS_ACT] }),
  tool_install_failed: (p): SurfaceTemplate => ({ tone: 'destructive', badge: 'Install failed', title: `Couldn’t install ${text(p, 'tool', 'the tool')}`, body: `Relay couldn’t install ${text(p, 'tool', 'it')} on this computer.`, nextStep: 'Check its internet connection and free disk space, then try again.', actions: [RETRY_ACT] }),
  no_projects_folder: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Setup needed', title: 'No folder for cloned projects', body: 'Relay hasn’t been given a folder to keep cloned projects in.', nextStep: 'Whoever installed Relay needs to set it. You can still add a folder that’s already on this computer.', actions: [DISMISS_ACT] }),
  worker_unavailable: (): SurfaceTemplate => ({ tone: 'warning', badge: 'No computer ready', title: 'No computer is ready for this work', body: 'None of the connected computers can do this job right now.', nextStep: 'Check your workers in Settings.', actions: [OPEN_PROJECT_SETTINGS_PRIMARY] }),
  // Preview, Docker and releases
  docker_not_running: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Docker stopped', title: 'Docker isn’t running', body: 'Relay needs Docker for this, and it isn’t answering.', nextStep: 'Check Docker is installed and running, then try again.', actions: [RETRY_ACT] }),
  docker_timed_out: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Timed out', title: 'Docker took too long', body: `Docker took more than ${text(p, 'waited', 'a few minutes')}, so Relay stopped waiting.`, nextStep: 'Try again.', actions: [RETRY_ACT] }),
  docker_helper_not_set_up: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Setup needed', title: 'Relay’s Docker helper is not set up', body: 'This computer has no working connection to the Docker helper.', nextStep: 'Check how Relay was installed, then try again.', actions: [RETRY_ACT] }),
  docker_helper_unresponsive: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Unresponsive', title: 'Relay’s Docker helper is not responding', body: 'Relay couldn’t get an answer from it.', nextStep: 'Check it is running, then try again.', actions: [RETRY_ACT] }),
  docker_helper_failed: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Helper failed', title: 'Relay’s Docker helper couldn’t do that', body: 'It reported a problem while working.', nextStep: 'Try again; if it repeats, check the helper’s logs.', actions: [RETRY_ACT] }),
  docker_remote_signin: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Remote Docker', title: 'Docker is set to use another computer', body: `Relay can only sign in to a registry with Docker on this computer, but Docker is set to use ${text(p, 'host', 'another one')}.`, nextStep: 'Switch Docker back to this computer, then try again.', actions: [RETRY_ACT] }),
  preview_service_crashed: (p): SurfaceTemplate => ({ tone: 'destructive', badge: 'Preview stopped', title: 'The preview stopped', body: `“${text(p, 'service', 'The app')}” stopped, so the preview isn’t running.`, nextStep: 'Open the logs to see what it printed.', actions: [ASK_LEAD_ACT, act('retry', 'Restart'), OPEN_LOGS_SECONDARY] }),
  preview_service_killed: (p): SurfaceTemplate => ({ tone: 'destructive', badge: 'Preview stopped', title: 'The preview was shut down', body: `“${text(p, 'service', 'The app')}” was shut down from outside Relay.`, nextStep: 'Start the preview again, or open the logs.', actions: [ASK_LEAD_ACT, act('retry', 'Restart'), OPEN_LOGS_SECONDARY] }),
  preview_command_missing: (p): SurfaceTemplate => ({ tone: 'destructive', badge: 'Setup needed', title: 'The run command didn’t work', body: `Relay couldn’t run the command for “${text(p, 'service', 'the app')}”.`, nextStep: 'Check it in Configure.', actions: [act('configure_preview', 'Configure', { primary: true }), ASK_LEAD_SECONDARY, OPEN_LOGS_SECONDARY] }),
  preview_ipv6_only: (p): SurfaceTemplate => ({ tone: 'destructive', badge: 'Connection failed', title: 'Relay can’t reach the preview', body: `“${text(p, 'service', 'The app')}” listens only on IPv6 loopback (port ${text(p, 'port', 'unknown')}), but Relay connects over IPv4.`, nextStep: 'Make it listen on 127.0.0.1 (use $HOST, or a flag such as --host 127.0.0.1), then start the preview again.', actions: [act('configure_preview', 'Configure', { primary: true }), OPEN_LOGS_SECONDARY] }),
  preview_folder_unusable: (p): SurfaceTemplate => ({ tone: 'destructive', badge: 'Setup needed', title: 'That folder can’t be used', body: `The folder ${text(p, 'folder', 'set for the preview')} cannot be used.`, nextStep: 'Check it exists, then fix it in Configure.', actions: [act('configure_preview', 'Configure', { primary: true }), OPEN_LOGS_SECONDARY] }),
  preview_compose_failed: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Setup needed', title: 'Docker couldn’t start this preview', body: 'Docker reported a problem with the Compose setup.', nextStep: 'Check the Compose file in Configure, or open the logs for details.', actions: [act('configure_preview', 'Configure', { primary: true }), OPEN_LOGS_SECONDARY] }),
  preview_restart_failed: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Restart failed', title: 'Saved, but the preview couldn’t restart', body: `${text(p, 'cause', 'Open the preview to see why.')}.`.replace(/\.\.$/, '.'), actions: [act('open_preview', 'Open preview', { primary: true }), OPEN_LOGS_SECONDARY] }),
  release_image_failed: (p): SurfaceTemplate => ({ tone: 'destructive', badge: 'Publish failed', title: 'The release didn’t finish', body: `${text(p, 'image', 'The image')} couldn’t be published: ${text(p, 'cause', 'Docker reported a problem')}.`, actions: [ASK_LEAD_ACT, act('retry', 'Try again'), DISMISS_ACT] }),
  release_command_failed: (p): SurfaceTemplate => ({ tone: 'destructive', badge: 'Checks failed', title: 'The release command failed', body: `Your release command stopped with an error (exit code ${text(p, 'code', 'unknown')}).`, nextStep: 'Fix it, then press Retry.', actions: [ASK_LEAD_ACT, act('retry', 'Try again'), DISMISS_ACT] }),
  preview_failed: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Preview failed', title: 'The preview didn’t start', body: 'Relay couldn’t get your app running for a preview.', nextStep: 'Open the preview’s details to see why.', actions: [act('open_preview', 'Open preview', { primary: true }), OPEN_LOGS_SECONDARY] }),
  release_failed: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Release failed', title: 'The release didn’t finish', body: 'Relay stopped before the release was complete.', nextStep: 'Open the release to see where it stopped.', actions: [act('open_release', 'Open release', { primary: true }), ASK_LEAD_SECONDARY] }),
  registry_sign_in_failed: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Sign-in failed', title: 'Couldn’t sign in to the registry', body: `The sign-in to ${text(p, 'registry', 'the container registry')} was refused.`, nextStep: 'Check the details in Connections.', actions: [OPEN_CONNECTIONS_SECONDARY] }),
  // Release runner reasons (replacing raw throws in release/runner.ts)
  release_wrong_workflow: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Wrong workflow', title: 'Not a release workflow', body: `The “${text(p, 'workflow', 'selected')}” workflow isn’t a release workflow.`, nextStep: 'Choose a release workflow in Workflows, then try again.', actions: [EDIT_WORKFLOW_PRIMARY] }),
  release_not_started: (): SurfaceTemplate => ({ tone: 'info', badge: 'Not started', title: 'Release hasn’t started yet', body: 'This release hasn’t begun running.', nextStep: 'Start the release before trying this action.', actions: [act('open_release', 'Open release', { primary: true })] }),
  release_publish_required: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Publish required', title: 'Publish before shipping', body: 'Relay can’t ship this release until publishing succeeds.', nextStep: 'Publish the release first, then try again.', actions: [act('open_release', 'Open release', { primary: true })] }),
  release_no_gate: (): SurfaceTemplate => ({ tone: 'info', badge: 'Not waiting', title: 'No release waiting for approval', body: 'There isn’t a release waiting at its approval step right now.', nextStep: 'Open Releases to check the current status.', actions: [act('open_release', 'Open release', { primary: true })] }),
  release_not_at_gate: (): SurfaceTemplate => ({ tone: 'info', badge: 'Not waiting', title: 'Release isn’t awaiting approval', body: 'This release isn’t paused at its approval step right now.', nextStep: REFRESH, actions: [RETRY_ACT] }),
  release_probe_required: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Images unchecked', title: 'Check container images first', body: 'Companion images haven’t been checked for this release yet.', nextStep: 'Check the images first, then continue.', actions: [act('retry', 'Check images', { primary: true })] }),
  release_no_probe_target: (): SurfaceTemplate => ({ tone: 'info', badge: 'Nothing to check', title: 'No release ready for image checks', body: 'There isn’t a release waiting for approval or paused to check images.', nextStep: 'Open Releases to check the current status.', actions: [act('open_release', 'Open release', { primary: true })] }),
  release_not_held: (): SurfaceTemplate => ({ tone: 'info', badge: 'Not paused', title: 'Release isn’t paused', body: 'This release isn’t paused right now.', nextStep: REFRESH, actions: [RETRY_ACT] }),
  release_probe_unresolved: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Registry check failed', title: 'Couldn’t verify container images', body: `The registry couldn’t be checked for ${text(p, 'images', 'one or more companion images')}.`, nextStep: 'Check the images again, or choose whether to publish each image.', actions: [act('retry', 'Check images again', { primary: true }), OPEN_CONNECTIONS_SECONDARY] }),
  release_busy: (): SurfaceTemplate => ({ tone: 'info', badge: 'Busy', title: 'This release is busy', body: 'Another action is already running for this release.', nextStep: 'Try again in a moment.', actions: [RETRY_ACT] }),
  release_changed_during_probe: (): SurfaceTemplate => ({ tone: 'info', badge: 'Release changed', title: 'Release changed during image check', body: 'The release updated while its images were being checked.', nextStep: 'Check the images again to refresh the result.', actions: [act('retry', 'Check images again', { primary: true })] }),
  release_missing: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Not found', title: 'Release not found', body: 'This release couldn’t be found.', nextStep: 'Refresh and try again.', actions: [RETRY_ACT] }),
  release_unsupported_step: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Unsupported step', title: 'Unsupported step in release workflow', body: `A release workflow can’t run a “${text(p, 'stepType', 'selected')}” step.`, nextStep: 'Edit the release workflow to use supported steps.', actions: [EDIT_WORKFLOW_PRIMARY] }),
  release_version_missing: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Version missing', title: 'Release has no version yet', body: 'The release notes step didn’t set a version number to publish.', nextStep: 'Add a version number, then try publishing again.', actions: [act('open_release', 'Open release', { primary: true })] }),
  // Coordinator reasons (replacing raw throws in pipeline/coordinator.ts)
  playbooks_unavailable: (): SurfaceTemplate => ({ tone: 'info', badge: 'Unavailable', title: 'Playbooks aren’t available here', body: 'This project can’t run playbooks right now.', actions: [DISMISS_ACT] }),
  abtests_unavailable: (): SurfaceTemplate => ({ tone: 'info', badge: 'Unavailable', title: 'A/B tests aren’t available here', body: 'This project can’t run A/B tests right now.', actions: [DISMISS_ACT] }),
  release_not_ready: (): SurfaceTemplate => ({ tone: 'info', badge: 'Not ready', title: 'No release can start right now', body: 'No completed slice is ready to release, or a release is already open.', actions: [act('open_release', 'Open release', { primary: true })] }),
  milestone_landing_unavailable: (): SurfaceTemplate => ({ tone: 'info', badge: 'Unavailable', title: 'Milestone merging isn’t available', body: 'This project can’t merge milestone branches right now.', actions: [DISMISS_ACT] }),
  quick_workflow_invalid: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Workflow invalid', title: 'Quick task workflow needs fixing', body: 'Quick tasks need a delivery workflow with merging turned on.', nextStep: 'Fix or reset the Quick task workflow in Workflows.', actions: [EDIT_WORKFLOW_PRIMARY] }),
  quick_already_in_milestone: (p): SurfaceTemplate => ({ tone: 'info', badge: 'Already grouped', title: 'Already in a milestone', body: `“${text(p, 'title', 'This slice')}” is already part of a milestone.`, actions: [DISMISS_ACT] }),
  quick_already_finished: (p): SurfaceTemplate => ({ tone: 'info', badge: 'Already finished', title: 'Quick task is already finished', body: `“${text(p, 'title', 'This quick task')}” is already done.`, nextStep: 'Add new work to a milestone instead.', actions: [DISMISS_ACT] }),
  quick_stop_confirmation_required: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Confirm stop', title: 'Stop before moving to a milestone', body: `“${text(p, 'title', 'This quick task')}” is still active or paused.`, nextStep: 'Confirm stopping it to discard unfinished work and move it to a milestone.', actions: [DISMISS_ACT] }),
  slice_stop_confirmation_required: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Confirm stop', title: 'Stop before archiving', body: `“${text(p, 'title', 'This slice')}” is currently paused.`, nextStep: 'Confirm stopping it to discard unfinished work and archive it.', actions: [DISMISS_ACT] }),
  milestone_failures_changed: (): SurfaceTemplate => ({ tone: 'info', badge: 'Updated', title: 'Milestone failures changed', body: 'The list of failed slices changed while retrying.', nextStep: 'Refresh and retry the remaining slices.', actions: [RETRY_ACT] }),
  release_target_missing: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Selection needed', title: 'Choose a release or milestone', body: 'This action needs a release or milestone to act on.', nextStep: 'Select one and try again.', actions: [DISMISS_ACT] }),
  release_image_overrides_invalid: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Invalid choice', title: 'Image choices aren’t valid here', body: 'Image overrides only apply when publishing or updating images.', nextStep: 'Adjust your selection and try again.', actions: [DISMISS_ACT] }),
  quick_request_conflict: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Request conflict', title: 'Request already used', body: 'That request key was already used for a different quick task.', nextStep: 'Send a new request for this task.', actions: [DISMISS_ACT] }),
  project_closing: (): SurfaceTemplate => ({ tone: 'info', badge: 'Closing', title: 'This project is shutting down', body: 'Relay is closing this project and can’t start new actions right now.', nextStep: RETRY, actions: [RETRY_ACT] }),
  // Git reasons (replacing raw throws in git/*)
  milestone_copy_missing: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Missing folder', title: 'No local milestone copy found', body: 'This milestone has no local working copy on disk.', nextStep: 'Run or reopen the milestone to recreate it.', actions: [DISMISS_ACT] }),
  slice_history_unavailable: (): SurfaceTemplate => ({ tone: 'warning', badge: 'History missing', title: 'Slice changes are no longer available', body: 'The local and merge history for this slice is no longer available in Git.', actions: [DISMISS_ACT] }),
  release_history_unavailable: (): SurfaceTemplate => ({ tone: 'warning', badge: 'History missing', title: 'Release changes are no longer available', body: 'The history for this release is no longer available in Git.', actions: [DISMISS_ACT] }),
  branch_name_invalid: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Invalid branch', title: 'That branch name isn’t valid', body: `“${text(p, 'branch', 'That name')}” isn’t a valid Git branch name.`, nextStep: 'Choose a valid branch name and try again.', actions: [DISMISS_ACT] }),
  branch_missing: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Branch missing', title: 'That branch doesn’t exist', body: `The branch “${text(p, 'branch', 'selected')}” wasn’t found in this repository.`, nextStep: 'Choose an existing branch in Project settings.', actions: [OPEN_PROJECT_SETTINGS_PRIMARY] }),
  target_branch_unset: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Setup needed', title: 'Target branch isn’t set', body: 'Relay doesn’t know which branch to merge changes into yet.', nextStep: 'Select a target branch in Project settings.', actions: [OPEN_PROJECT_SETTINGS_PRIMARY] }),
  pr_fix_branch_missing: (p): SurfaceTemplate => ({ tone: 'destructive', badge: 'Branch unavailable', title: 'Couldn’t read the pull request branch', body: `Relay couldn’t read “${text(p, 'branch', 'the pull request branch')}” from the remote repository.`, nextStep: 'Check the pull request still exists and try again.', actions: [RETRY_ACT] }),
  merge_step_incomplete: (): SurfaceTemplate => ({ tone: 'destructive', badge: 'Merge failed', title: 'Merge stopped before finishing', body: 'The merge step ended before completing its work.', nextStep: 'Try again, or ask Lead to look into what stopped it.', actions: [RETRY_ACT, ASK_LEAD_SECONDARY] }),
  pair_workspace_exists: (): SurfaceTemplate => ({ tone: 'info', badge: 'Already open', title: 'Pairing workspace already exists', body: 'This conversation already has an active pairing workspace.', actions: [DISMISS_ACT] }),
  pair_workspace_live: (): SurfaceTemplate => ({ tone: 'info', badge: 'Already open', title: 'Pairing workspace is already active', body: 'This pairing workspace is already running.', actions: [DISMISS_ACT] }),
  replay_commit_missing: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Version missing', title: 'Saved version not found', body: 'That saved version doesn’t exist in Git, so Relay can’t start a replay from it.', actions: [DISMISS_ACT] }),
  branch_already_exists: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Branch exists', title: 'That branch already exists', body: `The branch “${text(p, 'branch', 'chosen')}” already exists in this repository.`, nextStep: 'Choose another branch name and try again.', actions: [DISMISS_ACT] }),
  unfinished_remote_changes: (): SurfaceTemplate => ({ tone: 'warning', badge: 'Changes pending', title: 'Remote changes are partly applied', body: 'Returned changes from a remote job are only partly applied in this folder.', nextStep: 'Finish or clean up those changes before saving.', actions: [DISMISS_ACT] }),
  // Efficiency advice
  cheaper_model_works: (p): SurfaceTemplate => ({ tone: 'info', badge: 'Tip', title: 'A cheaper model does as well', body: `${text(p, 'model', 'A cheaper model')} gets it right first time just as often, at ${text(p, 'cheaper', 'less')} a run instead of ${text(p, 'current', 'more')}.`, actions: [EDIT_WORKFLOW_PRIMARY] }),
  model_stops_early: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Reliability', title: 'This model often stops early', body: `Stopped early on ${text(p, 'stopped', 'some')} of ${text(p, 'total', 'its')} runs.`, nextStep: 'Make it a later choice for this step in Workflows, or check its sign-in.', actions: [EDIT_WORKFLOW_PRIMARY] }),
  check_uses_too_much: (p): SurfaceTemplate => ({ tone: 'warning', badge: 'Resource usage', title: 'A check uses too much of the computer', body: `This check uses about ${text(p, 'used', 'more')} processors when Relay set aside ${text(p, 'allowed', 'fewer')}.`, nextStep: 'Ask Lead to make it respect Relay’s limit.', actions: [ASK_LEAD_ACT] }),
} as const satisfies Record<string, SurfaceBuilder>;

/** Every problem reason backed by one canonical surface template. */
const PROBLEM_SURFACES = {
  ...AUDIT_PROBLEMS,
  ...GENERAL_PROBLEMS,
} as const satisfies Record<string, SurfaceBuilder>;

export type ProblemReason = keyof typeof PROBLEM_SURFACES;
export const PROBLEM_REASONS = Object.keys(PROBLEM_SURFACES) as [ProblemReason, ...ProblemReason[]];

type AuditPrefixed<K extends string> = `audit.${K}`;
type ProblemPrefixed<K extends string> = `problem.${K}`;

const PREFIXED_AUDIT_PROBLEMS = Object.fromEntries(
  AUDIT_REASONS.map((reason) => [`audit.${reason}`, AUDIT_PROBLEMS[reason]]),
) as { readonly [K in AuditReason as AuditPrefixed<K>]: SurfaceBuilder };

type GeneralProblemReason = keyof typeof GENERAL_PROBLEMS;
const PREFIXED_GENERAL_PROBLEMS = Object.fromEntries(
  (Object.keys(GENERAL_PROBLEMS) as GeneralProblemReason[]).map((reason) => [`problem.${reason}`, GENERAL_PROBLEMS[reason]]),
) as { readonly [K in GeneralProblemReason as ProblemPrefixed<K>]: SurfaceBuilder };

/** The single closed registry of every user-facing surface across Relay. */
export const SURFACES = {
  ...HOLD_SURFACES,
  ...WORKFLOW_SURFACES,
  ...PREFIXED_AUDIT_PROBLEMS,
  ...AUDIT_EXTRA_SURFACES,
  ...INTERACTIVE_SURFACES,
  ...PREFIXED_GENERAL_PROBLEMS,
} as const satisfies Record<string, SurfaceBuilder>;

export type SurfaceCode = keyof typeof SURFACES;
export const SURFACE_CODES = Object.keys(SURFACES) as [SurfaceCode, ...SurfaceCode[]];

/** Maps any `ProblemReason` to its canonical `SurfaceCode` in `SURFACES` without duplicating copy. */
export function problemToSurfaceCode(reason: ProblemReason): SurfaceCode {
  if (Object.hasOwn(AUDIT_PROBLEMS, reason)) return `audit.${reason as AuditReason}`;
  return `problem.${reason as GeneralProblemReason}`;
}

const surfaceActionSchema = object({
  kind: oneOf(SURFACE_ACTION_KINDS),
  label: string(1),
  primary: optional(boolean()),
  target: optional(string(1)),
});

export const surfaceRefSchema = object({
  code: oneOf(SURFACE_CODES),
  params: optional(record(anyOf(string(), number()))),
  highlights: optional(array(string())),
  detail: optional(string()),
});
export type SurfaceRef = Infer<typeof surfaceRefSchema>;

export const renderedSurfaceSchema = object({
  code: oneOf(SURFACE_CODES),
  tone: oneOf(SURFACE_TONES),
  badge: string(1),
  title: string(1),
  body: string(1),
  nextStep: optional(string(1)),
  highlights: array(string()),
  details: nullable(string()),
  actions: array(surfaceActionSchema),
});
export type RenderedSurface = Infer<typeof renderedSurfaceSchema>;

/** Renders a typed `SurfaceRef` into the single uniform shape every web slot consumes. */
export function renderSurface(ref: SurfaceRef): RenderedSurface {
  const rendered = SURFACES[ref.code](ref.params ?? {});
  const highlights = cleanHighlights(ref.highlights);
  const details = ref.detail === undefined || ref.detail === '' ? null : ref.detail;
  return {
    code: ref.code,
    tone: rendered.tone,
    badge: rendered.badge,
    title: rendered.title,
    body: rendered.body,
    ...(rendered.nextStep === undefined ? {} : { nextStep: rendered.nextStep }),
    highlights,
    details,
    actions: rendered.actions,
  };
}
