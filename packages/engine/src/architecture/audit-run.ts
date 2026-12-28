// The passes of one Deep audit: what each is asked and which reply it accepts, and what the saved answers add up to.
// Where a pass runs (slot, checkout, model) is the caller's `launch`.
import type { StepSlotConfig } from '@relay-v3/contract';
import { promptProblem } from './audit-capacity';
import type { AuditHeader, ClaimsReply, SlotAnswer } from './audit-checkpoint';
import type { PassKind } from './audit-plan';
import { buildSynthesis, checkSelection, resolveSynthesis, synthesizeInStages } from './audit-synthesis';
import type { ParsedBlueprintResponse, RepoInventory } from './blueprint';
import { architectPasses, mergeDeepReplies, withPartResults } from './deep-review';
import {
  buildQualityReviewPrompt, finishQualityReview, MAX_APPROACHES, MAX_DEEP_APPROACHES, MAX_DEEP_FINDINGS, parseQualityReviewResponse,
  passBudget, QUALITY_BUDGETS, splitAccepted, trimToVerified, type QualityReviewReply, type Suppressions,
} from './quality-review';
import { acceptReaderReply, buildReaderPrompt } from './reader-prompt';
import { patternFiles, type ArchitecturePattern, type ArchitectureReviewData, type ArchitectureSemanticFinding } from './review';
import type { StoredSnapshot } from './store';

/** One prompt to a model. A pass without `tools` can open nothing: all it may judge is in the prompt. */
export interface PassLaunch {
  readonly index: number;
  readonly kind: Exclude<PassKind, 'map'>;
  readonly prompt: string;
  readonly tools: boolean;
  /** Whether a reply can be used; the model is asked once to resend one that cannot. */
  readonly validate: (text: string) => Promise<boolean>;
}

export interface AuditContext {
  readonly header: AuditHeader;
  /** Folder names by place in the plan. */
  readonly labels: readonly string[];
  /** The clean checkout of the audited commit. */
  readonly checkoutDir: string;
  readonly stored: StoredSnapshot;
  readonly inventory: RepoInventory;
  /** The results from before the audit began. */
  readonly priorReview: ArchitectureReviewData | null;
  readonly suppressions: Suppressions;
  readonly answer: (index: number) => SlotAnswer | undefined;
  /** Each answered prompt of a staged synthesis, saved by its exact text, so a retry asks only what is missing. */
  readonly batches: {
    readonly answer: (index: number, prompt: string) => unknown;
    readonly save: (index: number, prompt: string, selection: SlotAnswer['reply']) => void;
  };
}

const CLAIM_KINDS: ReadonlySet<PassKind> = new Set(['reader', 'seams', 'structure']);

/** The verified replies saved so far, in plan order. */
const claimReplies = ({ header, answer }: Pick<AuditContext, 'header' | 'answer'>): ClaimsReply[] =>
  header.passes.flatMap(({ kind }, index) => {
    const saved = CLAIM_KINDS.has(kind) ? answer(index) : undefined;
    return saved ? [saved.reply as ClaimsReply] : [];
  });

async function accepted<T>(
  launch: (request: PassLaunch) => Promise<{ readonly text: string }>, request: Omit<PassLaunch, 'validate'>,
  accept: (text: string) => Promise<{ readonly value: T } | { readonly reason: string }>,
): Promise<T> {
  const { text } = await launch({ ...request, validate: async (reply) => 'value' in await accept(reply) });
  const result = await accept(text);
  if ('value' in result) return result.value;
  throw new Error(result.reason);
}

async function askReader(context: AuditContext, index: number, launch: (request: PassLaunch) => Promise<{ readonly text: string }>): Promise<ClaimsReply> {
  const { header, checkoutDir, stored, inventory, priorReview, suppressions } = context;
  const pass = header.passes[index]!;
  if (pass.kind !== 'reader') throw new Error('Not a Reader pass.');
  const bytes = new Map((stored.sourceMetrics?.files ?? []).map((file) => [file.path, file.bytes]));
  const files = pass.files.map(({ path, digest }) => ({ path, digest, bytes: bytes.get(path) ?? 0 }));
  const request = await buildReaderPrompt({
    checkoutDir, label: context.labels[index]!, files, candidates: header.candidates, priorReview, suppressions,
  });
  if (!request.ok) throw new Error(request.reason);
  const problem = promptProblem({ ok: true, ...header.profile }, request.prompt, files);
  if (problem) throw new Error(problem);
  return accepted(launch, { index, kind: 'reader', prompt: request.prompt, tools: false }, async (text) => {
    const result = await acceptReaderReply(text, request, { checkoutDir, inventory });
    if (!result.ok) return { reason: result.reason };
    const retired = new Set(result.retired);
    // A `resolved` the checkout did not bear out is saved as unjudged.
    const priorVerdicts = request.asked.map(({ key }) => ({ id: key, status: retired.has(key) ? 'resolved' as const : 'uncertain' as const }));
    return { value: { ...result.reply, receipts: request.receipts, priorVerdicts } };
  });
}

function askCheck(
  context: AuditContext, index: number, kind: 'seams' | 'structure', launch: (request: PassLaunch) => Promise<{ readonly text: string }>,
): Promise<QualityReviewReply> {
  const { header, checkoutDir, stored, inventory, priorReview, suppressions } = context;
  const planned = architectPasses(stored, header.candidates, priorReview, header.changedPaths, suppressions)[kind];
  const pass = kind === 'seams' ? withPartResults(planned, claimReplies(context)) : planned;
  const mode = pass.focus?.mode;
  const prompt = buildQualityReviewPrompt({
    inventory, changedPaths: pass.changedPaths, scoped: false, candidates: pass.candidates, priorReview: pass.priorReview,
    ...(pass.focus ? { focus: pass.focus } : {}), suppressions,
  });
  return accepted(launch, { index, kind, prompt, tools: true }, async (text) => {
    const reply = parseQualityReviewResponse(text, inventory, MAX_APPROACHES, mode);
    if (!reply) return { reason: 'Quality review returned invalid JSON.' };
    // Cut to its share before the synthesis pass compares it with the others.
    return { value: await trimToVerified(checkoutDir, reply, passBudget(false, kind === 'seams', mode)) };
  });
}

async function askSynthesis(context: AuditContext, index: number, launch: (request: PassLaunch) => Promise<{ readonly text: string }>) {
  const request = buildSynthesis(claimReplies(context));
  const staged = request.prompt === null;
  const selection = await synthesizeInStages(request, async (part) => {
    const prompt = part.prompt!;
    const saved = staged ? checkSelection(context.batches.answer(index, prompt), part) : null;
    if (saved?.ok) return saved.selection;
    const value = await accepted(launch, { index, kind: 'synthesis', prompt, tools: false }, async (text) => {
      const result = resolveSynthesis(text, part);
      return result.ok ? { value: result.selection } : { reason: result.reason };
    });
    if (staged) context.batches.save(index, prompt, value);
    return value;
  });
  // Folds across stages are checked against everything proposed, exactly as a saved selection is when restored.
  const whole = checkSelection(selection, request);
  if (!whole.ok) throw new Error(whole.reason);
  return selection;
}

/** Asks the Reader, check or synthesis pass at `index`; the map is drawn by the caller. */
export function askAuditPass(
  context: AuditContext, index: number, launch: (request: PassLaunch) => Promise<{ readonly text: string }>,
): Promise<SlotAnswer['reply']> {
  const { kind } = context.header.passes[index]!;
  if (kind === 'reader') return askReader(context, index, launch);
  if (kind === 'synthesis') return askSynthesis(context, index, launch);
  if (kind === 'map') throw new Error('The map pass is drawn by its caller.');
  return askCheck(context, index, kind, launch);
}

/** The synthesis shortlist when it was saved, else everything the other passes verified. */
function shortlist(context: AuditContext): { readonly reply: QualityReviewReply; readonly omittedFindings: number } {
  const replies = claimReplies(context);
  const at = context.header.passes.findIndex(({ kind }) => kind === 'synthesis');
  const saved = context.answer(at);
  if (!saved) return { reply: mergeDeepReplies(replies), omittedFindings: 0 };
  const request = buildSynthesis(replies);
  const result = checkSelection(saved.reply, request);
  if (!result.ok) throw new Error(result.reason);
  return { reply: result.reply, omittedFindings: result.omittedFindings };
}

const troubleFirst = (findings: readonly ArchitectureSemanticFinding[]): ArchitectureSemanticFinding[] =>
  [...findings].sort((a, b) => Number(b.severity === 'trouble') - Number(a.severity === 'trouble'));

type AuditRoute = Pick<StepSlotConfig, 'runner' | 'model'>;

export interface AuditOutcome {
  readonly quality: { readonly semanticFindings: ArchitectureSemanticFinding[]; readonly patterns: ArchitecturePattern[] };
  readonly map: ParsedBlueprintResponse | null;
  /** The file list of each Reader that answered. */
  readonly manifests: readonly (readonly string[])[];
  readonly chunks: number;
  readonly omittedFindings: number;
  /** What actually answered for each side; null when that side never did. */
  readonly architect: AuditRoute | null;
  readonly reader: AuditRoute | null;
}

function routeOf({ header, answer }: AuditContext, reader: boolean): AuditRoute | null {
  for (const [index, pass] of header.passes.entries()) {
    const route = (pass.kind === 'reader') === reader ? answer(index)?.route : undefined;
    if (route) return { runner: route.runner, model: route.model };
  }
  return null;
}

/**
 * The saved answers as one review. New results come first; an earlier one is dropped only when a Reader showed it
 * resolved, never because a shorter list left it out. What the owner accepted is carried by the caller.
 */
export async function auditOutcome(context: AuditContext, choices: Suppressions): Promise<AuditOutcome> {
  const { header, checkoutDir, stored, priorReview, answer } = context;
  const { reply, omittedFindings } = shortlist(context);
  const found = await finishQualityReview(checkoutDir, reply, priorReview?.semanticFindings, QUALITY_BUDGETS.deep, choices);
  const retired = new Set(claimReplies(context).flatMap((claims) => claims.priorVerdicts ?? []).filter(({ status }) => status === 'resolved').map(({ id }) => id));
  const scanned = new Set(stored.files.map((file) => file.path));
  const keys = new Set(found.semanticFindings.map((finding) => finding.key));
  const ids = new Set(found.patterns.map((pattern) => pattern.id));
  const carried = splitAccepted(priorReview?.semanticFindings ?? [], choices).active
    .filter((finding) => scanned.has(finding.path) && !retired.has(finding.key) && !keys.has(finding.key));
  const patterns = (priorReview?.patterns ?? [])
    .filter((pattern) => !ids.has(pattern.id) && patternFiles(pattern).some((path) => scanned.has(path)));
  const readers = header.passes.flatMap((pass, index) => (pass.kind === 'reader' ? [{ pass, index }] : []));
  const mapAt = header.passes.findIndex(({ kind }) => kind === 'map');
  return {
    quality: {
      semanticFindings: troubleFirst([...found.semanticFindings, ...carried]).slice(0, MAX_DEEP_FINDINGS),
      patterns: [...found.patterns, ...patterns].slice(0, MAX_DEEP_APPROACHES),
    },
    map: (answer(mapAt)?.reply as ParsedBlueprintResponse | undefined) ?? null,
    manifests: readers.filter(({ index }) => answer(index)).map(({ pass }) => pass.files.map((file) => file.path)),
    chunks: readers.length, omittedFindings, architect: routeOf(context, false), reader: routeOf(context, true),
  };
}
