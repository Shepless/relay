// Prompt builders and concern chunking for the Architecture AI review pass (reads exclusively via PinnedSourceReader).
import {
  ACTIVE_FINDING_CATEGORIES,
  BANNED_ARCHITECTURE_JARGON,
  type ArchifyFinding,
} from '@relay-v3/contract';
import {
  expandOwnerPathsToFiles,
  packFullFileChunks,
  pickPrimaryModuleEntry,
  readEnclosingFunctionBody,
  readModuleEntryPreview,
} from './archify-ai-context';
import { formatCallChainSummary, traceCallChains, type CallChainTrace, type CallGraphIndex } from './archify-callgraph';
import type { RawArchifyScan } from './archify-findings';
import type { ExplainModelCall } from './archify-model';
import { parseJsonObject } from './archify-normalize';
import type { PinnedSourceReader } from './archify-source';

/** A parsed model reply. Nothing in it is trusted: each value is checked where it is read. */
export type ModelReply = Readonly<Record<string, unknown>>;

export interface ConcernAnalysis {
  readonly reply: ModelReply;
  /** Which files the review could not cover, in words for the owner, or ''. */
  readonly omissionNote: string;
}

export type UnitOutcome<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string };

export async function buildModulePrompt(
  batch: readonly RawArchifyScan['moduleGraph']['modules'][number][],
  reader: PinnedSourceReader,
  modFiles: ReadonlyMap<string, string[]>,
): Promise<string> {
  const details = (await Promise.all(batch.map(async (m) => {
    const allFiles = modFiles.get(m.id) ?? [];
    const entry = pickPrimaryModuleEntry(m, allFiles);
    const preview = entry ? await readModuleEntryPreview(reader, entry) : '';
    const sample = allFiles.slice(0, 12).join(', ');
    return [
      `Module ID: ${m.id}`,
      `Path: ${m.path} (${m.files} files, ${m.loc} lines, used by ${m.fanIn}, depends on ${m.fanOut})`,
      sample ? `Files: ${sample}${allFiles.length > 12 ? ` (+${allFiles.length - 12} more)` : ''}` : '',
      preview ? `Entry (${entry}):\n${preview}` : 'Entry: (none)',
    ].filter(Boolean).join('\n');
  }))).join('\n\n---\n\n');

  return [
    'Summarize each software module in plain everyday English for a developer.',
    `Never use jargon: ${BANNED_ARCHITECTURE_JARGON.join(', ')}.`,
    'Return ONLY valid JSON:',
    '{ "modules": [{ "id": "...", "plainRole": "One plain sentence (<=120 chars)", "subsystem": "short logical group or null", "cohesion": "clean|mixed|god", "concerns": ["1-2 broad cross-cutting concerns like Authentication, Database access, Git operations, WebSockets, or []"], "mixedFinding": null }] }',
    'Only include broad cross-cutting concerns shared by multiple modules — leave "concerns" empty for single-module features.',
    'Do NOT mark intentional barrel re-export files (index.ts) as mixed or god.',
    'Set mixedFinding only when cohesion is "mixed" or "god", citing a real implementation file from the module:',
    '{ "title": "...", "summary": "...", "whyItMatters": "...", "howToFix": "...", "file": "exact/path", "line": 1 }',
    '',
    details,
  ].join('\n');
}

function buildConcernSinglePrompt(input: {
  readonly label: string;
  readonly ownerPaths: readonly string[];
  readonly boxCatalog: string;
  readonly chainSummary: string;
  readonly omissionNote: string;
  readonly body: string;
}): string {
  return [
    `Verify the cross-cutting concern "${input.label}" across the codebase using the source files and AST call graph below.`,
    `Never use jargon: ${BANNED_ARCHITECTURE_JARGON.join(', ')}.`,
    'Return ONLY valid JSON:',
    '{ "label": "Plain concern name", "state": "one_owner|split|bypassed|inconsistent", "summary": "1-2 direct factual sentences", "ownerBoxIds": ["valid box ID from list below"], "participatingBoxIds": ["valid box IDs"], "where": [{ "file": "exact/path", "line": 1 }], "finding": null }',
    'If state is "split", "bypassed", or "inconsistent", populate "finding" with category "split_concern" or "conflicting_rules" and concrete title/summary/whyItMatters/howToFix/verify.',
    `Declared owner paths: ${input.ownerPaths.join(', ') || '(none)'}`,
    input.boxCatalog ? `Valid map box IDs:\n${input.boxCatalog}` : '',
    input.chainSummary ? `Verified AST call/import map:\n${input.chainSummary}` : '',
    input.omissionNote ? `Not included below: ${input.omissionNote} Do not assume what those files contain.` : '',
    '',
    input.body || '(no source files found)',
  ].filter(Boolean).join('\n');
}

function buildConcernChunkExtractPrompt(label: string, chunkIndex: number, totalChunks: number, body: string): string {
  return [
    `You are reviewing part ${chunkIndex + 1} of ${totalChunks} of the codebase for the cross-cutting concern "${label}".`,
    'Extract ONLY concrete, verified facts from these files. Return ONLY valid JSON:',
    '{ "notes": ["short factual observations"], "owners": ["file paths acting as canonical owner"], "issues": ["any split, bypass, or conflicting rule with file:line"], "citations": [{ "file": "exact/path", "line": 1 }] }',
    '',
    body,
  ].join('\n');
}

function buildConcernSynthesizePrompt(input: {
  readonly label: string;
  readonly ownerPaths: readonly string[];
  readonly boxCatalog: string;
  readonly chainSummary: string;
  readonly omissionNote: string;
  readonly chunkFindings: readonly ModelReply[];
}): string {
  return [
    `Synthesize the verified file-by-file observations below for the cross-cutting concern "${input.label}".`,
    `Never use jargon: ${BANNED_ARCHITECTURE_JARGON.join(', ')}.`,
    'Return ONLY valid JSON:',
    '{ "label": "Plain concern name", "state": "one_owner|split|bypassed|inconsistent", "summary": "1-2 direct factual sentences", "ownerBoxIds": ["valid box ID from list below"], "participatingBoxIds": ["valid box IDs"], "where": [{ "file": "exact/path", "line": 1 }], "finding": null }',
    'If state is "split", "bypassed", or "inconsistent", populate "finding" with category "split_concern" or "conflicting_rules" and concrete title/summary/whyItMatters/howToFix/verify.',
    `Declared owner paths: ${input.ownerPaths.join(', ') || '(none)'}`,
    input.boxCatalog ? `Valid map box IDs:\n${input.boxCatalog}` : '',
    input.chainSummary ? `Verified AST call/import map:\n${input.chainSummary}` : '',
    input.omissionNote ? `Not included below: ${input.omissionNote} Do not assume what those files contain.` : '',
    `Chunk observations:\n${JSON.stringify(input.chunkFindings)}`,
  ].filter(Boolean).join('\n');
}

/** Callers first, then files with a matching function, then the seed files and what they lead to. No file is dropped. */
function concernFiles(seedFiles: readonly string[], callIndex: CallGraphIndex, trace: CallChainTrace): string[] {
  const callers = seedFiles.flatMap((file) => (callIndex.incoming.get(file) ?? []).map((hop) => hop.from));
  return [...new Set([
    ...callers,
    ...trace.matchedFunctions.map((fn) => fn.file),
    ...seedFiles,
    ...trace.chainFiles.map((each) => each.file),
  ])];
}

function describeOmissions(unreadable: readonly string[], unfollowed: readonly string[]): string {
  const files = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;
  return [
    unreadable.length ? `${files(unreadable.length)} could not be read safely (${shortList(unreadable)}).` : '',
    unfollowed.length ? `${files(unfollowed.length)} with loosely similar function names were not checked.` : '',
  ].filter(Boolean).join(' ');
}

function shortList(files: readonly string[]): string {
  const shown = files.slice(0, 2).map((file) => file.split('/').pop()).join(', ');
  return files.length > 2 ? `${shown} and ${files.length - 2} more` : shown;
}

export async function analyzeConcernFullFiles(input: {
  readonly seed: { readonly id: string; readonly label: string; readonly files: readonly string[]; readonly ownerPaths: readonly string[] };
  readonly reader: PinnedSourceReader;
  readonly scan: RawArchifyScan;
  readonly callIndex: CallGraphIndex;
  readonly boxCatalog: string;
  readonly callModel: ExplainModelCall;
  readonly signal: AbortSignal;
}): Promise<UnitOutcome<ConcernAnalysis>> {
  const { seed, reader, scan, callIndex, boxCatalog, callModel, signal } = input;
  const ownerFiles = expandOwnerPathsToFiles(seed.ownerPaths, scan);
  const seedFiles = [...new Set([...seed.files, ...ownerFiles])];
  const tokens = seed.label.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  const trace = traceCallChains(callIndex, seedFiles.map((f) => ({ file: f, line: 1 })), tokens, { maxDepth: 2, maxFiles: 24 });
  const files = concernFiles(seedFiles, callIndex, trace);
  const chainSummary = formatCallChainSummary(trace);
  const { chunks, omitted } = await packFullFileChunks(reader, files);
  const included = new Set(files);
  const omissionNote = describeOmissions(omitted, trace.unfollowedMatches.filter((file) => !included.has(file)));
  const shared = { label: seed.label, ownerPaths: seed.ownerPaths, boxCatalog, chainSummary, omissionNote };

  if (chunks.length <= 1) {
    const res = await callModel(buildConcernSinglePrompt({ ...shared, body: chunks[0] ?? '' }), signal);
    if (!res.ok) return { ok: false, error: res.message };
    const reply = parseJsonObject<ModelReply>(res.text);
    return reply ? { ok: true, data: { reply, omissionNote } } : { ok: false, error: 'The model returned invalid JSON for concern analysis.' };
  }

  const chunkFindings: ModelReply[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const res = await callModel(buildConcernChunkExtractPrompt(seed.label, i, chunks.length, chunks[i]!), signal);
    if (!res.ok) return { ok: false, error: res.message };
    const notes = parseJsonObject<ModelReply>(res.text);
    if (!notes) return { ok: false, error: `The model returned invalid JSON for concern chunk ${i + 1}.` };
    chunkFindings.push(notes);
  }
  const synth = await callModel(buildConcernSynthesizePrompt({ ...shared, chunkFindings }), signal);
  if (!synth.ok) return { ok: false, error: synth.message };
  const reply = parseJsonObject<ModelReply>(synth.text);
  return reply ? { ok: true, data: { reply, omissionNote } } : { ok: false, error: 'The model returned invalid JSON while synthesizing concern findings.' };
}

export async function buildSmellPrompt(
  batch: readonly ArchifyFinding[],
  reader: PinnedSourceReader,
  callIndex: CallGraphIndex,
): Promise<string> {
  const items = (await Promise.all(batch.map(async (f) => {
    const first = f.where[0];
    const snippet = first ? await readEnclosingFunctionBody(reader, first.file, first.line, callIndex) : '';
    return [
      `ID: ${f.id} | Category: ${f.category} | Severity: ${f.severity}`,
      `Title: ${f.title}`,
      `Fact: ${f.summary}`,
      snippet ? `Code (${first!.file}:${first!.line}):\n${snippet}` : '',
    ].filter(Boolean).join('\n');
  }))).join('\n\n---\n\n');

  return [
    'Review these real static architecture findings using the full code provided and write clear, concrete guidance for a developer.',
    `Never use jargon: ${BANNED_ARCHITECTURE_JARGON.join(', ')}.`,
    `Allowed categories: ${ACTIVE_FINDING_CATEGORIES.join(', ')}.`,
    'Return ONLY valid JSON:',
    '{ "findings": [{ "id": "exact ID", "severity": "error|warning|info", "title": "plain title <=72 chars", "summary": "1-2 factual sentences", "whyItMatters": "1 plain sentence", "howToFix": "1 concrete step", "verify": "short verification check or null", "expectedFoundation": false }] }',
    'Set expectedFoundation: true ONLY if the finding flags an intentionally shared foundation module that is cleanly designed.',
    '',
    items,
  ].join('\n');
}
