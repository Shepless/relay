import type { Detail, GithubIssueDetail, Key, Row, RpcInput, RpcOutput, WorkPage, WorkResult, WorkSourceAdapter } from '@relay-v3/contract';
import { fault, isFault, type Fault } from '../external/github-api';
import { ProtectedDetail } from './handlers';

type List = Extract<RpcOutput<'external.items'>, { op: 'list' }>;
type Inspect = Extract<RpcOutput<'external.items'>, { op: 'inspect' }>;
type Import = Extract<RpcInput<'external.items'>, { op: 'import' }>;
type Page = { cursor: string | null; limit: number };

interface Issues {
  progress(repo: string, ids: readonly string[]): (id: string) => Row['progress'];
  repo(): Promise<string | Fault>;
  list(repo: string, page: Page): Promise<List | Fault>;
  inspect(repo: string, id: string): Promise<{ detail: Inspect; live: GithubIssueDetail | Fault } | Fault>;
  import(repo: string, input: Import, live: GithubIssueDetail | Fault): Promise<RpcOutput<'external.react'>>;
}

function rowOf(namespace: string, issue: Inspect['row'], progress: Row['progress']): Row {
  return {
    key: { source: 'github', namespace, remoteId: issue.remoteId },
    title: issue.title, open: issue.state === 'open',
    progress,
    updatedAt: issue.updatedAt ? new Date(issue.updatedAt).toISOString() : null,
  };
}

export class GithubWorkSource implements WorkSourceAdapter {
  readonly capabilities = { edit: false };

  constructor(private readonly issues: Issues) {}

  async list(page: Page): Promise<WorkResult<WorkPage>> {
    const repo = await this.issues.repo();
    if (isFault(repo)) return { ok: false, fault: repo.fault };
    const result = await this.issues.list(repo, page);
    if (isFault(result)) return { ok: false, fault: result.fault };
    if (result.offline) return { ok: false, fault: result.offline };
    const progress = this.issues.progress(repo, result.rows.map((issue) => issue.remoteId));
    const rows = result.rows.map((issue) => rowOf(repo, issue, progress(issue.remoteId)));
    return { ok: true, value: { rows, next: result.next } };
  }

  async read(key: Key): Promise<WorkResult<Detail>> {
    const repo = await this.issues.repo();
    if (isFault(repo)) return { ok: false, fault: repo.fault };
    if (key.source !== 'github' || key.namespace !== repo) {
      return { ok: false, fault: { code: 'not_found', message: 'That issue is not in this repository.' } };
    }
    const result = await this.issues.inspect(repo, key.remoteId);
    if (isFault(result)) return { ok: false, fault: result.fault };
    const progress = this.issues.progress(repo, [key.remoteId]);
    const row = rowOf(repo, result.detail.row, progress(key.remoteId));
    return { ok: true, value: new ProtectedDetail(row, result.detail.body, String(result.detail.row.updatedAt), async (input) => {
      // Work cannot grant consent for outside comments or substitute caller-written instructions for a snapshot.
      if (input.previewDigest !== undefined) return fault('conflict', 'Review the GitHub issue before importing it.');
      const destination = { quick: 'quick', pair: 'worktree', plan: 'milestone' } as const;
      return this.issues.import(repo, {
        op: 'import', requestId: input.requestId, remoteId: row.key.remoteId,
        destination: destination[input.op], includeOutsiderCommentIds: [],
      }, result.live);
    }) };
  }
}
