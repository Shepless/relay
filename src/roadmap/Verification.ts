import { createHash } from 'node:crypto';

import type { SliceSpec } from './Roadmap';

/**
 * Acceptance evidence: how a verifier's claims about a slice spec's `## Acceptance` items are
 * checked. Pure: no `vscode`, no file access, no network (whether a path exists is the
 * caller's `pathExists`). The engine has the last word: an item is `met` only when the project
 * check passed, the claim says met, and it names evidence paths that are plain relative paths
 * the caller found. Results carry item numbers and text fingerprints, never an item's text,
 * because they go into run receipts.
 */

export type AcceptanceStatus = 'met' | 'not-met' | 'unknown';
export type AcceptanceReason = 'no-claim' | 'claimed-not-met' | 'no-evidence' | 'evidence-missing' | 'evidence-outside' | 'check-not-passed';
export type ClaimVerdict = 'met' | 'not-met' | 'unknown';

export const ACCEPTANCE_STATUSES: readonly AcceptanceStatus[] = ['met', 'not-met', 'unknown'];
export const ACCEPTANCE_REASONS: readonly AcceptanceReason[] = ['no-claim', 'claimed-not-met', 'no-evidence', 'evidence-missing', 'evidence-outside', 'check-not-passed'];

/** Evidence paths kept per item, and the longest path accepted. */
export const MAX_EVIDENCE_PATHS = 5;
export const MAX_EVIDENCE_PATH_LENGTH = 200;

/** An acceptance item by position (from 1) and the fingerprint of its text. */
export interface AcceptanceItemRef { n: number; hash: string }

/** What a verifier said about one item. */
export interface AcceptanceClaim { n: number; claim: ClaimVerdict; evidence: string[] }

/** The engine's ruling on one item. `reason` is set unless the item is met; `evidence` holds only well-formed paths. */
export interface AcceptanceResult { n: number; hash: string; status: AcceptanceStatus; reason?: AcceptanceReason; evidence: string[] }

/** The same format as `fingerprint()` in `src/utils/Logger.ts` (kept here: Logger imports `vscode`). */
function textHash(text: string): string {
  return `${text.length}c#${createHash('sha1').update(text).digest('hex').slice(0, 8)}`;
}

/** The spec's acceptance items, numbered from 1, each with the fingerprint of its text. */
export function acceptanceItems(spec: Pick<SliceSpec, 'acceptance'>): AcceptanceItemRef[] {
  return spec.acceptance.map((a, i) => ({ n: i + 1, hash: textHash(a.text) }));
}

const CLAIM_LINE = /^\s*(?:[-*]\s+)?ACCEPTANCE\s+(\d{1,4})\s*:\s*(MET|NOT[\s_-]*MET|UNKNOWN)\s*(?:\(\s*EVIDENCE\s*:\s*([^)]*)\))?\s*\.?\s*$/i;

/**
 * Claims from a verifier's reply: lines `ACCEPTANCE <n>: MET | NOT MET | UNKNOWN (evidence: a, b)`
 * in any letter case (a leading list bullet is allowed). Every other line is ignored. Evidence
 * paths lose surrounding backticks or quotes and a leading `./`; they are judged later.
 */
export function parseAcceptanceClaims(text: string): AcceptanceClaim[] {
  const out: AcceptanceClaim[] = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = CLAIM_LINE.exec(line);
    if (!m) { continue; }
    const n = Number.parseInt(m[1], 10);
    if (!(n >= 1)) { continue; }
    const word = m[2].toLowerCase();
    const claim: ClaimVerdict = word === 'met' ? 'met' : word === 'unknown' ? 'unknown' : 'not-met';
    const evidence = (m[3] ?? '').split(',')
      .map(p => p.trim().replace(/^([`'"])(.*)\1$/, '$2').trim().replace(/^\.\//, ''))
      .filter(Boolean);
    out.push({ n, claim, evidence });
  }
  return out;
}

/**
 * Whether an evidence path is a plain path inside the project: relative, `/` separated, no
 * `..` or empty segment, not absolute, no `~` or drive letter, at most 200 characters, and no
 * character that could break a receipt's table or front matter (control characters, `|`, `` ` ``, `\`).
 */
export function evidencePathProblem(p: string): string | undefined {
  if (typeof p !== 'string' || !p) { return 'empty'; }
  if (p.length > MAX_EVIDENCE_PATH_LENGTH) { return 'too long'; }
  if (/[\u0000-\u001f\u007f|`\\]/.test(p)) { return 'bad character'; }
  if (p.startsWith('/') || p.startsWith('~') || /^[a-zA-Z]:/.test(p)) { return 'not relative'; }
  if (p.split('/').some(s => s === '' || s === '..')) { return 'empty or .. segment'; }
  return undefined;
}

/**
 * Each item's ruling. Of several claims for one item the last counts; claims for numbers the
 * spec lacks are dropped. With a failed or missing project check no item is met, whatever is
 * claimed. `pathExists` is asked only about well-formed paths, at most five per item.
 */
export function checkAcceptance(input: {
  items: readonly AcceptanceItemRef[];
  claims: readonly AcceptanceClaim[];
  checkPassed: boolean | undefined;
  pathExists: (relPath: string) => boolean;
}): AcceptanceResult[] {
  const last = new Map<number, AcceptanceClaim>();
  for (const c of input.claims) { last.set(c.n, c); }
  return input.items.map((item): AcceptanceResult => {
    const base = { n: item.n, hash: item.hash };
    const claim = last.get(item.n);
    if (!claim || claim.claim === 'unknown') { return { ...base, status: 'unknown', reason: 'no-claim', evidence: [] }; }
    const kept = claim.evidence.slice(0, MAX_EVIDENCE_PATHS);
    const wellFormed = kept.filter(p => !evidencePathProblem(p));
    if (claim.claim === 'not-met') { return { ...base, status: 'not-met', reason: 'claimed-not-met', evidence: wellFormed }; }
    if (!kept.length) { return { ...base, status: 'unknown', reason: 'no-evidence', evidence: [] }; }
    if (wellFormed.length !== kept.length) { return { ...base, status: 'unknown', reason: 'evidence-outside', evidence: wellFormed }; }
    if (!wellFormed.every(p => { try { return input.pathExists(p) === true; } catch { return false; } })) {
      return { ...base, status: 'unknown', reason: 'evidence-missing', evidence: wellFormed };
    }
    if (input.checkPassed !== true) { return { ...base, status: 'unknown', reason: 'check-not-passed', evidence: wellFormed }; }
    return { ...base, status: 'met', evidence: wellFormed };
  });
}
