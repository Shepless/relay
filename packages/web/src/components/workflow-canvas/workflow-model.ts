import { DEFAULT_STEP_IDLE_TIMEOUT_MS, isModelStepType, RESERVED_STEP_NAMES, type WorkflowDefinition, type WorkflowProblem, type WorkflowStep } from '@relay-v3/contract';

/**
 * The Workflows canvas's pure model: where every node of a workflow sits, what its problems say in plain English
 * with the quick fixes that clear them, which steps its kind may hold, and the edits of its one `steps` array.
 * Nothing here reads the DOM or the server, so the same draft always lays out and reads the same way.
 */

type FailurePolicy = WorkflowDefinition['onFailure'];
type StepProblem = Extract<WorkflowProblem, { readonly step: string }>;

// ── Layout ──────────────────────────────────────────────────────────────────────────────────────────────────────

type NodeKind = 'trigger' | 'step' | 'model' | 'pick' | 'escalation' | 'add';
type EdgeKind = 'spine' | 'stub' | 'sub' | 'fails' | 'changes-needed' | 're-test' | 'still-failing';

interface LayoutNode {
  readonly id: string;
  readonly kind: NodeKind;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** The step it is, or belongs to. */
  readonly step?: string;
  /** A model circle's index in its step's `models`. */
  readonly slot?: number;
  /** Drawn dashed: a disabled step, or Repair while failures go to the owner. */
  readonly dashed?: boolean;
  readonly label?: string;
}

interface LayoutEdge {
  readonly id: string;
  readonly kind: EdgeKind;
  readonly source: string;
  readonly target: string;
  readonly label?: string;
  readonly dashed?: boolean;
  /** Where its `+` inserts a step: an index in `steps`. */
  readonly insertAt?: number;
  /** What its × does: unplug a step, or remove one model slot. */
  readonly cut?: { readonly type: 'detach'; readonly step: string } | { readonly type: 'remove-slot'; readonly step: string; readonly slot: number };
}

const CENTRE_Y = 40;
const GAP = 44;
const TRIGGER = { column: 100, size: 80 };
const ADAPTER = { column: 112, size: 80 };
const CARD = { width: 204, height: 72 };
const CIRCLE = 56;
const CIRCLE_PITCH = 92;
const CIRCLE_DROP = 88;
const REPAIR_Y = 300;
const PILL = { gap: 84, width: 120, height: 28 };
const STUB = 58;
const ADD = 28;

const stepId = (step: WorkflowStep): string => `step:${step.step_name}`;
/** The width the model circles of a step span: one circle per model, or the one "pick" circle when it has none. */
const circlesSpan = (step: WorkflowStep): number => (Math.max(1, step.models.length) - 1) * CIRCLE_PITCH + CIRCLE;
const columnWidth = (step: WorkflowStep): number => (isModelStepType(step.step_type) ? Math.max(CARD.width, circlesSpan(step)) : ADAPTER.column);

/** A step's card, and for a model step its circles: each model (or one "pick" when it has none), centred under the card. */
function stepNodes(step: WorkflowStep, x: number, top: number, dashed: boolean): { nodes: LayoutNode[]; edges: LayoutEdge[] } {
  const id = stepId(step);
  const size = isModelStepType(step.step_type) ? CARD : { width: ADAPTER.size, height: ADAPTER.size };
  const column = columnWidth(step);
  const card: LayoutNode = { id, kind: 'step', x: isModelStepType(step.step_type) ? x + (column - size.width) / 2 : x, y: top, width: size.width, height: size.height, step: step.step_name, dashed, label: stepTitle(step.step_name) };
  if (!isModelStepType(step.step_type)) return { nodes: [card], edges: [] };
  const circleY = top + size.height / 2 + CIRCLE_DROP - CIRCLE / 2;
  const circle = (kind: NodeKind, index: number, slot?: number): LayoutNode => ({
    id: `${kind}:${step.step_name}${slot === undefined ? '' : `:${slot}`}`, kind, x: x + (column - circlesSpan(step)) / 2 + index * CIRCLE_PITCH, y: circleY, width: CIRCLE, height: CIRCLE, step: step.step_name, ...(slot === undefined ? {} : { slot }),
  });
  const circles = step.models.length === 0 ? [circle('pick', 0)] : step.models.map((_, slot) => circle('model', slot, slot));
  const edges = circles.map((node): LayoutEdge => ({
    id: `sub:${node.id}`, kind: 'sub', source: id, target: node.id, ...(node.slot === undefined ? {} : { cut: { type: 'remove-slot', step: step.step_name, slot: node.slot } }),
  }));
  return { nodes: [card, ...circles], edges };
}

const ESCALATION: Readonly<Record<FailurePolicy, string>> = { repair_then_replan: 'Replan with Lead', repair_only: 'Owner hold', pause_owner: 'Owner hold' };

/** Repair below the spine, under the last check before it (else the last spine step before it), with its failure edges and escalation pill. */
function repairNodes(workflow: WorkflowDefinition, repairAt: number, placed: ReadonlyMap<string, number>): { nodes: LayoutNode[]; edges: LayoutEdge[] } {
  const repair = workflow.steps[repairAt] as WorkflowStep;
  const before = workflow.steps.slice(0, repairAt);
  // A check placed after Repair in the array (before Merge, say) still is what fails into it.
  const anchor = before.findLast((step) => step.step_type === 'command') ?? workflow.steps.find(isChecksStep) ?? before.at(-1);
  const anchorId = anchor === undefined ? 'trigger' : stepId(anchor);
  const owner = workflow.onFailure === 'pause_owner';
  const own = stepNodes(repair, placed.get(anchorId) ?? 0, REPAIR_Y, owner || !repair.enabled);
  const card = own.nodes[0] as LayoutNode;
  const pill: LayoutNode = {
    id: 'escalation', kind: 'escalation', x: card.x + card.width + PILL.gap, y: card.y + (card.height - PILL.height) / 2, width: PILL.width, height: PILL.height, label: ESCALATION[workflow.onFailure],
  };
  const detach = { type: 'detach', step: repair.step_name } as const;
  const edges: LayoutEdge[] = owner
    ? [{ id: 'fails', kind: 'fails', source: anchorId, target: pill.id, label: 'fails' }]
    : [
        { id: 'fails', kind: 'fails', source: anchorId, target: card.id, label: 'fails', cut: detach },
        ...before.filter((step) => step.step_type === 'review').map((step): LayoutEdge => ({ id: `changes:${step.step_name}`, kind: 'changes-needed', source: stepId(step), target: card.id, label: 'changes needed', cut: detach })),
        { id: 're-test', kind: 're-test', source: card.id, target: anchorId, label: 're-test', cut: detach },
        { id: 'still-failing', kind: 'still-failing', source: card.id, target: pill.id, label: 'still failing' },
      ];
  return { nodes: [...own.nodes, pill], edges: [...own.edges, ...edges] };
}

/** Whether the spine ends in a `+` stub: always, except a non-empty Delivery that already ends with Merge. */
const hasTrailingStub = ({ kind, steps }: WorkflowDefinition): boolean => !(kind === 'delivery' && steps.at(-1)?.step_type === 'merge');

/**
 * Lays a workflow out left to right: the Trigger, then every step but Repair in array order on one centre line, each
 * model step's circles below it, Repair below the spine, and a trailing `+` stub. Deterministic: positions follow
 * from the steps alone.
 */
export function layoutWorkflow(workflow: WorkflowDefinition): { readonly nodes: readonly LayoutNode[]; readonly edges: readonly LayoutEdge[] } {
  const nodes: LayoutNode[] = [{ id: 'trigger', kind: 'trigger', x: 0, y: CENTRE_Y - TRIGGER.size / 2, width: TRIGGER.size, height: TRIGGER.size }];
  const edges: LayoutEdge[] = [];
  const placed = new Map<string, number>([['trigger', 0]]);
  let x = TRIGGER.column + GAP;
  let previous: { id: string; enabled: boolean } = { id: 'trigger', enabled: true };
  workflow.steps.forEach((step, index) => {
    if (step.step_type === 'repair') return;
    const height = isModelStepType(step.step_type) ? CARD.height : ADAPTER.size;
    const own = stepNodes(step, x, CENTRE_Y - height / 2, !step.enabled);
    nodes.push(...own.nodes);
    edges.push(...own.edges, {
      id: `spine:${stepId(step)}`, kind: 'spine', source: previous.id, target: stepId(step), insertAt: index, dashed: !previous.enabled || !step.enabled, cut: { type: 'detach', step: step.step_name },
    });
    placed.set(stepId(step), x);
    previous = { id: stepId(step), enabled: step.enabled };
    x += columnWidth(step) + GAP;
  });
  const repairAt = workflow.steps.findIndex((step) => step.step_type === 'repair');
  if (repairAt !== -1) {
    const repair = repairNodes(workflow, repairAt, placed);
    nodes.push(...repair.nodes);
    edges.push(...repair.edges);
  }
  if (hasTrailingStub(workflow)) {
    const right = nodes.filter((node) => node.y < CENTRE_Y && node.y + node.height > CENTRE_Y).reduce((edge, node) => Math.max(edge, node.x + node.width), 0);
    nodes.push({ id: 'add', kind: 'add', x: right + STUB, y: CENTRE_Y - ADD / 2, width: ADD, height: ADD, label: 'Add step' });
    edges.push({ id: 'stub', kind: 'stub', source: previous.id, target: 'add', insertAt: workflow.steps.length });
  }
  return { nodes, edges };
}

// ── Step palette ────────────────────────────────────────────────────────────────────────────────────────────────

type PaletteId = 'agent' | 'review' | 'repair' | 'check' | 'gate' | 'merge' | 'release_gate' | 'publish';

const MINUTE = 60_000;
export function parseLimitMinutes(text: string): number | null | undefined {
  if (text === '') return null;
  const ms = Number(text) * MINUTE;
  return /^\d+$/.test(text) && Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

export function stepLimits({ timeout_ms, idle_timeout_ms }: WorkflowStep): string {
  const duration = (ms: number) => ms < MINUTE ? '<1m' : `${Math.round(ms / MINUTE)}m`;
  const wall = timeout_ms === null ? '' : duration(timeout_ms);
  const idle = idle_timeout_ms === null ? '' : `${duration(idle_timeout_ms)} idle`;
  return [wall, idle].filter(Boolean).join(' · ') || 'No limit';
}

const modelStep = (step_name: string, step_type: 'agent' | 'review' | 'repair', retries: number): WorkflowStep =>
  ({ step_name, step_type, adapter: null, enabled: true, models: [], max_retries: retries, timeout_ms: null, idle_timeout_ms: DEFAULT_STEP_IDLE_TIMEOUT_MS });
const adapterStep = (step_name: string, step_type: 'command' | 'gate' | 'merge', adapter: string, retries: number, wall: number): WorkflowStep =>
  ({ step_name, step_type, adapter, enabled: true, models: [], max_retries: retries, timeout_ms: wall * MINUTE, idle_timeout_ms: null });

/** What each palette card adds, with the built-ins' own defaults. */
const PALETTE: Readonly<Record<PaletteId, WorkflowStep>> = {
  agent: modelStep('agent', 'agent', 1),
  review: modelStep('review', 'review', 1),
  repair: modelStep('repair', 'repair', 2),
  check: adapterStep('checks', 'command', 'project-check', 0, 20),
  gate: adapterStep('human_gate', 'gate', 'owner-gate', 0, 1440),
  merge: adapterStep('merge', 'merge', 'merge-queue', 3, 10),
  release_gate: adapterStep('release_gate', 'gate', 'release-gate', 0, 1440),
  publish: adapterStep('publish', 'command', 'release-publish', 1, 30),
};

/** Each palette card's title: the one name the palette, the `+` menu and add actions share. */
export const PALETTE_TITLE: Readonly<Record<PaletteId, string>> = {
  agent: 'AI step', review: 'Review', repair: 'Repair', check: 'Checks', gate: 'Human gate', merge: 'Merge', release_gate: 'Release gate', publish: 'Publish',
};

/** A step that runs the project's checks as its whole job. */
export const isChecksStep = (step: WorkflowStep): boolean => step.step_type === 'command' && step.adapter === 'project-check';

/** Which checks a Checks or Merge step runs, in a few words. */
export function checkSummary({ checkNames }: WorkflowStep): string {
  if (checkNames === undefined || checkNames.length === 0) return 'All checks';
  return checkNames.length === 1 ? checkNames[0] as string : `${checkNames.length} checks`;
}

const isPublish = (step: WorkflowStep): boolean => step.step_type === 'command' && step.adapter === 'release-publish';
const isReleaseGate = (step: WorkflowStep): boolean => step.step_type === 'gate' && step.adapter === 'release-gate';
const ALREADY = 'This workflow already has one';
const DELIVERY_ONLY = 'Delivery only';

const already = (steps: readonly WorkflowStep[], test: (step: WorkflowStep) => boolean): string | null => (steps.some(test) ? ALREADY : null);

/** Whether each card can be added to a workflow: `hidden` for its kind, else why it is dimmed, else null. */
const PALETTE_RULES: Readonly<Record<PaletteId, (workflow: WorkflowDefinition) => 'hidden' | string | null>> = {
  agent: () => null,
  review: ({ kind }) => (kind === 'release' ? 'hidden' : null),
  repair: ({ kind, steps }) => (kind === 'release' ? 'hidden' : kind === 'thinking' ? DELIVERY_ONLY : already(steps, (step) => step.step_type === 'repair')),
  check: () => null,
  gate: ({ kind }) => (kind === 'release' ? 'hidden' : null),
  merge: ({ kind, steps }) => (kind === 'release' ? 'hidden' : kind === 'thinking' ? DELIVERY_ONLY : already(steps, (step) => step.step_type === 'merge')),
  release_gate: ({ kind }) => (kind === 'release' ? null : 'hidden'),
  publish: ({ kind, steps }) => (kind === 'release' ? already(steps, isPublish) : 'hidden'),
};

/** The palette cards a workflow's kind shows, each available or dimmed with its reason: the one rule the palette and the `+` menu share. */
export function stepPalette(workflow: WorkflowDefinition): readonly { readonly id: PaletteId; readonly disabledReason: string | null }[] {
  return (Object.keys(PALETTE) as PaletteId[]).flatMap((id) => {
    const rule = PALETTE_RULES[id](workflow);
    return rule === 'hidden' ? [] : [{ id, disabledReason: rule }];
  });
}

// ── Edits of `steps` ────────────────────────────────────────────────────────────────────────────────────────────

/** `text` as a step name: lowercase letters and digits joined by `_`; empty when it holds neither. */
export function stepSlug(text: string): string {
  return text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/** A title as a workflow slug: `stepSlug`, never empty. */
export function slugify(title: string): string {
  const slug = stepSlug(title);
  return slug === '' ? 'workflow' : slug;
}

/** `base`, or `base_2`, `base_3`… : the first not already a step's name. */
function uniqueName(base: string, steps: readonly WorkflowStep[]): string {
  const taken = new Set(steps.map((step) => step.step_name));
  let name = base;
  for (let n = 2; taken.has(name); n += 1) name = `${base}_${n}`;
  return name;
}

/**
 * Where a one-click add lands: before a trailing Merge or Publish, else at the end; an agent step also before the
 * Release gate, which no agent step may follow.
 */
const defaultInsertAt = (steps: readonly WorkflowStep[], id: PaletteId): number => {
  const barrier = PALETTE[id].step_type === 'agent' ? steps.findIndex((step) => isReleaseGate(step) || isPublish(step)) : -1;
  if (barrier !== -1) return barrier;
  const last = steps.at(-1);
  return last !== undefined && (last.step_type === 'merge' || isPublish(last)) ? steps.length - 1 : steps.length;
};

/** `workflow` with a new `id` step at `at` (else where a one-click add lands), named uniquely. */
export function insertWorkflowStep(workflow: WorkflowDefinition, id: PaletteId, at = defaultInsertAt(workflow.steps, id)): WorkflowDefinition {
  const template = PALETTE[id];
  const step = { ...template, step_name: uniqueName(template.step_name, workflow.steps) };
  return { ...workflow, steps: [...workflow.steps.slice(0, at), step, ...workflow.steps.slice(at)] };
}

export function removeWorkflowStep(workflow: WorkflowDefinition, stepName: string): WorkflowDefinition {
  return { ...workflow, steps: workflow.steps.filter((step) => step.step_name !== stepName) };
}

const mapStep = (workflow: WorkflowDefinition, stepName: string, edit: (step: WorkflowStep) => WorkflowStep): WorkflowDefinition =>
  ({ ...workflow, steps: workflow.steps.map((step) => (step.step_name === stepName ? edit(step) : step)) });

/** Why `text` cannot name step `from` (it is saved as its slug), or null when it can: blank, reserved or another step's name. */
export function stepNameProblem(workflow: WorkflowDefinition, from: string, text: string): string | null {
  if (text.trim() === '') return 'Give this step a name';
  const name = stepSlug(text);
  if (name === '') return 'Use at least one letter or digit';
  if (name === from) return null;
  if ((RESERVED_STEP_NAMES as readonly string[]).includes(name)) return `“${name}” is reserved for Relay’s own recovery steps`;
  return workflow.steps.some((step) => step.step_name === name) ? `Another step is already named “${name}”` : null;
}

/** `workflow` with step `from` renamed to the slug of `text`; unchanged (the same object) when `stepNameProblem` refuses it or it is already named so. */
export function renameWorkflowStep(workflow: WorkflowDefinition, from: string, text: string): WorkflowDefinition {
  if (stepNameProblem(workflow, from, text) !== null) return workflow;
  const name = stepSlug(text);
  return name === from ? workflow : mapStep(workflow, from, (step) => ({ ...step, step_name: name }));
}

/**
 * `workflow` with step `stepName` swapped with its neighbour on the spine, earlier or later. Repair is off the spine
 * (drawn below it), so it neither moves nor counts as a neighbour; the same object when there is nowhere to move.
 */
export function moveWorkflowStep(workflow: WorkflowDefinition, stepName: string, direction: 'earlier' | 'later'): WorkflowDefinition {
  const { steps } = workflow;
  const at = steps.findIndex((step) => step.step_name === stepName);
  const step = steps[at];
  if (step === undefined || step.step_type === 'repair') return workflow;
  const delta = direction === 'earlier' ? -1 : 1;
  let to = at + delta;
  while (steps[to]?.step_type === 'repair') to += delta;
  const other = steps[to];
  if (other === undefined) return workflow;
  return { ...workflow, steps: steps.map((each, index) => (index === at ? other : index === to ? step : each)) };
}

/** `workflow` with one step's model moved from rank `from` to rank `to` (0-based), the rest keeping their order. */
export function reorderStepModels(workflow: WorkflowDefinition, stepName: string, from: number, to: number): WorkflowDefinition {
  return mapStep(workflow, stepName, (step) => {
    const moved = step.models[from];
    if (moved === undefined || to < 0 || to >= step.models.length) return step;
    const rest = step.models.filter((_, index) => index !== from);
    return { ...step, models: [...rest.slice(0, to), moved, ...rest.slice(to)] };
  });
}

/** A draft edit a quick fix makes. */
type WorkflowEdit =
  | { readonly type: 'enable'; readonly step: string }
  | { readonly type: 'add'; readonly id: PaletteId; readonly at: number }
  | { readonly type: 'move-to-end'; readonly step: string }
  | { readonly type: 'remove'; readonly step: string }
  /** The step enabled and moved to just before `before`. */
  | { readonly type: 'enable-before'; readonly step: string; readonly before: string }
  | { readonly type: 'on-failure'; readonly onFailure: FailurePolicy };

export function applyWorkflowEdit(workflow: WorkflowDefinition, edit: WorkflowEdit): WorkflowDefinition {
  switch (edit.type) {
    case 'enable': return mapStep(workflow, edit.step, (step) => ({ ...step, enabled: true }));
    case 'add': return insertWorkflowStep(workflow, edit.id, edit.at);
    case 'remove': return removeWorkflowStep(workflow, edit.step);
    case 'on-failure': return { ...workflow, onFailure: edit.onFailure };
    case 'move-to-end': {
      const step = workflow.steps.find((each) => each.step_name === edit.step);
      return step === undefined ? workflow : { ...workflow, steps: [...workflow.steps.filter((each) => each !== step), step] };
    }
    case 'enable-before': {
      const step = workflow.steps.find((each) => each.step_name === edit.step);
      const rest = workflow.steps.filter((each) => each !== step);
      const at = rest.findIndex((each) => each.step_name === edit.before);
      return step === undefined || at === -1 ? workflow : { ...workflow, steps: [...rest.slice(0, at), { ...step, enabled: true }, ...rest.slice(at)] };
    }
  }
}

// ── Problems in plain English ───────────────────────────────────────────────────────────────────────────────────

/** A button beside a notice: a draft edit, or opening the step whose field is wrong. */
type QuickFix = { readonly label: string } & ({ readonly edit: WorkflowEdit } | { readonly openStep: string });

interface WorkflowNotice {
  readonly text: string;
  readonly fixes: readonly QuickFix[];
}

/** `release_gate` as the owner reads it: `Release gate`. */
export const stepTitle = (name: string): string => {
  const words = name.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};
const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;

const POLICY_TITLE: Readonly<Record<FailurePolicy, string>> = { repair_then_replan: 'Repair → Replan', repair_only: 'Repair only', pause_owner: 'Pause for owner' };

/** A card's title as a step: `Review step`, though the AI step's title already says so. */
const addTitle = (id: PaletteId): string => (PALETTE_TITLE[id].endsWith(' step') ? PALETTE_TITLE[id] : `${PALETTE_TITLE[id]} step`);

/** Enable the first disabled step that passes `test`, else add `id` at `at` (else where a one-click add lands). */
function enableOrAdd(workflow: WorkflowDefinition, test: (step: WorkflowStep) => boolean, id: PaletteId, at = defaultInsertAt(workflow.steps, id)): QuickFix {
  const off = workflow.steps.find((step) => !step.enabled && test(step));
  if (off !== undefined) return { label: `Enable ${stepTitle(off.step_name)}`, edit: { type: 'enable', step: off.step_name } };
  return { label: `+ Add ${addTitle(id)}`, edit: { type: 'add', id, at } };
}

/**
 * What puts an enabled Release gate before the enabled Publish: the workflow's own gate enabled where it already sits
 * between the notes step and it, else moved (and enabled) to just before it, and only when it has none a new one there. Never a second gate.
 */
function releaseGateFix(workflow: WorkflowDefinition): QuickFix {
  const publishAt = workflow.steps.findIndex((step) => step.enabled && isPublish(step));
  const publish = workflow.steps[publishAt];
  const gates = workflow.steps.flatMap((step, index) => (isReleaseGate(step) ? [{ step, index }] : []));
  const notesAt = workflow.steps.findIndex((step) => step.enabled && step.step_type === 'agent');
  const before = gates.find(({ index }) => index < publishAt && index > notesAt);
  if (before !== undefined) return { label: `Enable ${stepTitle(before.step.step_name)}`, edit: { type: 'enable', step: before.step.step_name } };
  const after = gates[0];
  if (after !== undefined && publish !== undefined) {
    return { label: `Move ${stepTitle(after.step.step_name)} before Publish`, edit: { type: 'enable-before', step: after.step.step_name, before: publish.step_name } };
  }
  return { label: '+ Add Release gate step', edit: { type: 'add', id: 'release_gate', at: Math.max(0, publishAt) } };
}

/**
 * What puts the enabled notes (agent) steps before the Release gate and Publish: one running after them moved ahead,
 * else the workflow's own enabled or moved there, else a new one first.
 */
function releaseNotesFix(workflow: WorkflowDefinition): QuickFix {
  const target = workflow.steps.find((step) => step.enabled && (isReleaseGate(step) || isPublish(step)));
  const late = target === undefined ? undefined : workflow.steps.slice(workflow.steps.indexOf(target) + 1).find((step) => step.enabled && step.step_type === 'agent');
  const notes = late ?? workflow.steps.find((step) => step.step_type === 'agent');
  if (notes === undefined) return { label: `+ Add ${addTitle('agent')}`, edit: { type: 'add', id: 'agent', at: 0 } };
  if (target !== undefined && workflow.steps.indexOf(notes) > workflow.steps.indexOf(target)) {
    const to = isPublish(target) ? 'Publish' : stepTitle(target.step_name);
    return { label: `Move ${stepTitle(notes.step_name)} before ${to}`, edit: { type: 'enable-before', step: notes.step_name, before: target.step_name } };
  }
  return { label: `Enable ${stepTitle(notes.step_name)}`, edit: { type: 'enable', step: notes.step_name } };
}

const ofType = (type: WorkflowStep['step_type']) => (step: WorkflowStep) => step.step_type === type;
const isOwnerGate = (step: WorkflowStep): boolean => step.step_type === 'gate' && step.adapter === 'owner-gate';
const PAUSE_FIX: QuickFix = { label: 'Pause for owner instead', edit: { type: 'on-failure', onFailure: 'pause_owner' } };

/** One quick fix per step `test` finds, each removing it. */
const removeFixes = (workflow: WorkflowDefinition, test: (step: WorkflowStep) => boolean): readonly QuickFix[] =>
  workflow.steps.filter(test).map((step) => ({ label: `Remove ${stepTitle(step.step_name)}`, edit: { type: 'remove', step: step.step_name } }));
const plain = (text: string): WorkflowNotice => ({ text, fixes: [] });

type FixedStepCode = Exclude<StepProblem['code'], 'brief_too_long' | 'model_needed' | 'model_invalid'>;

/** Each step problem that carries no extra fields, in plain words. */
const STEP_WORDS: { readonly [C in FixedStepCode]: string } = {
  max_retries_invalid: 'Max retries must be a whole number, 0 or more',
  timeout_invalid: 'Time limit must be empty or a whole number of milliseconds above 0',
  idle_timeout_invalid: 'Idle limit must be empty or a whole number of milliseconds above 0',
  cap_invalid: 'Cap must be a number above 0',
  step_name_missing: 'Give this step a name',
  step_name_reserved: 'This name is reserved for Relay’s own recovery steps',
  step_type_unknown: 'This step’s type isn’t one Relay knows',
  adapter_missing: 'Choose what this step runs',
  adapter_forbidden: 'A model step runs models, not an adapter',
  models_forbidden: 'This step runs an adapter, not models',
  brief_forbidden: 'Only model steps take a brief',
  output_forbidden: 'Only model steps have an output',
  check_forbidden: 'Only a Merge step can check before merging',
  check_names_forbidden: 'Only a Checks or Merge step can pick checks by name',
  check_names_invalid: 'Picked check names must be valid and listed once each; pick none to run all checks',
  brief_blank: 'The brief can’t be blank',
  output_unknown: 'This output isn’t one Relay knows',
  output_review_verdict: 'A Review step’s output is its verdict',
  output_verdict_only_review: 'Only a Review step gives a verdict',
  output_repair_code: 'A Repair step only outputs code',
  output_code_worktree: 'Code output needs a worktree, which this workflow doesn’t build in',
  output_release_report: 'A Release step’s output is a report or none',
  models_repeat: 'The same model is listed twice',
  parallel_models_invalid: 'Parallel models is 1, 2 or 3, and above 1 only on a Review step or a Thinking step that outputs a report, slices or nothing',
};

/** One step's problem in plain words, read from the problem's typed fields. */
function stepWords(problem: StepProblem): string {
  switch (problem.code) {
    case 'brief_too_long': return `The brief must be at most ${problem.max.toLocaleString('en-US')} characters`;
    case 'model_needed': return `Model ${problem.index + 1} needs a model`;
    case 'model_invalid': return `Model ${problem.index + 1}: ${problem.detail}`;
    default: return STEP_WORDS[problem.code];
  }
}

function stepNotice(problem: StepProblem): WorkflowNotice {
  const text = `Step "${stepTitle(problem.step)}": ${sentence(stepWords(problem))}`;
  return { text, fixes: problem.step === '' ? [] : [{ label: 'Open step', openStep: problem.step }] };
}

type WholeProblem = Exclude<WorkflowProblem, StepProblem>;
type FixedWholeCode = Exclude<WholeProblem['code'], 'repair_required'>;
const fromMessage = (_: WorkflowDefinition, problem: WholeProblem): WorkflowNotice => plain(sentence(problem.message));

/** Each whole-workflow problem but `repair_required` as a notice for this draft, with the quick fixes that clear it. */
const WHOLE_NOTICES: { readonly [C in FixedWholeCode]: (workflow: WorkflowDefinition, problem: WholeProblem) => WorkflowNotice } = {
  no_enabled_step: (workflow) => ({ text: 'This workflow needs at least one active step before saving.', fixes: [enableOrAdd(workflow, () => true, 'agent')] }),
  delivery_needs_merge: (workflow) => ({ text: 'Delivery workflows must end with an enabled Merge step.', fixes: [enableOrAdd(workflow, ofType('merge'), 'merge', workflow.steps.length)] }),
  merge_not_last: (workflow) => {
    const merge = workflow.steps.find(ofType('merge'));
    return { text: 'Merge must be the last step of a Delivery workflow.', fixes: merge === undefined ? [] : [{ label: 'Move Merge to the end', edit: { type: 'move-to-end', step: merge.step_name } }] };
  },
  non_delivery_repair_policy: () => ({ text: 'Only Delivery workflows can repair or replan a failure.', fixes: [PAUSE_FIX] }),
  non_delivery_repair_step: (workflow) => ({ text: 'Only Delivery workflows can have a Repair step.', fixes: removeFixes(workflow, ofType('repair')) }),
  thinking_release_gate: (workflow) => ({ text: 'Thinking workflows can’t use a Release gate.', fixes: removeFixes(workflow, isReleaseGate) }),
  release_review_step: (workflow) => ({ text: 'Release workflows can’t run a Review step.', fixes: removeFixes(workflow, ofType('review')) }),
  release_human_gate: (workflow) => ({ text: 'Release workflows use a Release gate, not a Human gate.', fixes: removeFixes(workflow, isOwnerGate) }),
  release_notes_step: (workflow) => ({ text: 'An enabled release notes step must come before the Release gate and Publish, with no agent step after them.', fixes: [releaseNotesFix(workflow)] }),
  release_publish_count: (workflow) => {
    const published = workflow.steps.some((step) => step.enabled && isPublish(step));
    return { text: 'Release workflows need exactly one enabled Publish step.', fixes: published ? [] : [enableOrAdd(workflow, isPublish, 'publish', workflow.steps.length)] };
  },
  release_gate_order: (workflow) => ({ text: 'An enabled Release gate must come before Publish.', fixes: [releaseGateFix(workflow)] }),
  duplicate_step_names: () => plain('Every step needs its own name.'),
  multiple_repair_steps: () => plain('A workflow can have only one Repair step.'),
  title_missing: () => plain('This workflow needs a title.'),
  delivery_needs_worktree: () => plain('Delivery workflows build in a worktree.'),
  delivery_release_step: () => plain('Delivery workflows can’t publish or gate a release.'),
  delivery_command_step: (workflow) => ({ text: 'Delivery workflows can only run project checks as a separate step.', fixes: removeFixes(workflow, (step) => step.step_type === 'command' && !isChecksStep(step)) }),
  thinking_merges_or_publishes: () => plain('Thinking workflows never merge or publish.'),
  release_worktree: () => plain('Release workflows run on the main checkout, not a worktree.'),
  release_merges: () => plain('Release workflows never merge.'),
  slug_invalid: fromMessage,
  kind_unknown: fromMessage,
  on_failure_unknown: fromMessage,
};

/** One typed problem as a notice for this draft, with the quick fixes that clear it. */
function noticeOf(workflow: WorkflowDefinition, problem: WorkflowProblem): WorkflowNotice {
  if ('step' in problem) return stepNotice(problem);
  if (problem.code !== 'repair_required') return WHOLE_NOTICES[problem.code](workflow, problem);
  return {
    text: `${POLICY_TITLE[problem.policy]} requires an enabled Repair step.`,
    fixes: workflow.kind === 'delivery' ? [enableOrAdd(workflow, ofType('repair'), 'repair'), PAUSE_FIX] : [PAUSE_FIX],
  };
}

/** `workflowProblemDetails(workflow)` as plain-English notices, each with the quick fixes that clear it. */
export function formatWorkflowProblems(workflow: WorkflowDefinition, problems: readonly WorkflowProblem[]): readonly WorkflowNotice[] {
  return problems.map((problem) => noticeOf(workflow, problem));
}
