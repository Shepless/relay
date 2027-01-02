// The repository's open pull requests as the Pull requests list shows them: GitHub's live page joined with who watches
// each one on this computer (`host.github.pulls`) and the plain reason a fix cannot be started on it.
import { completePrDetailResponse, GITHUB_PR_DETAIL_QUERY, GITHUB_REPO_PULLS_QUERY, parsePrDetailResponse, parseRepoPullsResponse, PULL_BLOCKS, pullFixBlock, pullOwnership, type GithubPrDetail, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import type { RunCommand } from '../git/github';
import type { HostInput, HostOutput } from '../tools/preview';
import { fault, type Fault, failure, ghGraphql, githubPages, isFault, parseFailure, readGithubRepo } from './github-api';

type PullsOut = Extract<RpcOutput<'external.items'>, { op: 'pulls' }>;
type PullRead = Extract<RpcInput<'external.items'>, { op: 'pulls' | 'pull_status' }>;
type PullReadResult = Extract<RpcOutput<'external.items'>, { op: PullRead['op'] }>;
type PullRow = PullsOut['rows'][number];
type Owners = Extract<HostOutput<'host.github.pulls'>, { op: 'observed' }>['owners'];
type RepoPull = Extract<ReturnType<typeof parseRepoPullsResponse>, { ok: true }>['value']['pulls'][number];
type Block = NonNullable<PullRow['blocked']>;

export interface GithubPullListDeps {
  readonly run: RunCommand;
  readonly repoDir: string;
  readonly projectId: string;
  readonly mainBranch: () => string;
  /** Whether this project's GitHub pull-request alerts are on. */
  readonly alertsOn: () => boolean;
  readonly pulls: (input: HostInput<'host.github.pulls'>) => Promise<HostOutput<'host.github.pulls'>>;
}

const PAGE = 30;
const CHECKS: Record<string, PullRow['checks']> = { SUCCESS: 'passing', FAILURE: 'failing', ERROR: 'failing', PENDING: 'pending', EXPECTED: 'pending' };
const REVIEWS: Record<string, PullRow['review']> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes_requested', REVIEW_REQUIRED: 'review_required' };

export class GithubPullList {
  constructor(private readonly deps: GithubPullListDeps) {}

  async list(input: PullRead): Promise<PullReadResult | Fault> {
    const { run, repoDir } = this.deps;
    const repo = await readGithubRepo(run, repoDir);
    if (!repo) return fault('unsupported', 'This project has no GitHub remote named origin.');
    if (input.op === 'pull_status') return this.cachedStatus(repo, input.prNumber);
    const [owner = '', name = ''] = repo.split('/');
    const reply = await ghGraphql(run, repoDir, GITHUB_REPO_PULLS_QUERY, [['owner', owner], ['name', name]], { first: input.limit ?? PAGE, ...(input.cursor ? { after: input.cursor } : {}) });
    if (!('raw' in reply)) return reply.failed === '' ? fault('offline', 'GitHub sent an answer that could not be read.') : failure(reply.failed);
    const page = parseRepoPullsResponse(reply.raw);
    if (!page.ok) return parseFailure(page);
    const { pulls, canPush, total, nextCursor } = page.value;
    // Looking also claims the signed-in user's own pull requests for this project, so the answer already counts them.
    const seen = await this.deps.pulls({ op: 'observe', repo, pulls: pulls.map((p) => ({ prNumber: p.number, title: p.title, url: p.url, branch: p.branch, mine: p.mine })) });
    const watching = seen.op === 'observed' && seen.watching;
    const owners = seen.op === 'observed' ? seen.owners : [];
    const rows = pulls.map((p) => this.row(p, { canPush, watching, owners }));
    return { op: 'pulls', rows, next: nextCursor, total, alertsOn: this.deps.alertsOn() };
  }

  private async cachedStatus(repo: string, prNumber: number): Promise<Extract<PullReadResult, { op: 'pull_status' }> | Fault> {
    const answer = await this.deps.pulls({ op: 'pull_status', repo, prNumber });
    return answer.op === 'pull_status' && answer.prNumber === prNumber && (!answer.status || answer.status.repo === repo)
      ? answer : fault('offline', 'The host could not read the saved pull request.');
  }

  /** One click of Own: checked against the same safety rules as a fix, then recorded by the host (repeats are harmless). */
  async own(prNumber: number): Promise<Extract<RpcOutput<'external.items'>, { op: 'owned' }> | Fault> {
    const { run, repoDir } = this.deps;
    const repo = await readGithubRepo(run, repoDir);
    if (!repo) return fault('unsupported', 'This project has no GitHub remote named origin.');
    const found = await readDetail(run, repoDir, repo, prNumber);
    if (isFault(found)) return found;
    const detail = found;
    if (detail.state !== 'OPEN') return fault('not_found', 'That pull request is no longer open.');
    const block = pullFixBlock(detail, this.deps.mainBranch());
    if (block) return fault('unsupported', PULL_BLOCKS[block]);
    const pull = { prNumber, title: detail.title, url: detail.url ?? '', branch: detail.branch ?? '' };
    // Observing first keeps what this project already holds (a fix slice's `relay`, an earlier adoption) and claims the
    // user's own pull request as `authored`, exactly as the list would, instead of recording it as adopted.
    const seen = await this.deps.pulls({ op: 'observe', repo, pulls: [{ ...pull, mine: detail.mine }] });
    if (seen.op !== 'observed') return fault('offline', 'The host could not record the pull request.');
    const here = seen.owners.find((o) => o.prNumber === prNumber && o.projectId === this.deps.projectId);
    if (seen.watching && here) return { op: 'owned', prNumber, ownership: pullOwnership(here) };
    const done = await this.deps.pulls({ op: 'own', repo, pull });
    if (done.op === 'refused') return fault('unsupported', PULL_BLOCKS[done.block]);
    if (done.op !== 'owned') return fault('offline', 'The host could not record the pull request.');
    return { op: 'owned', prNumber, ownership: 'adopted' };
  }

  private row(p: RepoPull, ctx: { canPush: boolean; watching: boolean; owners: Owners }): PullRow {
    const holders = ctx.owners.filter((o) => o.prNumber === p.number);
    const here = holders.find((o) => o.projectId === this.deps.projectId);
    const elsewhere = holders.find((o) => o.projectId !== this.deps.projectId);
    const safety = pullFixBlock({ fork: p.fork, canPush: ctx.canPush, branch: p.branch, baseBranch: p.baseBranch }, this.deps.mainBranch());
    const ownership = here ? pullOwnership(here) : p.mine && !elsewhere ? 'authored' : 'none';
    // A pull request this project holds, or its user's own unclaimed one, shows only the safety refusals that still stop a fix;
    // anything else with `ownership: 'none'` must say why Own is refused, matching what owning it would answer.
    const blocked = safety ?? (ownership !== 'none' ? null : heldBack(ctx.watching, elsewhere));
    return {
      ...githubFacts(p),
      ownership,
      ownedBy: elsewhere?.projectId ?? null, local: here?.linked ?? false,
      blocked, blockedReason: blocked ? PULL_BLOCKS[blocked] : null,
    };
  }
}

/** Why someone else's pull request cannot be taken over, apart from the safety rules. Another project's claim comes first:
 * turning alerts on here would not free it. */
const heldBack = (watching: boolean, elsewhere: unknown): Block | null => (elsewhere ? 'owned_elsewhere' : !watching ? 'alerts_off' : null);

/** What GitHub itself says about a pull request. */
const githubFacts = (p: RepoPull) => ({
  number: p.number, title: p.title, url: p.url, branch: p.branch, baseBranch: p.baseBranch, draft: p.draft,
  author: { login: p.author.login, kind: p.author.kind, mine: p.mine }, updatedAt: Date.parse(p.updatedAt) || 0,
  checks: CHECKS[p.checks ?? ''] ?? 'none', review: REVIEWS[p.reviewDecision ?? ''] ?? 'none', conflict: p.conflicting,
});

const MISSING_PULL = /could not resolve to a pullrequest/i;

/** One pull request's live detail, or why it could not be read (a missing one is `not_found`). */
async function readDetail(run: RunCommand, repoDir: string, repo: string, prNumber: number): Promise<GithubPrDetail | Fault> {
  const [owner = '', name = ''] = repo.split('/');
  const reply = await ghGraphql(run, repoDir, GITHUB_PR_DETAIL_QUERY, [['owner', owner], ['name', name]], { number: prNumber });
  // `gh api graphql` exits non-zero when the answer carries errors, so a missing pull request arrives as its stderr.
  if (!('raw' in reply) && MISSING_PULL.test(reply.failed)) return fault('not_found', 'That pull request was not found.');
  if (!('raw' in reply)) return reply.failed === '' ? fault('offline', 'GitHub sent an answer that could not be read.') : failure(reply.failed);
  const filled = await completePrDetailResponse(reply.raw, githubPages(run, repoDir));
  if (!filled.ok) return parseFailure(filled);
  const parsed = parsePrDetailResponse(reply.raw);
  if (parsed.ok) return parsed.value;
  return parsed.code === 'github_error' ? fault('not_found', 'That pull request was not found.') : parseFailure(parsed);
}
