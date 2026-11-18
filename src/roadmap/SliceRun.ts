import { receiptInputFrom, writeRunReceipt, type ReceiptAcceptanceInput, type ReceiptLedgerItem } from './Receipts';
import { readSliceSpec } from './Roadmap';
import { acceptanceItems, type AcceptanceResult } from './Verification';

/**
 * The end of a turn in a chat bound to a slice spec: the acceptance check (when it is due) and
 * then the turn's one run receipt. No `vscode` here: the verifier is a function the caller
 * gives (the acceptance verifier engine in the extension, a stub in tests), and what the chat
 * shows goes through `say`, Markdown only, because it follows the agent's reply. Never throws.
 */

/** What a verifier answers: `runAcceptanceVerification`'s result has this shape. */
export interface SliceVerification {
  ok: boolean;
  stopped: boolean;
  /** The spec body hash the results were judged against. */
  specHash?: string;
  results: readonly AcceptanceResult[];
  met: number;
  total: number;
  check: 'passed' | 'failed' | 'refused' | 'none';
  verifier?: string;
  error?: string;
}

export interface SliceVerifyRequest {
  /** The spec, relative to `wsRoot`. */
  spec: string;
  wsRoot: string;
  /** The files the turn changed, relative to `wsRoot`. */
  changedFiles: string[];
}

export interface SliceRunInput {
  wsRoot: string;
  /** The chat's spec, relative to `wsRoot`. */
  spec: string;
  runId: string;
  /** The run ledger's items, read after verification (its project check lands there). */
  items: () => readonly ReceiptLedgerItem[];
  /** The journal's recent events, read after verification. */
  events?: () => ReadonlyArray<{ type: string; runId?: unknown }>;
  /** Files the turn, its hand-offs and its loops changed, relative to `wsRoot`. */
  changedFiles: string[];
  baseSha?: string;
  /** The commit at the turn's end. */
  headSha: () => Promise<string | undefined> | string | undefined;
  stalePacks: string[];
  cancelled: () => boolean;
  /** The chat's thoroughness: `fast` is the project check only, so no verifier turn. */
  thoroughness: string;
  /** The `relay.roadmap.autoVerify` setting. */
  autoVerify: boolean;
  verify: (req: SliceVerifyRequest) => Promise<SliceVerification>;
  /** A line for the chat, Markdown only. */
  say?: (markdown: string) => void;
}

export interface SliceRunResult {
  /** The receipt written, when one was. */
  receipt?: string;
  /** Whether the verifier was asked. */
  verified: boolean;
  /** The verifier's answer, when it was asked. */
  verification?: SliceVerification;
  error?: string;
}

/** Whether this turn's end verifies the slice's acceptance items: files changed, not stopped, not `fast`, the setting on. */
export function shouldVerify(input: Pick<SliceRunInput, 'changedFiles' | 'cancelled' | 'thoroughness' | 'autoVerify'>): boolean {
  return input.changedFiles.length > 0 && !input.cancelled() && input.thoroughness !== 'fast' && input.autoVerify === true;
}

/**
 * Whether the verifier may run the project check without asking: only in Relay's own
 * Auto-approve, decided from the session as connected when verification starts. The pick
 * counts only when Relay's Permissions picker applies (the runner has no modes of its own and
 * the agent is not read-only): a pick made before the runner connected says `auto` by default
 * but never applied to a runner with modes. A background task is in Auto-approve on purpose.
 */
export function checkRunsUnasked(input: { pick: string | undefined; runnerHasModes: boolean; readOnly: boolean; background: boolean }): boolean {
  if (input.background) { return true; }
  return input.pick === 'auto' && !input.runnerHasModes && !input.readOnly;
}

/**
 * `relay.roadmap.autoVerify` with the stricter value winning: on only when no level says
 * `false`, so a workspace (which a builder agent can edit) may turn it off but never on
 * against the user's own `false`.
 */
export function autoVerifyOn(inspected: { defaultValue?: boolean; globalValue?: boolean; workspaceValue?: boolean; workspaceFolderValue?: boolean } | undefined): boolean {
  const levels = [inspected?.defaultValue, inspected?.globalValue, inspected?.workspaceValue, inspected?.workspaceFolderValue];
  return !levels.some(v => v === false);
}

const CHECK_TEXT: Record<SliceVerification['check'], string> = {
  passed: 'check passed', failed: 'check failed', refused: 'check not allowed to run', none: 'no project check',
};

/** The chat's one line on a verification (numbers and the check outcome only). */
export function acceptanceLine(v: SliceVerification): string {
  if (v.stopped) { return 'Acceptance not verified: stopped.'; }
  // (the engine's reason, on one short line: it would have shown it in the stream it was not given)
  if (!v.ok) { return `Acceptance not verified: ${(v.error ?? 'the verifier failed').replace(/\s+/g, ' ').trim().slice(0, 200)}`.replace(/[.\s]*$/, '.'); }
  return `Acceptance: ${v.met} of ${v.total} met, ${CHECK_TEXT[v.check] ?? 'no project check'}.`;
}

/**
 * The results a receipt keeps. A verification that was due but did not finish (stopped, or
 * the verifier failed) records every item `unknown` against the spec's current body, so the
 * receipt cannot read as verified on the critics' word alone; when the spec cannot be read
 * there is nothing to judge against and no results are kept.
 */
function acceptanceOf(v: SliceVerification | undefined, wsRoot: string, spec: string): ReceiptAcceptanceInput | undefined {
  if (!v) { return undefined; }
  if (v.ok && !v.stopped && v.specHash) { return { spec: v.specHash, results: v.results, ...(v.verifier ? { verifier: v.verifier } : {}) }; }
  const parsed = readSliceSpec(wsRoot, spec);
  if (typeof parsed === 'string') { return undefined; }
  return { spec: parsed.bodyHash, results: acceptanceItems(parsed).map(i => ({ ...i, status: 'unknown' as const, reason: 'no-claim' as const, evidence: [] })) };
}

/**
 * Verify (when `shouldVerify`), then write the turn's receipt: exactly one file, and none when
 * the turn changed nothing and left no ledger items (as in v0.5). The receipt carries the
 * acceptance results by item number and hash only, never an item's text.
 */
export async function finishSliceRun(input: SliceRunInput): Promise<SliceRunResult> {
  const say = (text: string) => { try { input.say?.(text); } catch { /* a closed stream */ } };
  let verification: SliceVerification | undefined;
  let verified = false;
  try {
    if (!input.changedFiles.length && !input.items().length) { return { verified }; }
    if (shouldVerify(input)) {
      verified = true;
      say('\n\n_Verifying the slice\'s acceptance items…_\n\n');
      verification = await input.verify({ spec: input.spec, wsRoot: input.wsRoot, changedFiles: [...input.changedFiles] })
        .catch((e): SliceVerification => ({ ok: false, stopped: false, results: [], met: 0, total: 0, check: 'none', error: e instanceof Error ? e.message : String(e) }));
      say(`\n\n_${acceptanceLine(verification)}_\n\n`);
    }
    const acceptance = acceptanceOf(verification, input.wsRoot, input.spec);
    const receipt = writeRunReceipt(input.wsRoot, receiptInputFrom({
      spec: input.spec, runId: input.runId, items: input.items(), events: input.events?.(), changedFiles: input.changedFiles,
      baseSha: input.baseSha, headSha: await input.headSha(), stalePacks: input.stalePacks,
      ...(acceptance ? { acceptance } : {}),
    }));
    return { receipt, verified, ...(verification ? { verification } : {}) };
  } catch (e) {
    return { verified, ...(verification ? { verification } : {}), error: e instanceof Error ? e.message : String(e) };
  }
}
