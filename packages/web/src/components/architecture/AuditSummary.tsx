// Recovery surface helpers for Lead Chat Architecture review cards.
import { renderSurface, type ArchitectureAuditWriteInput, type AuditHead, type AuditProgress } from '@relay-v3/contract';
import { OwnerSurface } from '../relay/OwnerSurface';
import { auditActions } from './use-audit';

interface RecoveryProps {
  readonly projectId?: string;
  readonly head: AuditHead;
  readonly onWrite: (action: ArchitectureAuditWriteInput) => void;
  readonly pending?: boolean;
}

export function recoveryMessage(p: Pick<AuditProgress, 'checkedAreas' | 'totalAreas'> &
  Partial<Pick<AuditProgress, 'reason' | 'model' | 'route' | 'message'>> & { state: string }, branch?: string) {
  const model = p.model ?? p.route?.model;
  const surface = renderSurface({
    code: p.reason ? `audit.${p.reason}` : p.state === 'failed' ? 'audit.failed' : 'audit.paused',
    params: { ...(branch && { branch }), checked: p.checkedAreas, ...(p.totalAreas !== null && { total: p.totalAreas }), ...(model && { model }) },
    ...(p.message && { detail: p.message }),
  });
  const progress = `Checked ${p.checkedAreas}${p.totalAreas !== null ? ' of ' + p.totalAreas : ''} areas`;
  return { surface, progress };
}

export function AuditRecovery({ head, projectId, pending, onWrite }: RecoveryProps) {
  const p = head.progress;
  if (!p) return null;
  const { onResume: resume, onRunAgain: rerun } = auditActions(head, pending, onWrite);
  const { surface, progress } = recoveryMessage(p, head.branch);
  return <>
    {surface.title !== progress && <p>{progress}</p>}
    <OwnerSurface variant="banner" {...(projectId && { projectId })} surface={surface}
      onResume={resume} onRetry={p.canResume ? resume : rerun} onRunAgain={rerun}
    />
    {p.canResume && p.mayHaveSpent && <p>Retrying interrupted work may use more model credits.</p>}
  </>;
}
