import { workFault as fault } from '../work';
import { PULL_OWNERSHIPS } from '../github-external';
import { webhookStatus } from '../github-webhooks';
import { GITHUB_ALERT_KINDS } from '../inbox-policy';
import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, refine, string } from '../schema';
import { count, milestoneId, name, procedure, sessionId, sliceId, timestamp } from './common';

/** Where an imported issue starts: a Quick task, a pairing workspace, or a milestone to plan. */
export const EXTERNAL_DESTINATIONS = ['quick', 'worktree', 'milestone'] as const;
/** What a pull-request alert may start: a Quick task, a pairing workspace, or a turn of Lead's. */
export const EXTERNAL_REACT_ACTIONS = ['quick', 'worktree', 'lead'] as const;

/** Where the project's backlog lives: Relay's own, or GitHub Issues (the values `project_settings.work_source` stores). */
export const EXTERNAL_WORK_SOURCES = ['local', 'github'] as const;
/** Which issues the list shows: all open ones, those already started in Relay, or those assigned to the signed-in user. */
export const EXTERNAL_LIST_FILTERS = ['open', 'started', 'mine'] as const;

const listFilter = oneOf(EXTERNAL_LIST_FILTERS);
const workSource = oneOf(EXTERNAL_WORK_SOURCES);
/** The saved issue search; each part is optional and rebuilt into a safe GitHub search on the server. */
const issueFilter = object({
  state: optional(oneOf(['open', 'closed', 'all'])),
  mine: optional(boolean()),
  label: optional(string()),
  milestone: optional(string()),
  text: optional(string()),
});
const settings = object({ workSource, githubPrAlerts: boolean(), githubIssueFilter: issueFilter });

/** Comment ids the owner chose to share with the agent: outside contributors' text is never included by default. */
const commentIds = array(name);
const request = { requestId: name, includeOutsiderCommentIds: commentIds };

const row = object({
  remoteId: name, number: count, title: string(), state: oneOf(['open', 'closed']), url: string(),
  labels: array(string()), author: string(), updatedAt: timestamp, commentCount: count,
  /** Set when work already started from this issue. */
  linkId: nullable(name),
});
const comment = object({ id: name, author: string(), team: boolean(), outsider: boolean(), label: nullable(string()), body: string(), createdAt: timestamp });
const link = object({ linkId: name, remoteId: name, number: count, title: string(), url: string(), sliceId: nullable(sliceId), sessionId: nullable(sessionId), milestoneId: nullable(milestoneId) });
const started = object({ linkId: name, kind: string(), sliceId: nullable(sliceId), sessionId: nullable(sessionId), milestoneId: nullable(milestoneId), repeated: boolean() });
/** Why Own (and fixing) is unavailable on a pull request: the first safety rule that fails, else who or what holds it. */
const PULL_BLOCK_CODES = ['fork', 'read_only', 'target_branch', 'other_base', 'alerts_off', 'owned_elsewhere'] as const;
const pullRow = object({
  number: count, title: string(), url: string(), branch: string(), baseBranch: string(), draft: boolean(),
  author: object({ login: string(), kind: oneOf(['team', 'bot', 'outsider']), mine: boolean() }),
  updatedAt: timestamp,
  checks: oneOf(['passing', 'failing', 'pending', 'none']),
  review: oneOf(['approved', 'changes_requested', 'review_required', 'none']),
  /** Null while GitHub is still working out whether it conflicts. */
  conflict: nullable(boolean()),
  /** `none` = nobody on this computer watches it yet. */
  ownership: oneOf([...PULL_OWNERSHIPS, 'none'] as const),
  /** The project that watches it, set only when that is another project. */
  ownedBy: nullable(name),
  /** Relay's own work (a fix it opened) is behind this pull request. */
  local: boolean(),
  blocked: nullable(oneOf(PULL_BLOCK_CODES)),
  blockedReason: nullable(string()),
});

/** The rules over a whole input that its parts cannot state alone: a setting to change, and at most one thing to look links up for (none lists every link, as the Work screen does). */
const inputProblem = (input: { readonly op: string; readonly [key: string]: unknown }): string | null => {
  if (input.op === 'settings_set' && input['workSource'] === undefined && input['githubPrAlerts'] === undefined && input['githubIssueFilter'] === undefined) return 'give a setting to change';
  if (input.op === 'links' && [input['sliceId'], input['milestoneId'], input['sessionId']].filter((id) => id !== undefined).length > 1) return 'look up links for one thing at a time';
  return null;
};

export const pullStatusInput = object({ op: literal('pull_status'), prNumber: number({ integer: true, min: 1, max: Number.MAX_SAFE_INTEGER }) });
const flag = optional(literal(true));
const line = optional(number({ integer: true, min: 1 }));
const location = { path: optional(string()), line };
const savedDetail = object({
  title: string(), focusId: optional(string()), partial: flag, checksPartial: flag, activityPartial: flag,
  totalFailedChecks: optional(count), totalGroups: optional(count), totalItems: optional(count),
  failedChecks: array(object({
    name: string(), checkId: optional(count), url: optional(name), totalAnnotations: optional(count), truncated: flag,
    annotations: array(object({ ...location, level: string(), message: string(), excerpted: flag })),
  })),
  groups: array(object({
    kind: oneOf(['thread', 'review', 'comment']), threadId: optional(string()), ...location, startLine: line,
    outdated: flag, totalMessages: optional(count), partial: flag,
  })),
  items: array(object({
    id: string(), g: count, at: string(), editedAt: optional(string()), body: string(), verdict: optional(string()), excerpted: flag,
    author: object({ login: string(), role: optional(oneOf(['team', 'bot', 'outsider'])) }),
  })),
});

export const pullStatusOutput = object({
  op: literal('pull_status'), prNumber: pullStatusInput.shape.prNumber,
  status: nullable(refine(object({
    repo: name, headSha: nullable(string()), stale: boolean(),
    state: optional(oneOf(['OPEN', 'MERGED', 'CLOSED', 'GONE'])), draft: optional(boolean()),
    checks: optional(oneOf(['NONE', 'SUCCESS', 'PENDING', 'EXPECTED', 'ERROR', 'FAILURE'])), review: optional(string()),
    conflicting: optional(nullable(boolean())), conflictCertain: optional(boolean()), checksPartial: flag, activityPartial: flag,
    detail: nullable(savedDetail),
  }), ({ repo, detail }) => {
    if (!detail) return null;
    if (detail.items.some(item => item.g >= detail.groups.length)) return 'invalid review group';
    const prefix = 'https://github.com/' + repo + '/actions/runs/';
    for (const { url } of detail.failedChecks) {
      if (url && (!url.startsWith(prefix) || !/^[1-9]\d*(?:\/job\/[1-9]\d*)?$/.test(url.slice(prefix.length)))) return 'invalid Actions link';
    }
    return null;
  })),
});

export const EXTERNAL_PROCEDURES = {
  /**
   * The project's GitHub Issues and Work Source settings, as one read and write: read or change the settings, list and
   * inspect issues, list open pull requests, own one, import one as work (one `requestId` is one start), find the links work holds and remove one.
   * `inspect` answers sanitized text and marks outside contributors' comments, which `import` passes on only when named.
   */
  'external.items': procedure(
    refine(discriminated(
      'op',
      object({ op: literal('settings_get') }),
      object({ op: literal('settings_set'), workSource: optional(workSource), githubPrAlerts: optional(boolean()), githubIssueFilter: optional(issueFilter) }),
      object({ op: literal('list'), search: optional(string()), filter: optional(listFilter), cursor: optional(nullable(string())), limit: optional(number({ integer: true, min: 1, max: 100 })) }),
      object({ op: literal('inspect'), remoteId: name }),
      object({ op: literal('pulls'), cursor: optional(nullable(string())), limit: optional(number({ integer: true, min: 1, max: 100 })) }),
      pullStatusInput,
      object({ op: literal('own'), prNumber: number({ integer: true, min: 1 }) }),
      object({ op: literal('webhook_get'), refresh: optional(boolean()) }),
      object({ op: literal('webhook_register') }),
      object({ op: literal('webhook_remove') }),
      object({ op: literal('import'), ...request, remoteId: name, destination: oneOf(EXTERNAL_DESTINATIONS) }),
      object({ op: literal('links'), sliceId: optional(sliceId), milestoneId: optional(milestoneId), sessionId: optional(sessionId) }),
      object({ op: literal('unlink'), linkId: name }),
    ), inputProblem),
    discriminated(
      'op',
      object({ op: literal('settings'), settings }),
      /** `offline` is set when GitHub could not be read and the rows are the saved copies of issues already started. */
      object({ op: literal('list'), rows: array(row), next: nullable(string()), total: nullable(count), offline: optional(fault) }),
      /** One page of the repository's open pull requests, newest activity first; `alertsOn` is whether this project watches pull requests at all. */
      object({ op: literal('pulls'), rows: array(pullRow), next: nullable(string()), total: count, alertsOn: boolean() }),
      pullStatusOutput,
      /** The pull request is now watched here; there is deliberately no way to stop. */
      object({ op: literal('owned'), prNumber: count, ownership: oneOf(PULL_OWNERSHIPS) }),
      /** This project's repository webhook for instant pull-request alerts. */
      object({ op: literal('webhook'), webhook: webhookStatus }),
      object({ op: literal('inspect'), row, body: string(), comments: array(comment), link: nullable(link) }),
      object({ op: literal('started'), started }),
      object({ op: literal('links'), links: array(link) }),
      object({ op: literal('unlinked'), ok: literal(true) }),
      object({ op: literal('fault'), fault }),
    ),
  ),
  /**
   * Acts on one GitHub pull-request alert: start a Quick task or a pairing workspace on the pull request's branch, or
   * hand it to Lead. `fingerprint` names the version of the alert acted on, so a stale one is refused; one `requestId` is one start.
   */
  'external.react': procedure(
    object({
      ...request, prNumber: number({ integer: true, min: 1 }), alertKind: oneOf(GITHUB_ALERT_KINDS), fingerprint: name,
      action: oneOf(EXTERNAL_REACT_ACTIONS),
    }),
    discriminated('op', object({ op: literal('started'), started }), object({ op: literal('fault'), fault })),
  ),
} as const;
