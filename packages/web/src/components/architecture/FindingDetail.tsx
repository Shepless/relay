import { architectureAuditWriteInput, type ArchitectureAuditWriteInput, type AuditHead, type AuditIssueDetail } from '@relay-v3/contract';
import { useState } from 'react';
import { Input } from '../../ui/input';
import { Textarea } from '../../ui/textarea';
import { Button } from '../relay/Button';
import { PathLink, type OpenFile } from './PathLink';

interface Props {
  issue: AuditIssueDetail;
  head: Pick<AuditHead, 'asOf' | 'snapshot' | 'stale' | 'commitSha'>;
  /** Omit until the checkout comparison covers all displayed Git citations. */
  changedPaths?: ReadonlySet<string>;
  onOpenFile: OpenFile;
  onEvidence: (cursor: string) => void;
  onAskLead: (issue: AuditIssueDetail) => void;
  onProtect: (issue: AuditIssueDetail) => void;
  onWrite: (action: ArchitectureAuditWriteInput) => void;
  pending?: boolean;
}

function ReturnTime({ date, future }: { date: string; future: boolean }) {
  if (!date) return null;
  return <p role="status">{future ? `Returns on ${date} at 00:00 UTC` : 'Choose a future date.'}</p>;
}

function Decision({ issue, head, pending, onWrite, op }: Pick<Props, 'issue' | 'head' | 'pending' | 'onWrite'> & {
  op: 'ignore' | 'resolve';
}) {
  const [reason, setReason] = useState('');
  const [value, setValue] = useState('');
  const ignore = op === 'ignore';
  const action = architectureAuditWriteInput.safeParse({
    op, id: issue.id, expected: { snapshot: head.snapshot, rev: issue.rev, status: 'open' },
    reason: reason.trim(), ...(ignore ? { expiresOn: value } : { fixRef: value.trim() }),
  });
  const future = Date.parse(value + 'T00:00:00Z') > head.asOf;
  const valid = action.ok && (!ignore || future);
  return <form className="space-y-3 rounded-md border border-edge bg-card p-3" onSubmit={event => {
    event.preventDefault();
    if (valid && !pending) onWrite(action.value);
  }}>
    <label className="block">Reason
      <Textarea required maxLength={240} value={reason} onChange={event => setReason(event.target.value)} />
    </label>
    <label className="block">{ignore ? 'Return date' : 'Full commit ID of the fix'}
      <Input required type={ignore ? 'date' : 'text'} value={value} onChange={event => setValue(event.target.value)} />
    </label>
    {ignore && <ReturnTime date={value} future={future} />}
    <Button type="submit" disabled={!valid || pending}>{ignore ? 'Confirm ignore' : 'Confirm fix'}</Button>
  </form>;
}

export function FindingDetail(props: Props) {
  const { issue, head, onAskLead, onProtect, onOpenFile, changedPaths, onWrite, onEvidence, pending } = props;
  const { details, status, where } = issue;
  return <article key={issue.id + status} className="min-w-0 space-y-4 p-4 text-sm leading-5 wrap-anywhere max-md:[&_button]:min-h-11 max-md:[&_input]:min-h-11">
    <header>
      <h2 className="text-lg font-semibold">{issue.title}</h2>
      <p className="text-muted-foreground">{issue.kind}{issue.needsRecheck && ' · Needs recheck'}</p>
      {status === 'ignored' && issue.expiresAt !== null && <p>Ignored until {new Date(issue.expiresAt).toISOString().slice(0, 10)} at 00:00 UTC</p>}
      {status === 'resolved' && <p>Marked as fixed</p>}
    </header>
    <section><h3 className="font-semibold">The problem</h3><p>{issue.problem}</p></section>
    <section className="space-y-2">
      <h3 className="font-semibold">Where it happens</h3>
      {where.items.map(c => {
        const git = c.source === 'git';
        const changed = changedPaths?.has(c.path);
        const revision = c.commitSha ?? c.docHash;
        const uncertain = git && (changed === undefined || head.stale !== false || head.commitSha !== c.commitSha);
        return <div key={c.id} className="rounded-md border border-edge bg-card p-3">
          <PathLink path={c.path} line={c.startLine} onOpen={git ? path => onOpenFile(path, changed || uncertain ? undefined : c.startLine) : undefined} />
          <span className="text-xs text-muted-foreground" title={revision ?? undefined}> · {revision?.slice(0, 7)}</span>
          {changed || uncertain ? <p className="text-warning">{changed ? 'This file has changed.' : 'The current file may differ.'} The lines below are from the check.</p> : null}
          <pre className="mt-2 overflow-auto text-xs"><code>{c.snippet}</code></pre>
        </div>;
      })}
      {where.nextCursor && <Button onClick={() => onEvidence(where.nextCursor!)}>More evidence</Button>}
    </section>
    <section>
      <h3 className="font-semibold">How to fix it</h3>
      <p>{issue.howToFix}</p>
      <p className="mt-2 text-muted-foreground">Check · {issue.verify}</p>
    </section>
    <details>
      <summary className="min-h-11 cursor-pointer py-3">More details</summary>
      <p>What to keep · {details.preserve}</p>
      <p>What might explain it · {details.counterEvidence}</p>
      <p>Checked commit · <code>{details.commitSha}</code></p>
      {details.reason && <p>Reason · {details.reason}</p>}
      {details.fixRef && <p>Fix · <code>{details.fixRef}</code></p>}
      {status === 'open' ? <details>
        <summary className="min-h-11 cursor-pointer py-3">Mark as fixed</summary>
        <Decision {...props} op="resolve" />
      </details> : <Button disabled={pending} onClick={() => onWrite({
        op: 'reopen', id: issue.id, expected: { snapshot: head.snapshot, rev: issue.rev, status },
      })}>Reopen</Button>}
    </details>
    {status === 'open' && <>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" onClick={() => onAskLead(issue)}>Ask Lead to fix</Button>
        <Button onClick={() => onProtect(issue)}>Protect this area</Button>
      </div>
      <details>
        <summary className="min-h-11 cursor-pointer py-3">Ignore for now</summary>
        <Decision {...props} op="ignore" />
      </details>
    </>}
  </article>;
}
