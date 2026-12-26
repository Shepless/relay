// The one calculation of Architecture health: scan facts and AI findings fused under the owner's "Keep as-is" choices,
// worked out from a stored snapshot alone and before any view size limit.
import type { RpcOutput } from '@relay-v3/contract';
import { foldAiFindings, fuseFindings, isOpen } from './blueprint';
import { compactPartsView } from './review';
import type { StoredSnapshot, SuppressionEntry } from './store';

/** Open findings of High severity (`trouble`): neither kept as-is nor possibly fixed. */
export function openHighCount(findings: RpcOutput<'architecture.get'>['findings']): number {
  return findings.filter((finding) => finding.severity === 'trouble' && isOpen(finding)).length;
}

export function summarizeArchitectureHealth(stored: StoredSnapshot, suppressions: ReadonlyMap<string, SuppressionEntry>) {
  const review = stored.review ?? null;
  const findings = fuseFindings(stored.findings, review?.semanticFindings ?? [], stored.files, suppressions, review?.findings ?? {});
  const health = foldAiFindings(stored, compactPartsView(stored.parts, stored.files, review, stored.folders), findings);
  return { health, findings, openHighCount: openHighCount(findings) };
}
