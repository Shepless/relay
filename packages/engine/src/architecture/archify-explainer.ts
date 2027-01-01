// Grounded, answer-first interactive Q&A Explainer reading exclusively through PinnedSourceReader & off-thread layout.
import {
  ARCHIFY_LIMITS,
  BANNED_ARCHITECTURE_JARGON,
  type ArchifyBox,
  type ArchifyExplainer,
  type ArchifyExplainTurn,
  type ArchifyFinding,
  type ArchifyRoute,
  type ArchifyTargetRef,
  type ExplainerComparison,
  type ExplainerDiagram,
  type ExplainerFollowUp,
  type ExplainerStep,
} from '@relay-v3/contract';
import { readEnclosingFunctionBody, readFullNumberedFile } from './archify-ai-context';
import { buildCallGraphIndex, formatCallChainSummary, traceCallChains } from './archify-callgraph';
import {
  compileSequenceLayout,
  compileWorkflowLayout,
  fallbackArchitectureLayout,
  type ArchifyIrBoundary,
  type ArchifyIrComponent,
  type ArchifyIrConnection,
  type ArchifyIrDocument,
  type CompiledArchitectureLayout,
} from './archify-compile';
import type { ExplainModelCall } from './archify-model';
import {
  asList, asRecord, boundedId, cleanIds, cleanLine, cleanLocations, clipText, isNoisePath, parseJsonObject, stemToken, type CleanLocation,
} from './archify-normalize';
import type { BuiltArchifyWorkspace, RawArchifyScan } from './archify-pure';
import type { PinnedSourceReader } from './archify-source';

export interface ExplainRequest {
  readonly question: string;
  readonly target?: ArchifyTargetRef | null;
  readonly history?: readonly ArchifyExplainTurn[];
}

export interface BuiltExplainerResult {
  readonly explainer: ArchifyExplainer;
  readonly isFallback: boolean;
}

export type LayoutCompilerFn = (ir: ArchifyIrDocument) => Promise<CompiledArchitectureLayout>;

const LIMITS = ARCHIFY_LIMITS.explainer;

type DiagramKind = ExplainerDiagram['kind'];
type EdgeVariant = 'default' | 'dashed' | 'warning' | 'destructive';
type Citation = NonNullable<ExplainerStep['citation']>;

interface DiagramNode {
  readonly id: string;
  readonly label: string;
  readonly sublabel: string | null;
  readonly layer: string;
}

interface DiagramEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly label: string | null;
  readonly variant: EdgeVariant;
}

/** An answer before it is checked, from the model or from static facts. `finishExplainer` turns it into one that always fits. */
interface ExplainerDraft {
  readonly conclusion: unknown;
  readonly bullets: readonly { readonly text: unknown; readonly citations: readonly CleanLocation[] }[];
  readonly diagram: { readonly kind: DiagramKind; readonly nodes: unknown; readonly edges: unknown };
  readonly steps: readonly {
    readonly title: unknown;
    readonly detail: unknown;
    readonly highlightIds: unknown;
    readonly highlightEdgeIds: unknown;
    readonly citation: Citation | null;
  }[];
  readonly comparison: ExplainerComparison | null;
  readonly followUps: readonly { readonly label: unknown; readonly question: unknown; readonly target: ArchifyTargetRef | null }[];
  readonly caveats: unknown;
  readonly leadFixDraft: string;
}

const STOP_WORDS = new Set([
  'how', 'does', 'the', 'and', 'for', 'with', 'from', 'into', 'this', 'that', 'what', 'why', 'where',
  'are', 'work', 'works', 'when', 'can', 'about', 'codebase', 'architecture', 'explain', 'show', 'tell',
  'relay', 'app', 'application', 'system', 'flow', 'between', 'safely', 'fix',
  'you', 'dig', 'deeper', 'root', 'cause', 'more', 'detail', 'details', 'please', 'these', 'those', 'split',
]);

const EXPLAIN_SOURCE_BUDGET_CHARS = 110_000;

async function readSnippet(reader: PinnedSourceReader, relPath: string, line: number, radius = 4): Promise<string> {
  const lines = await reader.readLines(relPath, true);
  if (!lines) return '';
  const start = Math.max(0, line - 1 - radius);
  const end = Math.min(lines.length, line - 1 + radius + 1);
  return lines
    .slice(start, end)
    .map((text, idx) => `${String(start + idx + 1).padStart(4, ' ')} | ${text}`)
    .join('\n')
    .slice(0, 1450);
}

function tokenize(text: string): string[] {
  const raw = text.toLowerCase().split(/[^a-z0-9/_.-]+/).filter((t) => t.length >= 2);
  const out = new Set<string>();
  for (const part of raw) {
    if (!STOP_WORDS.has(part)) out.add(part);
    if (part.includes('.')) {
      for (const sub of part.split('.')) {
        if (sub.length >= 2 && !STOP_WORDS.has(sub)) out.add(sub);
      }
    }
  }
  return [...out];
}

function scorePath(filePath: string, tokens: readonly string[]): number {
  const lower = filePath.toLowerCase();
  let score = 0;
  for (const t of tokens) {
    const stem = stemToken(t);
    if (lower.includes(t)) score += t.length * 2;
    else if (stem !== t && lower.includes(stem)) score += stem.length * 2;
  }
  return score;
}

function concernSeedFiles(built: BuiltArchifyWorkspace, concernId: string): { readonly file: string; readonly line: number }[] {
  const c = (built.diagram.concerns ?? []).find((each) => each.id === concernId);
  if (!c) return [];
  if (c.where.length) return c.where.map((w) => ({ file: w.file, line: w.line }));
  const out: { file: string; line: number }[] = [];
  for (const boxId of c.participatingBoxIds) {
    const b = built.diagram.boxes.find((each) => each.id === boxId);
    const first = b?.entryFiles?.[0] ?? b?.files[0];
    if (first) out.push({ file: first, line: 1 });
  }
  return out;
}

function targetSeedFiles(built: BuiltArchifyWorkspace, target: ArchifyTargetRef | null): readonly { readonly file: string; readonly line: number }[] {
  if (!target) return [];
  if (target.kind === 'finding') {
    const f = built.findings.find((each) => each.id === target.id);
    return f ? f.where.map((w) => ({ file: w.file, line: w.line })) : [];
  }
  if (target.kind === 'concern') return concernSeedFiles(built, target.id);
  if (target.kind === 'edge') {
    const e = built.diagram.routes.find((each) => each.id === target.id);
    return e ? e.evidence.map((ev) => ({ file: ev.file, line: ev.line })) : [];
  }
  const b = built.diagram.boxes.find((each) => each.id === target.id);
  if (!b) return [];
  const preferred = b.entryFiles?.length ? b.entryFiles : b.files;
  return preferred.slice(0, 4).map((file) => ({ file, line: 1 }));
}

function keywordSeedFiles(rawScan: RawArchifyScan | null, question: string): readonly string[] {
  const tokens = tokenize(question);
  if (!tokens.length || !rawScan?.moduleGraph.fileModules) return [];
  return Object.keys(rawScan.moduleGraph.fileModules)
    .filter((f) => !isNoisePath(f))
    .map((file) => ({ file, score: scorePath(file, tokens) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
    .slice(0, 8)
    .map((x) => x.file);
}

function collectSeedFiles(
  built: BuiltArchifyWorkspace,
  rawScan: RawArchifyScan | null,
  request: ExplainRequest,
): readonly { readonly file: string; readonly line: number }[] {
  const picked: { file: string; line: number }[] = [];
  const seen = new Set<string>();
  const add = (file?: string | null, line = 1) => {
    if (!file || seen.has(file) || isNoisePath(file) || picked.length >= 10) return;
    seen.add(file);
    picked.push({ file, line });
  };
  for (const item of targetSeedFiles(built, request.target ?? null)) add(item.file, item.line);
  for (const turn of [...(request.history ?? [])].reverse()) {
    for (const file of turn.files) add(file, 1);
  }
  const combinedText = [request.question, ...(request.history ?? []).map((h) => `${h.question} ${h.conclusion}`)].join(' ');
  for (const file of keywordSeedFiles(rawScan, combinedText)) add(file, 1);
  for (const box of built.diagram.boxes) {
    if (picked.length < 5) add(box.files[0], 1);
  }
  return picked;
}

function formatConversationHistory(history?: readonly ArchifyExplainTurn[]): string {
  if (!history || history.length === 0) return '';
  const lines = ['Previous conversation in this walkthrough (the current question is a direct follow-up to this):'];
  history.forEach((turn, idx) => {
    lines.push(`${idx + 1}. Q: ${turn.question}`);
    lines.push(`   A: ${turn.conclusion}`);
    if (turn.files.length) lines.push(`   Cited files: ${turn.files.slice(0, 8).join(', ')}`);
  });
  return lines.join('\n');
}

function summarizeTarget(built: BuiltArchifyWorkspace, target: ArchifyTargetRef | null): string {
  if (!target) return 'Target: whole system';
  if (target.kind === 'finding') {
    const f = built.findings.find((each) => each.id === target.id);
    return f ? `Target finding: "${f.title}" (${f.category}) — ${f.summary} Suggested fix: ${f.howToFix}` : `Target finding: ${target.id}`;
  }
  if (target.kind === 'concern') {
    const c = (built.diagram.concerns ?? []).find((each) => each.id === target.id);
    return c ? `Target cross-cutting concern: "${c.label}" (${c.state}) — ${c.summary}` : `Target concern: ${target.id}`;
  }
  if (target.kind === 'edge') {
    const e = built.diagram.routes.find((each) => each.id === target.id);
    return e ? `Target dependency: ${e.from} -> ${e.to} (${e.weight} imports, kind: ${e.kind})` : `Target edge: ${target.id}`;
  }
  const b = built.diagram.boxes.find((each) => each.id === target.id);
  return b ? `Target part: ${b.label} (${b.path}, ${b.layer}, ${b.fileCount} files${b.plainRole ? `, role: ${b.plainRole}` : ''})` : `Target part: ${target.id}`;
}

async function packExplainerSources(
  reader: PinnedSourceReader,
  primaryFiles: readonly { readonly file: string; readonly line: number }[],
  neighborFiles: readonly { readonly file: string; readonly line: number }[],
  callIndex: ReturnType<typeof buildCallGraphIndex>,
): Promise<string> {
  const blocks: string[] = [];
  const seen = new Set<string>();
  let used = 0;

  const tryAddFull = async (file: string, line: number) => {
    if (!file || seen.has(file) || isNoisePath(file)) return;
    const full = await readFullNumberedFile(reader, file);
    if (full && (used + full.length <= EXPLAIN_SOURCE_BUDGET_CHARS || blocks.length === 0)) {
      seen.add(file);
      blocks.push(full);
      used += full.length + 2;
      return;
    }
    const body = await readEnclosingFunctionBody(reader, file, line, callIndex);
    if (body && used + body.length + 80 <= EXPLAIN_SOURCE_BUDGET_CHARS) {
      seen.add(file);
      blocks.push(`### ${file} (around line ${line})\n${body}`);
      used += body.length + 80;
    }
  };

  for (const item of primaryFiles) await tryAddFull(item.file, item.line);
  for (const item of neighborFiles) await tryAddFull(item.file, item.line);
  return blocks.join('\n\n');
}

async function gatherPromptEvidence(
  built: BuiltArchifyWorkspace,
  rawScan: RawArchifyScan | null,
  reader: PinnedSourceReader,
  request: ExplainRequest,
): Promise<{ readonly callChainText: string; readonly excerpts: string }> {
  const seeds = collectSeedFiles(built, rawScan, request);
  const callIndex = buildCallGraphIndex(rawScan?.callIndex);
  const tokenText = [request.question, ...(request.history ?? []).slice(-2).map((h) => `${h.question} ${h.conclusion}`)].join(' ');
  const depth = request.history && request.history.length > 0 ? 3 : 2;
  const trace = traceCallChains(callIndex, seeds, tokenize(tokenText), { maxDepth: depth, maxFiles: 14 });
  const matchedLocs = trace.matchedFunctions.map((fn) => ({ file: fn.file, line: fn.line }));
  const excerpts = await packExplainerSources(reader, [...seeds, ...matchedLocs], trace.chainFiles.length ? trace.chainFiles : seeds, callIndex);
  return { callChainText: formatCallChainSummary(trace), excerpts };
}

async function buildExplainPrompt(
  built: BuiltArchifyWorkspace,
  rawScan: RawArchifyScan | null,
  reader: PinnedSourceReader,
  request: ExplainRequest,
): Promise<string> {
  const parts = built.diagram.boxes
    .map((b) => `- ${b.id} ("${b.label}", layer: ${b.layer}, ${b.fileCount} files, used by ${b.fanIn}, depends on ${b.fanOut}${b.plainRole ? `, role: ${b.plainRole}` : ''})`)
    .join('\n');
  const edges = built.diagram.routes.map((r) => `- ${r.from} -> ${r.to} (${r.weight} imports, ${r.kind})`).join('\n');
  const concerns = (built.diagram.concerns ?? []).slice(0, 12).map((c) => `- ${c.label} [${c.state}]: ${c.summary}`).join('\n');
  const openFindings = built.findings
    .filter((f) => f.status === 'open')
    .slice(0, 10)
    .map((f) => `- [${f.category}] ${f.title}${f.where[0] ? ` (${f.where[0].file}:${f.where[0].line})` : ''}`)
    .join('\n');

  const historyText = formatConversationHistory(request.history);
  const { callChainText, excerpts } = await gatherPromptEvidence(built, rawScan, reader, request);

  return [
    'You are explaining a real software codebase to a developer in plain, clear everyday English.',
    `Never quote raw static-analyzer rule codes, never repeat the same sentence twice, never cite test/fixture files, and never use jargon like: ${BANNED_ARCHITECTURE_JARGON.join(', ')}.`,
    'If Previous conversation is provided below, resolve pronouns like "this", "it", or "that" directly from the previous turn and dig deeper into that exact topic.',
    'Return ONLY a valid JSON object matching this exact structure (no markdown prose outside the JSON):',
    '{',
    '  "conclusion": "One clear sentence directly answering the question.",',
    '  "bullets": [{ "text": "Distinct factual point (do not repeat conclusion)", "citations": [{ "file": "exact/path.ts", "line": 1 }] }],',
    '  "diagram": {',
    '    "kind": "architecture" | "sequence" | "workflow",',
    '    "nodes": [{ "id": "short-id", "label": "Plain Name", "sublabel": "short role", "layer": "UI / Interface | Logic / Core | Storage / Data | Contracts & Shared" }],',
    '    "edges": [{ "id": "e1", "from": "short-id", "to": "short-id", "label": "plain verb phrase", "variant": "default" | "dashed" | "warning" | "destructive" }]',
    '  },',
    '  "steps": [{ "id": "s1", "title": "Short step title", "detail": "1-2 plain sentences explaining this step.", "highlightIds": ["short-id"], "highlightEdgeIds": ["e1"], "citation": { "file": "exact/path.ts", "line": 1 } }],',
    '  "comparison": null,',
    '  "followUps": [{ "label": "Short clickable follow-up", "question": "Full follow-up question" }],',
    '  "caveats": []',
    '}',
    'Rules:',
    '- Pick diagram.kind automatically: "sequence" for request/message/call flows, "workflow" for multi-step pipelines or refactoring steps, "architecture" for structure/layer questions.',
    '- Include 3 to 6 nodes and 2 to 6 edges in diagram. Every edge from/to must match a node id.',
    '- Include 3 to 5 sequential walkthrough steps. Each step highlightIds/highlightEdgeIds must match diagram node/edge ids.',
    '- Only cite files and line numbers that actually appear in the Source Excerpts or Verified AST hops below.',
    '- Leave "comparison" as null unless the question explicitly asks to compare two options or parts.',
    '',
    ...(historyText ? [historyText, ''] : []),
    `Question: ${request.question}`,
    summarizeTarget(built, request.target ?? null),
    '',
    'System parts:',
    parts || '(none)',
    '',
    'Dependencies:',
    edges || '(none)',
    '',
    ...(concerns ? ['Cross-cutting concerns:', concerns, ''] : []),
    ...(callChainText ? [callChainText, ''] : []),
    'Open findings:',
    openFindings || '(none)',
    '',
    'Source Excerpts:',
    excerpts || '(none)',
  ].join('\n');
}

const idText = (raw: unknown): string => (typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '');

const edgeVariant = (raw: unknown): EdgeVariant => (raw === 'dashed' || raw === 'warning' || raw === 'destructive' ? raw : 'default');

/** Distinct nodes, with the id each was given. */
function cleanNodeList(rawNodes: unknown) {
  const nodeIds = new Map<string, string>();
  const nodes: DiagramNode[] = [];
  for (const item of asList(rawNodes)) {
    if (nodes.length >= LIMITS.nodes) break;
    const raw = asRecord(item);
    const rawId = idText(raw.id) || clipText(raw.label, LIMITS.node.label);
    if (!rawId || nodeIds.has(rawId)) continue;
    const id = boundedId(rawId, LIMITS.node.id);
    nodeIds.set(rawId, id);
    nodes.push({
      id,
      label: clipText(raw.label, LIMITS.node.label) || clipText(rawId, LIMITS.node.label),
      sublabel: clipText(raw.sublabel, LIMITS.node.sublabel) || null,
      layer: clipText(raw.layer, LIMITS.node.layer) || 'Logic / Core',
    });
  }
  return { nodes, nodeIds };
}

/** Distinct nodes and the edges between them, with the id each was given so steps can still point at it. */
function cleanDiagram(rawNodes: unknown, rawEdges: unknown) {
  const { nodes, nodeIds } = cleanNodeList(rawNodes);
  const edgeIds = new Map<string, string>();
  const used = new Set<string>();
  const edges: DiagramEdge[] = [];
  for (const item of asList(rawEdges)) {
    if (edges.length >= LIMITS.edges) break;
    const raw = asRecord(item);
    const from = nodeIds.get(idText(raw.from));
    const to = nodeIds.get(idText(raw.to));
    if (!from || !to) continue;
    const rawId = idText(raw.id);
    const base = rawId || `e${edges.length + 1}`;
    let id = boundedId(base, LIMITS.edge.id);
    for (let n = 2; used.has(id); n += 1) id = boundedId(`${base}-${n}`, LIMITS.edge.id);
    used.add(id);
    if (rawId && !edgeIds.has(rawId)) edgeIds.set(rawId, id);
    edges.push({ id, from, to, label: clipText(raw.label, LIMITS.edge.label) || null, variant: edgeVariant(raw.variant) });
  }
  return { nodes, edges, nodeIds, edgeIds };
}

/** The drawn ids a step points at; one that names nothing on the diagram is dropped. */
function highlights(raw: unknown, ids: ReadonlyMap<string, string>): string[] {
  return cleanIds(asList(raw).map((each) => ids.get(idText(each))), null, LIMITS.highlights);
}

async function compileDiagram(
  kind: DiagramKind,
  cleanNodes: readonly DiagramNode[],
  cleanEdges: readonly DiagramEdge[],
  compileLayout: LayoutCompilerFn,
): Promise<ExplainerDiagram> {
  if (kind === 'sequence') {
    return compileSequenceLayout(
      cleanNodes.map((n) => ({ id: n.id, label: n.label, ...(n.sublabel ? { sublabel: n.sublabel } : {}) })),
      cleanEdges.map((e) => ({ id: e.id, from: e.from, to: e.to, label: e.label ?? 'calls' })),
    );
  }
  if (kind === 'workflow') {
    const laneNames = [...new Set(cleanNodes.map((n) => n.layer))];
    const lanes = laneNames.map((label, idx) => ({ id: `lane-${idx}`, label }));
    const laneIdOf = new Map(lanes.map((l) => [l.label, l.id]));
    return compileWorkflowLayout(
      lanes,
      cleanNodes.map((n, col) => ({
        id: n.id, lane: laneIdOf.get(n.layer) ?? 'lane-0', col, label: n.label, ...(n.sublabel ? { sublabel: n.sublabel } : {}),
      })),
      cleanEdges.map((e) => ({ id: e.id, from: e.from, to: e.to, ...(e.label ? { label: e.label } : {}), variant: e.variant })),
    );
  }

  const components: ArchifyIrComponent[] = cleanNodes.map((n) => ({
    id: n.id,
    type: n.layer.toLowerCase().includes('ui') ? 'frontend' : n.layer.toLowerCase().includes('storage') ? 'database' : 'backend',
    label: n.label,
    ...(n.sublabel ? { sublabel: n.sublabel } : {}),
    size: [188, 64],
  }));
  const byLayer = new Map<string, string[]>();
  for (const n of cleanNodes) {
    const list = byLayer.get(n.layer);
    if (list) list.push(n.id);
    else byLayer.set(n.layer, [n.id]);
  }
  const boundaries: ArchifyIrBoundary[] = [...byLayer.entries()].map(([label, wraps], idx) => ({
    id: `grp-${idx}`, label, kind: 'region', wraps,
  }));
  const connections: ArchifyIrConnection[] = cleanEdges.map((e) => ({
    id: e.id, from: e.from, to: e.to, ...(e.label ? { label: e.label } : {}),
    variant: e.variant === 'warning' || e.variant === 'destructive' ? 'emphasis' : 'default',
  }));
  const variantById = new Map(cleanEdges.map((e) => [e.id, e.variant]));
  const compiled = await compileLayout({
    schema_version: 2,
    meta: { title: 'Architecture', locale: 'en' },
    layout: { mode: 'auto' },
    components,
    boundaries,
    connections,
  });
  return {
    kind: 'architecture',
    viewBox: compiled.viewBox,
    enclosures: compiled.enclosures,
    nodes: compiled.boxes.map((b) => ({
      id: b.id, label: b.label, sublabel: b.sublabel, kind: b.kind, x: b.x, y: b.y, width: b.width, height: b.height,
    })),
    edges: compiled.edges.map((e) => ({
      id: e.id, from: e.from, to: e.to, label: e.label, variant: variantById.get(e.id) ?? 'default', points: e.points,
    })),
  };
}

async function readCitation(reader: PinnedSourceReader, raw: unknown): Promise<Citation | null> {
  const { file, line } = asRecord(raw);
  if (typeof file !== 'string' || file.length > ARCHIFY_LIMITS.file) return null;
  const at = cleanLine(line);
  const snippet = await readSnippet(reader, file, at);
  return snippet ? { file, line: at, snippet } : null;
}

async function readableLocations(reader: PinnedSourceReader, raw: unknown): Promise<CleanLocation[]> {
  const out: CleanLocation[] = [];
  for (const place of cleanLocations(raw, null, LIMITS.citations)) {
    if (await reader.read(place.file, true) !== null) out.push(place);
  }
  return out;
}

function parseComparison(raw: unknown): ExplainerComparison | null {
  const table = asRecord(raw);
  const title = clipText(table.title, LIMITS.comparisonTitle);
  const columns = asList(table.columns).map((c) => clipText(c, LIMITS.column)).filter(Boolean).slice(0, LIMITS.columns);
  const rows = asList(table.rows).flatMap((item) => {
    const row = asRecord(item);
    const label = clipText(row.label, LIMITS.row);
    const cells = asList(row.cells).slice(0, columns.length).map((each) => {
      const cell = asRecord(each);
      const tone: 'good' | 'caution' | 'neutral' = cell.tone === 'good' || cell.tone === 'caution' ? cell.tone : 'neutral';
      return { text: clipText(cell.text, LIMITS.cell), tone };
    });
    return label && cells.length ? [{ label, cells }] : [];
  }).slice(0, LIMITS.rows);
  return title && columns.length && rows.length ? { title, columns, rows } : null;
}

/** The one way out for every answer: blank parts are dropped, ids match the drawn diagram, and every text and list fits the contract. */
async function finishExplainer(draft: ExplainerDraft, request: ExplainRequest, compileLayout: LayoutCompilerFn): Promise<ArchifyExplainer> {
  const { nodes, edges, nodeIds, edgeIds } = cleanDiagram(draft.diagram.nodes, draft.diagram.edges);
  const steps = draft.steps.flatMap((step) => {
    const title = clipText(step.title, LIMITS.stepTitle);
    const detail = clipText(step.detail, LIMITS.stepDetail);
    return title && detail ? [{ ...step, title, detail }] : [];
  }).slice(0, LIMITS.steps);
  return {
    question: clipText(request.question, LIMITS.question),
    conclusion: clipText(draft.conclusion, LIMITS.conclusion),
    bullets: draft.bullets.flatMap((bullet) => {
      const text = clipText(bullet.text, LIMITS.bullet);
      return text ? [{ text, citations: bullet.citations.slice(0, LIMITS.citations) }] : [];
    }).slice(0, LIMITS.bullets),
    diagram: await compileDiagram(draft.diagram.kind, nodes, edges, compileLayout),
    steps: steps.map((step, idx) => ({
      id: `step-${idx + 1}`,
      index: idx + 1,
      title: step.title,
      detail: step.detail,
      highlightIds: highlights(step.highlightIds, nodeIds),
      highlightEdgeIds: highlights(step.highlightEdgeIds, edgeIds),
      citation: step.citation,
    })),
    comparison: draft.comparison,
    caveats: asList(draft.caveats).map((c) => clipText(c, LIMITS.caveat)).filter(Boolean).slice(0, LIMITS.caveats),
    followUps: draft.followUps.flatMap((each): ExplainerFollowUp[] => {
      const label = clipText(each.label, LIMITS.label);
      const question = clipText(each.question, LIMITS.question);
      return label && question ? [{ label, question, target: each.target }] : [];
    }).slice(0, LIMITS.followUps),
    leadFixDraft: clipText(draft.leadFixDraft, LIMITS.leadFixDraft),
  };
}

async function parseModelExplainer(
  rawText: string,
  reader: PinnedSourceReader,
  request: ExplainRequest,
  compileLayout: LayoutCompilerFn,
): Promise<ArchifyExplainer | null> {
  const payload = parseJsonObject<Readonly<Record<string, unknown>>>(rawText);
  if (!payload) return null;
  const diagram = asRecord(payload.diagram);
  const conclusion = clipText(payload.conclusion, LIMITS.conclusion);
  const explainer = await finishExplainer({
    conclusion,
    bullets: await Promise.all(asList(payload.bullets).slice(0, LIMITS.bullets).map(async (item) => {
      const bullet = asRecord(item);
      return { text: bullet.text, citations: await readableLocations(reader, bullet.citations) };
    })),
    diagram: {
      kind: diagram.kind === 'sequence' || diagram.kind === 'workflow' ? diagram.kind : 'architecture',
      nodes: diagram.nodes,
      edges: diagram.edges,
    },
    steps: await Promise.all(asList(payload.steps).slice(0, LIMITS.steps).map(async (item) => {
      const step = asRecord(item);
      return {
        title: step.title, detail: step.detail, highlightIds: step.highlightIds, highlightEdgeIds: step.highlightEdgeIds,
        citation: await readCitation(reader, step.citation),
      };
    })),
    comparison: parseComparison(payload.comparison),
    followUps: asList(payload.followUps).map((item) => {
      const followUp = asRecord(item);
      return { label: followUp.label, question: followUp.question, target: null };
    }),
    caveats: payload.caveats,
    leadFixDraft: `Review and improve what we just explored for: "${request.question.trim()}".\nSummary: ${conclusion}`,
  }, request, compileLayout);
  const drawn = explainer.diagram.kind === 'sequence' ? explainer.diagram.participants : explainer.diagram.nodes;
  return explainer.conclusion && explainer.steps.length && drawn.length ? explainer : null;
}

const boxNode = (b: ArchifyBox) => ({ id: b.id, label: b.label, sublabel: `${b.fileCount} files`, layer: b.layer });

const routeEdge = (r: ArchifyRoute) => ({
  id: r.id, from: r.from, to: r.to, label: `${r.weight} imports`,
  variant: r.kind === 'boundary' ? 'destructive' : r.kind === 'cycle' ? 'warning' : 'default',
});

async function findingDraft(
  built: BuiltArchifyWorkspace,
  reader: PinnedSourceReader,
  finding: ArchifyFinding,
  failureNote: string,
): Promise<ExplainerDraft> {
  const boxes = built.diagram.boxes.filter((b) => finding.boxIds.includes(b.id));
  const shown = boxes.length ? boxes : built.diagram.boxes.slice(0, 3);
  const ids = new Set(shown.map((b) => b.id));
  const routes = built.diagram.routes.filter((r) => ids.has(r.from) && ids.has(r.to)).slice(0, 4);
  const loc = finding.where[0];
  const citation = loc ? await readCitation(reader, loc) : null;
  return {
    conclusion: `${finding.title}: ${finding.howToFix}`,
    bullets: [
      { text: finding.summary, citations: loc && citation ? [{ file: loc.file, line: citation.line }] : [] },
      { text: `Recommended next step: ${finding.howToFix}`, citations: [] },
    ],
    diagram: { kind: 'architecture', nodes: shown.map(boxNode), edges: routes.map(routeEdge) },
    steps: [
      { title: finding.title, detail: finding.summary, highlightIds: shown.map((b) => b.id), highlightEdgeIds: routes.map((r) => r.id), citation },
      { title: 'How to resolve it cleanly', detail: finding.howToFix, highlightIds: shown.slice(0, 1).map((b) => b.id), highlightEdgeIds: [], citation: null },
    ],
    comparison: null,
    caveats: [failureNote],
    followUps: boxes[0] ? [{ label: `Explore ${boxes[0].label}`, question: `How does ${boxes[0].label} fit into the system?`, target: { kind: 'box', id: boxes[0].id } }] : [],
    // Both halves are shortened so a long description can never push the suggested fix out.
    leadFixDraft: `Fix "${finding.title}"${loc ? ` (${loc.file}:${loc.line})` : ''}.\n${clipText(finding.summary, 450)}\nSuggested fix: ${clipText(finding.howToFix, 450)}`,
  };
}

async function overviewDraft(
  built: BuiltArchifyWorkspace,
  reader: PinnedSourceReader,
  request: ExplainRequest,
  failureNote: string,
): Promise<ExplainerDraft> {
  const boxes: readonly ArchifyBox[] = built.diagram.boxes.slice(0, 6);
  const areas = built.diagram.stats.areas ?? built.diagram.boxes.length;
  const ids = new Set(boxes.map((b) => b.id));
  const routes: readonly ArchifyRoute[] = built.diagram.routes.filter((r) => ids.has(r.from) && ids.has(r.to)).slice(0, 6);
  const labelOf = (id: string) => boxes.find((b) => b.id === id)?.label ?? id;
  const steps: ExplainerDraft['steps'] = await Promise.all(routes.slice(0, 4).map(async (r) => {
    const ev = r.evidence[0];
    return {
      title: `${labelOf(r.from)} → ${labelOf(r.to)}`,
      detail: ev ? `${labelOf(r.from)} imports ${labelOf(r.to)} (${r.weight} static imports), starting at ${ev.file}:${ev.line}.` : `${labelOf(r.from)} depends on ${labelOf(r.to)} (${r.weight} static imports).`,
      highlightIds: [r.from, r.to],
      highlightEdgeIds: [r.id],
      citation: ev ? await readCitation(reader, ev) : null,
    };
  }));
  return {
    conclusion: `This codebase has ${areas} main ${areas === 1 ? 'area' : 'areas'}${areas > boxes.length ? `. This answer shows ${boxes.length}` : ''}: ${boxes.map((b) => b.label).join(', ')}.`,
    bullets: await Promise.all(boxes.slice(0, 4).map(async (b) => ({
      text: `${b.label} (${b.layer}) contains ${b.fileCount} files with ${b.fanIn} incoming and ${b.fanOut} outgoing links.`,
      citations: await readableLocations(reader, [{ file: b.files[0], line: 1 }]),
    }))),
    diagram: { kind: 'architecture', nodes: boxes.map(boxNode), edges: routes.map(routeEdge) },
    steps: steps.length ? steps : [{
      title: 'System overview',
      detail: `The scan found ${areas} top-level areas across ${built.diagram.stats.files} files.`,
      highlightIds: boxes.map((b) => b.id), highlightEdgeIds: [], citation: null,
    }],
    comparison: null,
    caveats: [failureNote],
    followUps: boxes.slice(0, 2).map((b) => ({ label: `How does ${b.label} work?`, question: `Explain how ${b.label} works and what depends on it.`, target: { kind: 'box', id: b.id } })),
    leadFixDraft: `Review the architecture for: "${request.question.trim()}".`,
  };
}

/** Builds a model-backed interactive Explainer, returning `isFallback: true` if AI failed so fallbacks are never cached. */
export async function buildArchifyExplainer(input: {
  readonly built: BuiltArchifyWorkspace;
  readonly rawScan: RawArchifyScan | null;
  readonly reader: PinnedSourceReader;
  readonly request: ExplainRequest;
  readonly callModel?: ExplainModelCall | null;
  readonly compileLayout?: LayoutCompilerFn;
  readonly signal?: AbortSignal;
}): Promise<BuiltExplainerResult> {
  const compileLayout: LayoutCompilerFn = input.compileLayout ?? (async (ir) => fallbackArchitectureLayout(ir));
  let failureNote = 'Choose an AI model on the Architecture page for deeper code-level explanations.';

  if (input.callModel) {
    const prompt = await buildExplainPrompt(input.built, input.rawScan, input.reader, input.request);
    const res = await input.callModel(prompt, input.signal);
    if (res.ok) {
      const parsed = await parseModelExplainer(res.text, input.reader, input.request, compileLayout);
      if (parsed) return { explainer: parsed, isFallback: false };
      failureNote = 'The AI model returned an incomplete reply. Showing static architecture facts instead.';
    } else {
      failureNote = `${res.message} Showing static architecture facts instead.`;
    }
  }

  const { target } = input.request;
  const finding = target?.kind === 'finding' ? input.built.findings.find((f) => f.id === target.id) : undefined;
  const draft = finding
    ? await findingDraft(input.built, input.reader, finding, failureNote)
    : await overviewDraft(input.built, input.reader, input.request, failureNote);
  return { explainer: await finishExplainer(draft, input.request, compileLayout), isFallback: true };
}
