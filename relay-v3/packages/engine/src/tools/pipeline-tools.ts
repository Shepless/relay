// Lead's tools over the pipeline and the project's set-up: building, stopping, reverting, putting back, moving and
// retrying slices (through the coordinator's own procedures, as the Work screen does), investigations, the project
// check run on a slice's copy or the repository, house rules, the release recipe, set-up items, and chats and their
// needs (through the chat procedures). Each answers through the procedure or table that already owns its data.
import { isId, type EngineToServer, type Id, type MilestoneId, type RpcHandlerMap, type RpcInput, type SessionId, type SliceId } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { loadPacks } from '../knowledge/packs';
import { runGit } from '../git/git';
import { settingsHandlers } from '../views/settings-handlers';
import type { ToolHandler } from './server';

export type Args = Readonly<Record<string, unknown>>;
/** One call the engine may make of its host (`host.call`), answered by the host's own procedure. */
export type HostCall = (call: Extract<EngineToServer, { type: 'host.call' }>['call']) => Promise<unknown>;

type PipelineProcedures = Pick<RpcHandlerMap, 'pipeline.build' | 'pipeline.stop' | 'pipeline.retry' | 'pipeline.putBack' | 'pipeline.revert'>;
type ChatProcedures = Pick<RpcHandlerMap, 'chat.list' | 'chat.transcript' | 'chat.inbox' | 'chat.open' | 'chat.send' | 'chat.end' | 'chat.update'>;

interface PipelineToolPlaces {
  readonly conn: SqlConnection;
  /** The project's repository: where the check runs on the project as it is. */
  readonly repoDir: string;
  readonly knowledgeDir: string;
  readonly pipeline: PipelineProcedures;
  readonly chats: ChatProcedures;
  readonly host: HostCall;
  readonly now?: () => number;
}

export function text(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} must be a non-empty string`);
  return value;
}

export const optionalText = (args: Args, key: string): string | undefined => (args[key] === undefined ? undefined : text(args, key));

type IdKind = Parameters<typeof isId>[0];

/** `args[key]` as a canonical id of `kind`, or undefined when absent. */
export function optionalId<K extends IdKind>(args: Args, key: string, kind: K): Id<K> | undefined {
  const value = optionalText(args, key);
  if (value !== undefined && !isId(kind, value)) throw new Error(`${key} must be a ${kind} id`);
  return value as Id<K> | undefined;
}

/** `args[key]` as a canonical id of `kind`; throws when absent. */
export function idOf<K extends IdKind>(args: Args, key: string, kind: K): Id<K> {
  const value = optionalId(args, key, kind);
  if (value === undefined) throw new Error(`${key} is needed`);
  return value;
}

/** Exactly one of a slice and a milestone, as the tools aimed at either take them. */
function sliceOrMilestone(args: Args): { sliceId: SliceId } | { milestoneId: MilestoneId } {
  const sliceId = optionalId(args, 'sliceId', 'slice');
  const milestoneId = optionalId(args, 'milestoneId', 'milestone');
  if ((sliceId === undefined) === (milestoneId === undefined)) throw new Error('give either sliceId or milestoneId');
  return sliceId !== undefined ? { sliceId } : { milestoneId: milestoneId as MilestoneId };
}

/** How much of a check's output is kept to say why it failed. */
const OUTPUT_TAIL = 4_000;

/** How one run of the project check ended: its exit, its output's tail, and how long it took. */
export interface CheckResult {
  readonly passed: boolean;
  readonly output: string;
  readonly durationMs: number;
}

/** Runs `command` through the shell in `cwd`; `signal` kills it. Resolves however it exits. */
export function runCheck(command: string, cwd: string, signal?: AbortSignal): Promise<CheckResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let output = '';
    const keep = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-OUTPUT_TAIL);
    };
    const child = spawn('sh', ['-c', command], { cwd, signal, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const end = (passed: boolean, why = ''): void => resolve({ passed, output: `${output}${why}`.slice(-OUTPUT_TAIL), durationMs: Date.now() - started });
    child.once('error', (error) => end(false, `\n${error.message}`));
    child.once('close', (code) => end(code === 0));
  });
}

const CHECK_COMMAND = 'SELECT check_command AS command FROM project_settings WHERE id = 1';
const RECORD_CHECK = `INSERT INTO check_runs (slice_id, command, outcome, duration_ms, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id`;

/** The project's check command; throws when none is set. */
export function checkCommand(conn: SqlConnection): string {
  const command = (conn.prepare(CHECK_COMMAND).get() as { command: string | null }).command;
  if (command === null || command.trim() === '') throw new Error('The project has no check command: set it with project_setup (fix check)');
  return command;
}

/** Writes one check run (for `sliceId`, or the project) and returns its id. */
export function recordCheck(conn: SqlConnection, sliceId: string | null, command: string, result: CheckResult, at: number): number {
  return conn.transaction(() => {
    const { id } = conn.prepare(RECORD_CHECK).get(sliceId, command, result.passed ? 'passed' : 'failed', result.durationMs, at) as { id: number };
    conn.changed('check_runs', id);
    return id;
  });
}

const UPSERT_BASELINE = `INSERT INTO baselines (commit_id, check_run_id, outcome, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (commit_id) DO UPDATE SET check_run_id = excluded.check_run_id, outcome = excluded.outcome, created_at = excluded.created_at
  RETURNING id`;
/** Each slice's live build copy, from its latest run: one slice's, or every slice of a milestone. */
const COPY_OF = `SELECT s.id AS sliceId, (SELECT w.path FROM runs AS r JOIN worktrees AS w ON w.run_id = r.id
    WHERE r.slice_id = s.id AND w.kind = 'build' AND w.removed_at IS NULL ORDER BY r.created_at DESC LIMIT 1) AS path
  FROM slices AS s`;
const SLICE_COPY = `${COPY_OF} WHERE s.id = ?`;
const MILESTONE_COPIES = `${COPY_OF} WHERE s.milestone_id = ? ORDER BY s.position`;

/** Where `tests_run` runs: each slice's live copy, else (merged, or never built) the repository it lands in. */
function checkPlaces(conn: SqlConnection, repoDir: string, args: Args): { sliceId: string | null; cwd: string }[] {
  if (args.sliceId === undefined && args.milestoneId === undefined) return [{ sliceId: null, cwd: repoDir }];
  const target = sliceOrMilestone(args);
  const rows = ('sliceId' in target ? conn.prepare(SLICE_COPY).all(target.sliceId) : conn.prepare(MILESTONE_COPIES).all(target.milestoneId)) as
    { sliceId: string; path: string | null }[];
  if (rows.length === 0) throw new Error('sliceId' in target ? `No slice ${target.sliceId}` : `No slices in milestone ${target.milestoneId}`);
  const copies = rows.filter((row) => row.path !== null).map((row) => ({ sliceId: row.sliceId, cwd: row.path as string }));
  return copies.length > 0 ? copies : [{ sliceId: 'sliceId' in target ? target.sliceId : null, cwd: repoDir }];
}

const NEXT_INVESTIGATION = 'SELECT coalesce(max(n), 0) + 1 AS n FROM investigations WHERE milestone_id = ?';
const ADD_INVESTIGATION = `INSERT INTO investigations (id, milestone_id, n, question, mode, created_at) VALUES (?, ?, ?, ?, ?, ?)`;
const ANSWER_INVESTIGATION = `UPDATE investigations SET answer = coalesce(?, answer), short_answer = coalesce(?, short_answer),
    report_path = coalesce(?, report_path), answered_at = CASE WHEN ? IS NULL THEN answered_at ELSE ? END
  WHERE id = ? AND milestone_id = ?`;

const SLICE_PLACE = 'SELECT milestone_id AS milestoneId, position, revision FROM slices WHERE id = ?';
const LAST_POSITION = 'SELECT coalesce(max(position), 0) AS n FROM slices WHERE milestone_id = ?';
/** Makes room after `position` in a milestone: one statement, whatever its size. */
const SHIFT = 'UPDATE slices SET position = position + 1, updated_at = ? WHERE milestone_id = ? AND position > ? AND id <> ? RETURNING id';
const MOVE = 'UPDATE slices SET milestone_id = ?, position = ?, revision = revision + 1, updated_at = ? WHERE id = ?';
const MILESTONE = 'SELECT 1 FROM milestones WHERE id = ?';
const SLICE_STATE = 'SELECT state FROM slices WHERE id = ?';

const SETUP_CONSENTS = "SELECT key, value FROM standing_consents WHERE key >= 'setup:' AND key < 'setup;'";
const SAVE_CONSENT = `INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
const FORGET_CONSENT = 'DELETE FROM standing_consents WHERE key = ?';
const SETUP_ITEMS = { check: 'The project check', release: 'How the project is released', rules: 'House rules', knowledge: 'Knowledge topics' } as const;
type SetupId = keyof typeof SETUP_ITEMS;

export function pipelineTools(places: PipelineToolPlaces): Record<string, ToolHandler> {
  const { conn, repoDir, pipeline, chats, host } = places;
  const now = places.now ?? Date.now;
  const settings = settingsHandlers(conn, repoDir);

  const testsRun: ToolHandler = async (args) => {
    const command = checkCommand(conn);
    const results = [];
    for (const { sliceId, cwd } of checkPlaces(conn, repoDir, args)) {
      const result = await runCheck(command, cwd);
      const checkRunId = recordCheck(conn, sliceId, command, result, now());
      if (cwd === repoDir) await keepBaseline(checkRunId, result.passed);
      results.push({ sliceId, where: cwd === repoDir ? 'project' : 'copy', passed: result.passed, durationMs: result.durationMs, output: result.output });
    }
    return { command, results };
  };
  /** The check's outcome on the repository's `HEAD`, kept as that commit's baseline. */
  const keepBaseline = async (checkRunId: number, passed: boolean): Promise<void> => {
    const commit = (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim();
    conn.transaction(() => {
      const { id } = conn.prepare(UPSERT_BASELINE).get(commit, checkRunId, passed ? 'passed' : 'failed', now()) as { id: number };
      conn.changed('baselines', id);
    });
  };

  const investigationSave: ToolHandler = (args) => {
    const milestoneId = idOf(args, 'milestoneId', 'milestone');
    const existing = optionalText(args, 'investigationId');
    const answer = optionalText(args, 'answer') ?? null;
    if (existing === undefined) {
      const mode = optionalText(args, 'mode') ?? 'look';
      const task = optionalText(args, 'task');
      const question = `${text(args, 'question')}${task === undefined ? '' : `\n\nTask: ${task}`}`;
      return conn.transaction(() => {
        if (conn.prepare(MILESTONE).get(milestoneId) === undefined) throw new Error(`No milestone ${milestoneId}`);
        const investigationId = randomUUID();
        const { n } = conn.prepare(NEXT_INVESTIGATION).get(milestoneId) as { n: number };
        conn.prepare(ADD_INVESTIGATION).run(investigationId, milestoneId, n, question, mode, now());
        conn.changed('investigations', investigationId);
        return { investigationId, n };
      });
    }
    const at = answer === null ? null : now();
    return conn.transaction(() => {
      const changed = conn.prepare(ANSWER_INVESTIGATION)
        .run(answer, optionalText(args, 'shortAnswer') ?? null, optionalText(args, 'report') ?? null, at, at, existing, milestoneId).changes;
      if (Number(changed) === 0) throw new Error(`Milestone ${milestoneId} has no investigation ${existing}`);
      conn.changed('investigations', existing);
      return { investigationId: existing, answered: answer !== null };
    });
  };

  /** Moves a slice into milestone `to`, after slice `after` or last, making room in one statement. */
  const sliceMove: ToolHandler = (args) => {
    const sliceId = idOf(args, 'sliceId', 'slice');
    const to = idOf(args, 'to', 'milestone');
    const after = optionalId(args, 'after', 'slice');
    return conn.transaction(() => {
      const slice = conn.prepare(SLICE_PLACE).get(sliceId) as { milestoneId: string } | undefined;
      if (!slice) throw new Error(`No slice ${sliceId}`);
      if (conn.prepare(MILESTONE).get(to) === undefined) throw new Error(`No milestone ${to}`);
      const anchor = after === undefined ? undefined : conn.prepare(SLICE_PLACE).get(after) as { milestoneId: string; position: number } | undefined;
      if (after !== undefined && anchor?.milestoneId !== to) throw new Error(`Slice ${after} is not in milestone ${to}`);
      const position = anchor === undefined ? (conn.prepare(LAST_POSITION).get(to) as { n: number }).n + 1 : anchor.position + 1;
      const at = now();
      if (anchor !== undefined) for (const { id } of conn.prepare(SHIFT).all(at, to, anchor.position, sliceId) as { id: string }[]) conn.changed('slices', id);
      conn.prepare(MOVE).run(to, position, at, sliceId);
      conn.changed('slices', sliceId);
      for (const milestoneId of new Set([slice.milestoneId, to])) conn.changed('milestones', milestoneId);
      return { sliceId, milestoneId: to, position };
    });
  };

  const houseRules: ToolHandler = async (args) => {
    const scope = text(args, 'scope');
    const read = async (): Promise<string> =>
      scope === 'app' ? ((await host({ name: 'host.appRules', input: { op: 'get' } })) as { content: string }).content : (await settings['roadmap.rules']({ op: 'get' })).content;
    const write = async (content: string): Promise<string> =>
      scope === 'app' ? ((await host({ name: 'host.appRules', input: { op: 'set', content } })) as { content: string }).content : (await settings['roadmap.rules']({ op: 'set', content })).content;
    const replaced = optionalText(args, 'text');
    const note = optionalText(args, 'note');
    if (replaced === undefined && note === undefined) return { scope, content: await read() };
    const base = replaced ?? (await read());
    return { scope, content: await write(note === undefined ? base : `${base.trimEnd()}${base.trim() === '' ? '' : '\n'}- ${note.trim()}\n`) };
  };

  const releaseRecipeSave: ToolHandler = async (args) => {
    const how = text(args, 'how');
    if (how === 'found') return settings['release.recipe']({ op: 'get' });
    const dockerfile = optionalText(args, 'dockerfile');
    const recipes: Record<string, () => RpcInput<'release.recipe'> & { op: 'save' }> = {
      none: () => ({ op: 'save', recipe: { kind: 'none' } }),
      tag: () => ({ op: 'save', recipe: { kind: 'tag' } }),
      command: () => ({ op: 'save', recipe: { kind: 'command', command: text(args, 'command') } }),
      registry: () => ({
        op: 'save', recipe: { kind: 'registry', registry: text(args, 'registry'), image: text(args, 'image'), ...(dockerfile === undefined ? {} : { dockerfile }) },
      }),
    };
    const recipe = recipes[how];
    if (!recipe) throw new Error(`how must be one of found, ${Object.keys(recipes).join(', ')}`);
    return settings['release.recipe'](recipe());
  };

  /** Each set-up item, whether it is done, and what the owner said of it (`setup:<id>` in `standing_consents`). */
  const setupItems = async () => {
    const said = new Map((conn.prepare(SETUP_CONSENTS).all() as { key: string; value: string }[]).map((row) => [row.key.slice('setup:'.length), JSON.parse(row.value) as { state?: string; note?: string }]));
    const done: Record<SetupId, boolean> = {
      check: (await settings['pipeline.tests']({ op: 'get' })).command !== null,
      release: (await settings['release.recipe']({ op: 'get' })).recipe.kind !== 'none',
      rules: (await settings['roadmap.rules']({ op: 'get' })).content.trim() !== '',
      knowledge: loadPacks(places.knowledgeDir).packs.length > 0,
    };
    return (Object.keys(SETUP_ITEMS) as SetupId[]).map((id) => ({ id, title: SETUP_ITEMS[id], done: done[id], state: said.get(id)?.state ?? null, note: said.get(id)?.note ?? null }));
  };
  const fixes: Record<SetupId, (value: string) => Promise<unknown>> = {
    check: (command) => settings['pipeline.tests']({ op: 'set', command }),
    rules: (content) => settings['roadmap.rules']({ op: 'set', content }),
    release: (command) => settings['release.recipe']({ op: 'save', recipe: command === 'tag' ? { kind: 'tag' } : { kind: 'command', command } }),
    knowledge: () => Promise.reject(new Error('Add a knowledge topic with topic_save')),
  };
  const projectSetup: ToolHandler = async (args) => {
    const action = text(args, 'do');
    if (action === 'list') return { items: await setupItems() };
    const id = text(args, 'id');
    if (!Object.hasOwn(SETUP_ITEMS, id)) throw new Error(`id must be one of ${Object.keys(SETUP_ITEMS).join(', ')}`);
    const key = `setup:${id}`;
    if (action === 'fix') await fixes[id as SetupId](text(args, 'value'));
    else if (action === 'forget') conn.transaction(() => (conn.prepare(FORGET_CONSENT).run(key), conn.changed('standing_consents', key)));
    else {
      const consent = action === 'note' ? { note: text(args, 'value') } : { state: action === 'hide' ? 'hidden' : 'not_now' };
      const row = conn.prepare('SELECT value FROM standing_consents WHERE key = ?').get(key) as { value: string } | undefined;
      const value = JSON.stringify({ ...(row ? JSON.parse(row.value) as object : {}), ...consent });
      conn.transaction(() => (conn.prepare(SAVE_CONSENT).run(key, SETUP_ITEMS[id as SetupId], value, now()), conn.changed('standing_consents', key)));
    }
    return { items: await setupItems() };
  };

  return {
    slice_build: (args) => {
      const target = sliceOrMilestone(args);
      return 'sliceId' in target
        ? pipeline['pipeline.build']({ target: 'slice', sliceId: target.sliceId, ...(args.whenReady === true ? { whenReady: true } : {}) })
        : pipeline['pipeline.build']({ target: 'ready', milestoneId: target.milestoneId });
    },
    /** A slice still waiting in the queue is taken out of it; one being built is stopped. */
    slice_stop: (args) => {
      const sliceId = idOf(args, 'sliceId', 'slice');
      const queued = (conn.prepare(SLICE_STATE).get(sliceId) as { state: string } | undefined)?.state === 'queued';
      return pipeline['pipeline.stop']({ target: 'slice', sliceId, ...(queued ? { unqueue: true } : {}) });
    },
    slice_revert: (args) => pipeline['pipeline.revert']({ sliceId: idOf(args, 'sliceId', 'slice') }),
    slice_mark: (args) => pipeline['pipeline.putBack']({ sliceId: idOf(args, 'sliceId', 'slice'), reason: text(args, 'reason') }),
    try_again: (args) => {
      const target = sliceOrMilestone(args);
      return pipeline['pipeline.retry']('sliceId' in target ? { target: 'slice', sliceId: target.sliceId } : { target: 'milestone', milestoneId: target.milestoneId });
    },
    slice_move: sliceMove,
    investigation_save: investigationSave,
    tests_run: testsRun,
    house_rules: houseRules,
    release_recipe_save: releaseRecipeSave,
    project_setup: projectSetup,
    chat_manage: chatManage(chats, pipeline),
    needs_dismiss: async (args) => {
      const chat = text(args, 'chat');
      const question = optionalText(args, 'question');
      const { needs } = await chats['chat.inbox']({ op: 'list' });
      const dismissed = needs.filter((need) => need.sessionId === chat && (question === undefined || need.title.includes(question)));
      for (const need of dismissed) await chats['chat.inbox']({ op: 'dismiss', needId: need.id });
      return { dismissed: dismissed.length };
    },
  };
}

type ChatAct = (sessionId: SessionId, args: Args) => Promise<unknown>;

/** `chat_manage`: one act per `do`, each one chat procedure, on every chat named in `chats`. */
function chatManage(chats: ChatProcedures, pipeline: PipelineProcedures): ToolHandler {
  const sessionId = (value: string): SessionId => {
    if (!isId('session', value)) throw new Error(`${value} is not a chat id`);
    return value;
  };
  const update = (input: (id: SessionId, args: Args) => RpcInput<'chat.update'>): ChatAct => (id, args) => chats['chat.update'](input(id, args));
  const resume = (mode: 'resume' | 'continue' | 'fresh'): ChatAct => (id) => chats['chat.open']({ kind: 'resume', sessionId: id, mode });
  const acts: Record<string, ChatAct> = {
    read: (id) => chats['chat.transcript']({ sessionId: id }),
    stop: (id) => chats['chat.end']({ how: 'stop', sessionId: id }),
    close: (id) => chats['chat.end']({ how: 'close', sessionId: id }),
    steer: (id, args) => chats['chat.send']({ kind: 'steer', sessionId: id, text: text(args, 'text') }),
    tell: (id, args) => chats['chat.send']({ kind: 'message', sessionId: id, text: text(args, 'text') }),
    fresh: resume('fresh'),
    resume: resume('resume'),
    continue: resume('continue'),
    move: update((id, args) => ({ set: 'move', sessionId: id, runner: text(args, 'runner'), ...(args.model === undefined ? {} : { model: text(args, 'model') }) })),
    option: update((id, args) => ({ set: 'option', sessionId: id, key: text(args, 'option'), value: text(args, 'value') })),
    title: update((id, args) => ({ set: 'title', sessionId: id, title: text(args, 'text') })),
    done: update((id) => ({ set: 'done', sessionId: id, done: true })),
    reopen: update((id) => ({ set: 'done', sessionId: id, done: false })),
  };
  return async (args) => {
    const action = text(args, 'do');
    if (action === 'list') return chats['chat.list']({});
    if (action === 'stop_run') return pipeline['pipeline.stop']({ target: 'run', runId: idOf(args, 'run', 'run') });
    const named = Array.isArray(args.chats) ? (args.chats as string[]).map(sessionId) : [];
    if (named.length === 0) throw new Error(`chat_manage ${action} needs the chats it acts on`);
    if (action === 'delete') return chats['chat.end']({ how: 'delete', sessionIds: named });
    const act = acts[action];
    if (!act) throw new Error(`chat_manage cannot ${action}: a chat's own changes are kept or undone from its copy on the Work screen`);
    const results = [];
    for (const id of named) results.push({ chat: id, result: await act(id, args) });
    return { results };
  };
}
