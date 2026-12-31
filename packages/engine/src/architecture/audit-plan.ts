// Chooses the questions a review asks about a published map and the exact places in the code that can answer them.
import type { AuditArea, AuditConcern } from '@relay-v3/contract';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseLivingDoc } from '../files/docs';
import { isTestOrFixturePath } from '../guardrails/paths';
import type { RecordInput } from './audit-store';
import {
  clip, cut, digestOf, edgeFactId, placeIndex, placesIn, quote, TOGETHER, type File, type Graph, type Inventory, type Place, type Span,
} from './audit-publish';
import { compareConcern, concernState, groupConcerns, type Implementation } from './concerns';
import { freezeAreas, safePayload, safeSource } from './packet';

type Decision = { roleId: string; operationId: string; condition: string; outcome: string; delegateId: string | null };
export type Witness = Span & {
  id: string; path: string; moduleId: string; edgeIds: string[]; concernIds: string[]; decision: Decision | null;
} & ({ source: 'git'; blob: string; size: number } | { source: 'livingDoc'; docHash: string });
type Change = { witnessId: string; responsibilityId: string; partnerId: string };
export type Question = {
  id: string; label: string; ask: string; responsibilityId: string; anchorId: string;
  subject: { type: 'module' | 'concern'; id: string } | null;
  /** The first witness goes with every part of a split question, so each part can still compare. */
  required: Witness[]; optional: Witness[];
  owners: string[] | null; rule: { id: string; meaning: string } | null;
  changes: [Change, Change][]; instruction: { id: string; contradicts: string[]; meaning: string } | null;
  /** Its evidence is spread over several requests, so no single one shows all the material. */
  partial: boolean;
};
/** `settled` is the state a concern takes once every request about it comes back clear. */
export type RangePlan = { questions: Question[]; settled: { state: AuditConcern['state']; modules: number } | null };

const CONTEXT_LINES = 3;
const WITNESS_BYTES = 4 * 1024;
const PER_REQUEST = 7;
const RANGE_BYTES = 12 * 1024;
const PER_MODULE = 8;

type Candidate = Witness & { source: 'git' };

function groupBy<T>(items: Iterable<T>, keyOf: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(keyOf(item), [...groups.get(keyOf(item)) ?? [], item]);
  return groups;
}

function changesOf(graph: Graph, inventory: Inventory) {
  // The file elsewhere that each file most often changes with.
  const partners = new Map<string, { path: string; times: number }>();
  for (const [pair, times] of inventory.history.pairs) {
    if (times < TOGETHER) continue;
    const [left, right] = pair.split('\0') as [string, string];
    const from = graph.homes.get(left);
    const to = graph.homes.get(right);
    if (!from || !to || from === to) continue;
    for (const [path, partner] of [[left, right], [right, left]] as const) {
      const known = partners.get(path);
      if (!known || times > known.times || (times === known.times && partner < known.path)) partners.set(path, { path: partner, times });
    }
  }
  return partners;
}

interface Uses {
  edges: string[];
  concerns: string[];
}

/** Keep one candidate per slot, building it only when there is still room. */
function keep(group: Map<string, Map<string, Candidate>>, key: string, slot: string, build: () => Candidate | null, max = Infinity) {
  const found = group.get(key) ?? new Map<string, Candidate>();
  if (found.has(slot) || found.size >= max) return;
  const value = build();
  if (value) group.set(key, found.set(slot, value));
}

function decisionOf(op: Place['op'], text: string, delegateId: string | null): Candidate['decision'] {
  if (!op?.verified || op.operation !== 'call') return null;
  const name = op.binding ? op.binding + op.name.slice(Math.max(0, op.name.search(/\.|::/))) : op.name;
  return { roleId: digestOf('role', name), operationId: digestOf('operation', name), condition: 'called directly',
    outcome: digestOf(text.replace(/\s+/g, ' ')), delegateId };
}

/** Collects witnesses while the publisher reads each pinned file once. */
export class Planner {
  private readonly index: ReturnType<typeof placeIndex>;
  private readonly concerns = new Map<string, Map<string, Candidate>>();
  private readonly modules = new Map<string, Map<string, Candidate>>();
  private readonly rules = new Map<string, Map<string, Candidate>>();
  private readonly documented = new Map<string, Candidate | null>();
  private readonly hidden = new Map<string, number>();
  private readonly links: { path: string; link: NonNullable<Inventory['docs']>['links'][number] }[];

  constructor(private readonly graph: Graph, private readonly inventory: Inventory, private readonly secrets: readonly string[]) {
    this.index = placeIndex(graph);
    this.links = this.staleLinks();
    for (const { path } of this.links) this.documented.set(path, null);
  }

  /** Instructions that name a file which has moved, or lines it no longer has. */
  private staleLinks() {
    const wanted = this.inventory.docs?.links.filter(l => l.status === 'candidate' || l.status === 'invalid_range') ?? [];
    const names = new Set(wanted.map(l => l.target));
    const found = new Map<string, string>();
    if (names.size) for (const path of this.inventory.files.keys()) {
      for (let at = 0; at >= 0; at = path.indexOf('/', at) + 1 || -1) if (names.has(path.slice(at))) found.set(path.slice(at), path);
    }
    return wanted.flatMap(link => {
      const path = found.get(link.target);
      return path ? [{ path, link }] : [];
    });
  }

  /** Quotations for the map facts in this file. Also remembers the places a review question can use. */
  *visit(file: File, text: string | null): Generator<RecordInput> {
    const lines = text?.split('\n') ?? null;
    const reviewed = lines !== null && !isTestOrFixturePath(file.path);
    const home = this.graph.homes.get(file.path)!;
    const targets = this.targets(file);
    for (const place of placesIn(file, this.graph)) {
      const uses = this.index.get(place.id) ?? { edges: [], concerns: [] };
      for (const edge of uses.edges) {
        yield { family: 'citation', factId: edgeFactId(edge), value: quote(place.id, file, lines, place.span, this.inventory.pin, this.secrets) };
      }
      if (reviewed) this.remember(file, lines, home.id, place, uses, targets.get(place.op?.targetSite ?? '') ?? null);
    }
  }

  /** The module each reference in this file certainly leads to. */
  private targets(file: File) {
    const { homes, dirs } = this.graph;
    const found = new Map<string, string>();
    for (const site of file.sites) {
      const to = homes.get(site.targetPath ?? '') ?? dirs.get(site.targetRoot ?? '');
      if (to && site.resolution === 'resolved') found.set(site.siteId, to.id);
    }
    return found;
  }

  private remember(file: File, lines: string[], moduleId: string, place: Place, uses: Uses, delegateId: string | null) {
    const { op, span } = place;
    const text = cut(lines, span);
    if (!text) return;
    let built: Candidate | null | undefined;
    const witness = () => built === undefined ? built = this.witness(file, lines, moduleId, place, uses, text, delegateId) : built;
    if (op?.verified && op.operation === 'call') {
      const outcome = digestOf(text.replace(/\s+/g, ' '));
      // One place stands for every identical decision in the same module.
      for (const id of uses.concerns) keep(this.concerns, id, digestOf(moduleId, op.name, op.sequence, outcome, delegateId), witness);
      if (this.documented.get(file.path) === null) this.documented.set(file.path, witness());
    }
    for (const id of uses.edges) {
      const edge = this.edge(id);
      if (edge.ruleId) keep(this.rules, edge.ruleId + ' ' + edge.fromId, digestOf(text), witness);
    }
    keep(this.modules, moduleId, op?.name ?? text, witness, PER_MODULE);
  }

  private edges?: Map<string, Graph['edges'][number]>;
  private edge(id: string) {
    this.edges ??= new Map(this.graph.edges.map(edge => [edge.id, edge]));
    return this.edges.get(id)!;
  }

  private witness(file: File, lines: string[], moduleId: string, { id, op, span }: Place, uses: Uses,
    text: string, delegateId: string | null): Candidate | null {
    const first = Math.max(1, span.startLine - CONTEXT_LINES);
    const last = Math.min(lines.length, span.endLine + CONTEXT_LINES);
    const around = { startLine: first, startColumn: 1, endLine: last, endColumn: lines[last - 1]!.length + 1 };
    // Prefer a few surrounding lines. Fall back to the statement alone when they are too long or not safe to send.
    const usable = [around, span].find(option => {
      const body = cut(lines, option);
      return body?.trim() && Buffer.byteLength(body) <= WITNESS_BYTES && safeSource(body, this.secrets, file.path);
    });
    if (!usable || !safePayload(file.path, this.secrets)) {
      this.hidden.set(moduleId, (this.hidden.get(moduleId) ?? 0) + 1);
      return null;
    }
    return { id: digestOf('witness', id), source: 'git', path: file.path, blob: file.blob!, size: file.size, ...usable,
      moduleId, edgeIds: uses.edges, concernIds: uses.concerns, decision: decisionOf(op, text, delegateId) };
  }

  private concernQuestion(concern: AuditConcern): { question: Question | null; settled: RangePlan['settled']; note: string | null } {
    const group = this.graph.groups.get(concern.id)!;
    const witnesses = [...this.concerns.get(concern.id)?.values() ?? []];
    const byModule = groupBy(witnesses, w => w.moduleId);
    const [posting] = groupConcerns([{ ownerRuleId: concern.id, operationId: concern.id, anchorId: concern.id, ownerModuleIds: [...group.owners],
      participants: [...group.callers].map(moduleId => {
        const own = byModule.get(moduleId) ?? [];
        const decisions = own.flatMap(w => w.decision ? [{ ...w.decision, witnessIds: [w.id], alternative: false }] : []);
        const role = group.owners.has(moduleId) ? 'owner' as const : decisions.some(d => !d.delegateId) ? 'implementation' as const : 'caller' as const;
        return { moduleId, role, checked: decisions.length > 0, decisions, edgeIds: [], contraryIds: [] };
      }) }]);
    const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
    const summary = compareConcern({ key: posting!.key, members: posting!.members.sort((a, b) => order(a.moduleId, b.moduleId)),
      decisions: posting!.decisions.sort((a: Implementation, b: Implementation) =>
        order(a.operationId, b.operationId) || order(a.condition, b.condition)) });
    const settled = { state: concernState(summary, this.inventory.owners !== null, true), modules: group.modules.size };
    const separate = new Set(witnesses.filter(w => w.decision && !w.decision.delegateId).map(w => w.moduleId));
    const unowned = this.inventory.owners !== null && !group.owners.size && separate.size > 0;
    // Nothing to compare, so no model time is spent on it.
    if (separate.size < 2 && !unowned) return { question: null, settled: null,
      note: 'Relay found no separate decisions to compare here.' };
    const [anchor, ...rest] = witnesses.sort((a, b) => Number(!!a.decision?.delegateId) - Number(!!b.decision?.delegateId) || order(a.id, b.id));
    return { settled, note: null, question: { ...this.blank(concern.id, concern.id, concern.label), id: digestOf('question', 'concern', concern.id),
      ask: 'Do these places make different decisions about the same responsibility, or does nobody own it?',
      subject: { type: 'concern', id: concern.id }, required: [anchor!], optional: rest,
      owners: this.inventory.owners ? [...group.owners] : null } };
  }

  private blank(responsibilityId: string, anchorId: string, label: string) {
    return { responsibilityId, anchorId, label: clip(label, 160), owners: null, rule: null, changes: [], instruction: null, partial: false,
      subject: null, optional: [] };
  }

  private moduleQuestion(moduleId: string, partners: ReturnType<typeof changesOf>): Question {
    const [first, ...rest] = this.modules.get(moduleId)!.values();
    const node = this.graph.nodes.get(moduleId)!;
    const moved = [first!, ...rest].flatMap(w => {
      const partner = w.decision && !w.decision.delegateId ? partners.get(w.path) : undefined;
      return partner ? [{ witnessId: w.id, responsibilityId: this.graph.homes.get(partner.path)!.id, partnerId: digestOf('partner', partner.path) }] : [];
    });
    const changes = moved.flatMap((left, i) => moved.slice(i + 1)
      .filter(right => right.responsibilityId !== left.responsibilityId && right.partnerId !== left.partnerId)
      .map((right): [Change, Change] => [left, right])).slice(0, PER_MODULE);
    return { ...this.blank(moduleId, moduleId, node.label), id: digestOf('question', 'module', moduleId),
      ask: 'What is this part of the project for, which layer is it in, and does it do unrelated jobs?',
      subject: { type: 'module', id: moduleId }, required: [first!], optional: rest, changes,
      owners: this.inventory.owners ? [...this.graph.ownerIds(moduleId).items] : null };
  }

  private ruleQuestion(key: string, found: Map<string, Candidate>): Question {
    const [ruleId, fromId] = key.split(' ') as [string, string];
    const owner = this.graph.nodes.get(ruleId)!;
    const patterns = this.inventory.owners!.find(o => o.id === owner.ownerIds.items[0])!.protectedPatterns;
    const [first, ...rest] = found.values();
    return { ...this.blank(ruleId, fromId, owner.label), id: digestOf('question', 'rule', ruleId, fromId),
      ask: 'Does this code do work that an approved job keeps to itself?', required: [first!], optional: rest,
      rule: { id: ruleId, meaning: clip(`${owner.label} is the only part that may do this: ${patterns.join(', ') || 'work kept out of these folders'}`, 512) } };
  }

  private async docQuestions(recordsDir: string): Promise<Question[]> {
    const questions: Question[] = [];
    for (const { path, link } of this.links) {
      const code = this.documented.get(path);
      const text = code && await readDoc(recordsDir, link.doc, link.hash);
      if (!code || !text) continue;
      const lines = text.split('\n');
      const startLine = lines.length - parseLivingDoc(link.doc, text).body.split('\n').length + link.line;
      const span = { startLine, startColumn: 1, endLine: startLine, endColumn: (lines[startLine - 1]?.length ?? 0) + 1 };
      const line = cut(lines, span);
      if (!line?.includes(link.raw) || Buffer.byteLength(line) > WITNESS_BYTES || !safePayload([line, link.doc], this.secrets)) continue;
      const id = digestOf('witness', link.doc, link.line, link.raw);
      const said: Witness = { ...span, id, source: 'livingDoc', path: link.doc, docHash: link.hash, moduleId: code.moduleId, edgeIds: [], concernIds: [], decision: null };
      questions.push({ ...this.blank(digestOf('document', link.doc), code.moduleId, link.responsibility ?? link.doc),
        id: digestOf('question', 'doc', link.doc, link.line, link.raw), ask: 'Does this written instruction still match the code?',
        required: [said, code], instruction: { id, contradicts: [code.id], meaning: clip(line, 512) } });
    }
    return questions;
  }

  /** The checks this map needs, in a stable order, and the notes for concerns that need none. */
  async plan(recordsDir: string) {
    const { graph } = this;
    const questions = new Map<string, Question>();
    const notes = new Map<string, string>();
    const settled = new Map<string, NonNullable<RangePlan['settled']>>();
    const areas: { id: string; kind: 'module' | 'concern' | 'doc'; candidateIds: string[] }[] = [];
    const add = (id: string, kind: 'module' | 'concern' | 'doc', found: Question[]) => {
      for (const q of found) questions.set(q.id, q);
      if (found.length) areas.push({ id, kind, candidateIds: found.map(q => q.id) });
    };
    const partners = changesOf(graph, this.inventory);
    for (const id of this.modules.keys()) add(id, 'module', [this.moduleQuestion(id, partners)]);
    const broken = groupBy([...this.rules], ([key]) => key.split(' ')[0]!);
    for (const concern of graph.concerns) {
      const { question, settled: end, note } = this.concernQuestion(concern);
      if (note) notes.set(concern.id, note);
      if (end) settled.set(concern.id, end);
      add(concern.id, 'concern', [...(question ? [question] : []), ...(broken.get(concern.id) ?? []).map(([key, found]) => this.ruleQuestion(key, found))]);
    }
    for (const q of await this.docQuestions(recordsDir)) add(q.anchorId, 'doc', [q]);
    // Merge entries that share a place before freezing the order.
    const labels = new Map([...graph.modules, ...graph.concerns].map(row => [row.id, row.label]));
    const frozen = freezeAreas(areas).map(({ id, candidateIds }) => ({ id, label: labels.get(id)!,
      ranges: pack(id, candidateIds.map(key => questions.get(key)!), settled.get(id) ?? null) }));
    return { notes, areas: frozen, ranges: frozen.reduce((sum, area) => sum + area.ranges.length, 0) };
  }

  /** Places left out of the review because they may hold a secret, said on the map instead of dropped silently. */
  *hiddenRecords(): Generator<RecordInput> {
    for (const [id, count] of this.hidden) yield { family: 'fact', refs: [{ type: 'module', id }], value: {
      id: digestOf('fact', 'hidden', id), group: 'gap', label: this.graph.nodes.get(id)!.label, ruleId: null, fromId: id, toId: null,
      reason: `${count} ${count === 1 ? 'place was' : 'places were'} too long or may contain a password or key, so the review does not include them.`,
      resolution: null, syntax: null, operation: null, ownerModuleId: null, actualTargetId: null, where: { items: [], total: 0, nextCursor: null } } };
  }
}

export async function readDoc(recordsDir: string, path: string, hash: string): Promise<string | null> {
  const bytes = await readFile(join(recordsDir, path)).catch(() => null);
  return bytes && createHash('sha256').update(bytes).digest('hex') === hash ? bytes.toString('utf8') : null;
}

function* parts(question: Question): Generator<Question> {
  if (question.optional.length <= PER_REQUEST) return yield question;
  for (let at = 0, part = 0; at < question.optional.length; at += PER_REQUEST, part++) {
    yield { ...question, id: digestOf(question.id, part), partial: true, optional: question.optional.slice(at, at + PER_REQUEST) };
  }
}

function pack(areaId: string, questions: Question[], settled: RangePlan['settled']) {
  const ranges: { id: string; plan: RangePlan }[] = [];
  let held: Question[] = [];
  let bytes = 0;
  const flush = () => {
    if (held.length) ranges.push({ id: digestOf('range', areaId, held.map(q => q.id)), plan: { questions: held, settled } });
    held = [];
    bytes = 0;
  };
  for (const question of questions.flatMap(q => [...parts(q)])) {
    const size = Buffer.byteLength(JSON.stringify(question));
    if (held.length && bytes + size > RANGE_BYTES) flush();
    held.push(question);
    bytes += size;
  }
  flush();
  return ranges;
}

type Plan = Awaited<ReturnType<Planner['plan']>>;
export function* planRecords({ areas }: Plan): Generator<RecordInput> {
  for (const { id, label, ranges } of areas) {
    const value: AuditArea = { id, label, state: 'pending', done: 0, total: ranges.length, reason: null };
    yield { family: 'area', value };
    for (const range of ranges) yield { family: 'range', scope: id, id: range.id, value: range.plan };
  }
}
