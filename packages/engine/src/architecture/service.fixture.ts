// Test-only: never imported by a program. The real service on a real repository and database, with only the model's side answered.
import type { AuditProgress } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { build } from 'esbuild';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, expect, vi } from 'vitest';
import { CAPTURED, mockRunner } from '../acp/fixture';
import * as dialects from '../dialects/registry';
import { commit, tempRepo } from '../git/fixture';
import { host, OPUS } from '../routing/fixture';
import { ArchitectureService, type ArchitectureServiceOptions } from './service';

export const owner = { actor: 'owner', trusted: true };

const FILES = {
  'core/ledger.ts': 'export function total() { return 1; }',
  'api/orders.ts': 'import { total } from "../core/ledger"; import * as store from "vault"; total(); store.save("order", 1);',
  'jobs/report.ts': 'import { total } from "../core/ledger"; import * as store from "vault"; total(); store.save("report", 2);',
};

type Place = { root: string; repo: string; clock: { now: number }; workerUrl: URL };

interface Project {
  dir: string;
  conn: ReturnType<typeof openProjectDatabase>;
  blobs: BlobStore;
  service: ArchitectureService;
  /** Another service on the same open database, as after an engine restart. */
  create(): ArchitectureService;
  close(): Promise<void>;
  progress(of?: ArchitectureService): AuditProgress;
  until(state: AuditProgress['state'], of?: ArchitectureService): Promise<void>;
  /** Turns the review on and returns the settings revision that a run must name. */
  enable(afterMilestone?: boolean): Promise<number>;
  run(rev: number): Promise<{ runId: string; state: AuditProgress['state']; joined: boolean }>;
  resume(): Promise<unknown>;
}

interface Fixture extends Project {
  root: string;
  repo: string;
  pin: string;
  /** A separate project database over the same commit. */
  beside(name: string, options?: Partial<ArchitectureServiceOptions>): Project;
  reopen(old: Pick<Project, 'dir' | 'close'>): Promise<Project>;
  advance(ms: number): void;
}

interface Bench {
  workerUrl: URL;
  cleanups: (() => Promise<void> | void)[];
  fixture(options?: Partial<ArchitectureServiceOptions>, files?: Record<string, string>): Fixture;
}

/** One project database and its service. `reopen` drops both and starts again from what is on disk. */
function open(place: Place, dir: string, options: Partial<ArchitectureServiceOptions>): Project {
  const { root, repo, clock, workerUrl } = place;
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const blobs = new BlobStore(join(dir, 'blobs'));
  const create = () => new ArchitectureService({
    conn, blobs, projectDir: dir, repoDir: repo, recordsDir: join(root, 'records'), readHost: async () => ({ rev: 0, rows: [] }), workerUrl,
    snapshots: () => ({ config: null, workflows: null, quota: null }),
    strictLease: async (work) => work({ leaseId: 'lease-1', budget: undefined, waitMs: 0, lost: new AbortController().signal }),
    now: () => clock.now, ...options,
  });
  const service = create();
  const close = async () => {
    await service.close();
    if (conn.db.isOpen) conn.db.close();
  };
  const progress = (of = service) => of.head().progress!;
  const until = (state: AuditProgress['state'], of = service) => vi.waitFor(() => expect(`${progress(of).state} ${progress(of).reason ?? ''}`).toMatch(state), { timeout: 10_000, interval: 10 });
  const enable = async (afterMilestone = false) => (await service.act({ op: 'configure', expectedRev: 0, enabled: true, afterMilestone }, owner)).head.configRev;
  const run = async (rev: number) => {
    const reply = await service.act({ op: 'run', expectedRev: rev }, owner);
    if (reply.op !== 'run') throw new Error('unexpected op');
    return reply.result;
  };
  const resume = () => service.act({ op: 'resume', runId: progress().runId, expectedRev: progress().rev }, owner);
  return { dir, conn, blobs, service, create, close, progress, until, enable, run, resume };
}

/** Registers the clean-up for one test file and returns the ways to open a project in it. */
export function auditBench(): Bench {
  const cleanups: Bench['cleanups'] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length) await cleanups.pop()!();
  });
  const bundle = mkdtempSync(join(tmpdir(), 'relay-arch-worker-'));
  const workerUrl = pathToFileURL(join(bundle, 'scan.mjs'));
  beforeAll(() => build({ entryPoints: ['packages/engine/src/architecture/scan-worker.ts'], outfile: join(bundle, 'scan.mjs'), bundle: true, platform: 'node', format: 'esm' }));
  afterAll(() => rmSync(bundle, { recursive: true, force: true }));

  function fixture(options: Partial<ArchitectureServiceOptions> = {}, files: Record<string, string> = FILES): Fixture {
    const { root, repo, cleanup } = tempRepo();
    cleanups.push(cleanup);
    const pin = commit(repo, files);
    const place: Place = { root, repo, clock: { now: 1_000_000 }, workerUrl };
    const at = (dir: string, use = options) => {
      mkdirSync(dir, { recursive: true });
      const project = open(place, dir, use);
      cleanups.push(project.close);
      return project;
    };
    const project = at(root);
    const beside = (name: string, use = options) => at(join(root, name), use);
    const reopen = async (old: Pick<Project, 'dir' | 'close'>) => {
      await old.close();
      return at(old.dir);
    };
    return { root, repo, pin, ...project, beside, reopen, advance: (ms: number) => { place.clock.now += ms; } };
  }
  return { workerUrl, cleanups, fixture };
}

type Text = { id: string; path: string; text: string };
export type Asked = { areaId: string; rangeId: string; questions: { id: string; label: string; owners?: string[];
  subject?: { type: string; id: string }; responsibilityId: string; anchorId: string;
  decisions: { witnessId: string; operationId: string; condition: string; outcome: string; delegateId: string | null }[];
  required: Text[]; operations: { id: string; spans: Text[] }[] }[] };

const WORDS = {
  'Duplicate logic': { title: 'Two parts save records differently', problem: 'Orders and reports are saved in different ways, so one can be lost.', howToFix: 'Move saving into one shared place.' },
  'No owner': { title: 'Nobody owns this work', problem: 'No approved job covers this work, so nobody keeps it correct.', howToFix: 'Choose one job to own it.' },
};

/** Answers each request the way a careful model would: two ways to do one thing, or work that nobody owns, is an issue. All else is clear. */
export function careful(prompt: string) {
  const { areaId, rangeId, questions } = JSON.parse(prompt) as Asked;
  return JSON.stringify({ areaId, rangeId, complete: true, results: questions.map(q => {
    const own = q.decisions.filter(d => !d.delegateId);
    const conflict = q.subject?.type === 'concern' && new Set(own.map(d => d.operationId)).size === 1 && new Set(own.map(d => d.outcome)).size > 1;
    const kinds: (keyof typeof WORDS)[] = [...(conflict ? ['Duplicate logic' as const] : []), ...(q.owners?.length === 0 && own.length ? ['No owner' as const] : [])];
    const witnessIds = [...q.required, ...q.operations].map(w => w.id);
    return { questionId: q.id, outcome: kinds.length ? 'issue' : 'clear', witnessIds, contraryIds: [], decisions: [],
      ...(q.subject && { annotation: q.subject.type === 'module' ? { subject: q.subject, label: 'Part', role: 'Does one job for the project.', layerId: 'core', witnessIds: [q.required[0]!.id] } : null }),
      claims: kinds.map(kind => ({ kind, responsibilityId: q.responsibilityId, anchorId: q.anchorId, witnessIds, contraryIds: [], ...WORDS[kind],
        verify: 'Save an order and a report and check both.', canonicalHome: 'Record saving',
        preserve: 'Keep both kinds of record.', counterEvidence: 'Both reach the same store.' })) };
  }) });
}

/** A reviewer that is allowed to run, answering through the real isolated session. */
export function reviewing(answer: (prompt: string) => string | Promise<never> = careful, sessionUpdate = 'agent_message_chunk') {
  const agentInfo = { name: '@agentclientprotocol/claude-agent-acp', title: 'Claude Agent', version: '0.113.0' };
  const availability = host([OPUS]);
  const subscriptions = availability.subscriptions.map(s => ({ ...s, launch: { ...s.launch, command: 'claude-agent-acp' } }));
  const claude = dialects.dialectFor('claude');
  vi.spyOn(dialects, 'dialectFor').mockReturnValue({ ...claude, isolatedNoTools: {
    command: 'claude-agent-acp', agentName: agentInfo.name, version: agentInfo.version, authKeys: [], meta: { disableBuiltInTools: true },
  } });
  const prompts: string[] = [];
  const options: Partial<ArchitectureServiceOptions> = {
    snapshots: () => ({ workflows: availability, quota: { subscriptions }, config: { settings: { leadDefault: OPUS, architectureModel: OPUS } } }),
    spawn: () => {
      const runner = mockRunner(12345, {
        notification: () => undefined,
        async request(method, params) {
          if (method === 'initialize') return { agentInfo };
          if (method === 'session/new') return { sessionId: 'private-thread', configOptions: [{ id: 'model', category: 'model' }] };
          if (method !== 'session/prompt') return {};
          const prompt = (params as { prompt: [{ text: string }] }).prompt[0].text;
          prompts.push(prompt);
          runner.peer.notify('session/update', { sessionId: 'private-thread', update: { sessionUpdate, content: { type: 'text', text: await answer(prompt) } } });
          return CAPTURED.claude.promptResult;
        },
      });
      return runner.child;
    },
  };
  return { options, prompts };
}
