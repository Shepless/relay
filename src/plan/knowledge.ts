import { settings } from '../host/settings';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Runtime } from '../runtime/Runtime';
import type { KnowledgeMap, TopicEdit, TopicLink } from '../shared/contracts/knowledge';
import { areaOwners, projectAreas, watchKnowledge } from '../team/AgentKnowledge';
import { createArea, setEveryone } from '../team/Knowledge';
import { checkArea, checkSources, verifiedDate, type HealthIssue } from '../team/KnowledgeHealth';
import { getAgentConfigs } from '../config/AgentConfig';
import { runnerKindOfCommand } from '../runtime/acp/dialects';
import { planFor, type Flag } from '../team/KnowledgeUpkeep';
import { addTopicFile, saveTopicSettings, topicFileRows, topicSettings } from '../team/TopicEdit';
import { resolveTopicLinks } from '../team/TopicLinks';
import { log } from '../utils/Logger';
import { recordsRoot } from '../runtime/records';
import { watchFolder, type HostEnv } from './hostEnv';
import { deepWanted, upkeepStarted, runsOnText, taskOf, topicsIn, upkeepFinished, upkeepRunsOn, upkeepSettings } from '../host/knowledgeUpkeep';

const DAY = 24 * 60 * 60 * 1000;
const STORE_KEY = 'relay.knowledge.health';
const QUEUE_KEY = 'relay.knowledge.queue';
const DEEP_KEY = 'relay.knowledge.deepRuns';

/**
 * The Knowledge tab's side of the host: the topics on disk, their health (checked without any
 * model: files a topic points to that are gone or changed, topics past their review date, too many
 * loose notes), and how much use each gets.
 */
export function knowledgeHost(env: HostEnv, runtime: Runtime, changed: () => void) {
  const saved = env.state.get<{ issues: HealthIssue[]; at: number }>(STORE_KEY);
  let issues = saved?.issues ?? [];
  let checkedAt = saved?.at ?? 0;
  let checking: Promise<void> | undefined;

  // Upkeep that is waiting its turn, and what is under way. Saved, so closing the window loses nothing.
  type Waiting = { topic: string; kind: 'quick' | 'deep'; why: string };
  let queue = env.state.get<Waiting[]>(QUEUE_KEY) ?? [];
  let deepRuns = env.state.get<{ day: string; count: number }>(DEEP_KEY) ?? { day: '', count: 0 };
  const active = new Map<string, { kind: 'quick' | 'deep'; since: number; sessionId?: string }>();
  /** A topic's upkeep as its card and page show it. */
  const upkeepOf = (name: string) => {
    const running = active.get(name);
    const waiting = queue.find((entry) => entry.topic === name);
    // (with no deep research a day, a deep entry is not waiting for anything: it says so)
    const off = waiting?.kind === 'deep' && upkeepSettings().deepPerDay === 0;
    return running
      ? { state: 'running' as const, kind: running.kind, why: '', since: running.since, sessionId: running.sessionId ?? null }
      : waiting
        ? { state: 'waiting' as const, kind: waiting.kind, why: off ? 'Deep research is off in Settings, so it does not start by itself.' : waiting.why, since: null, sessionId: null, ...(off ? { off: true } : {}) }
        : { state: 'none' as const, kind: null, why: '', since: null, sessionId: null };
  };
  const today = () => new Date().toISOString().slice(0, 10);
  const saveQueue = () => env.state.set(QUEUE_KEY, queue);
  const want = (entry: Waiting) => {
    const waiting = queue.find((candidate) => candidate.topic === entry.topic);
    // (deep research covers what a quick check would have)
    if (!waiting) {
      queue.push(entry);
    } else if (entry.kind === 'deep' && waiting.kind === 'quick') {
      Object.assign(waiting, entry);
    }
    saveQueue();
  };
  const flagsOf = (name: string): Flag[] => issues.filter((issue) => issue.area === name && issue.kind !== 'notes').map((issue) => ({ kind: issue.kind, ref: issue.ref, text: issue.text }));
  /**
   * Each waiting entry made again from its cause (`planFor`, the one rule) as things stand now: an
   * entry whose plan has gone (the flags were dealt with, the topic was filled in, the topic is gone)
   * leaves the queue, and one whose plan changed takes the new kind and reason.
   */
  const rebuild = () => {
    const root = env.root();
    const areas = root ? topicsIn(root) : [];
    const { deepShare } = upkeepSettings();
    queue = queue.flatMap((entry) => {
      const area = areas.find((candidate) => candidate.name === entry.topic);
      const plan = area && planFor(area, flagsOf(area.name), deepShare);
      return plan ? [{ topic: entry.topic, kind: plan.kind, why: plan.why }] : [];
    });
    saveQueue();
  };

  /** Starts one piece of upkeep now, in a chat of its own. */
  const start = async (entry: Waiting): Promise<string | undefined> => {
    const root = env.root();
    const area = root ? topicsIn(root).find((candidate) => candidate.name === entry.topic) : undefined;
    if (!root || !area) {
      // (a topic that is gone has nothing to keep up: its place in the queue goes too, so it does not hold up the rest)
      queue = queue.filter((candidate) => candidate.topic !== entry.topic);
      saveQueue();
      return 'That topic is not one of this project\'s own.';
    }
    const flags = flagsOf(entry.topic);
    const task = taskOf({ topic: area.name, title: area.title, kind: entry.kind, why: entry.why, items: flags.map((flag) => flag.text) }, area, root, []);
    if (!task) {
      return 'There is no agent to do it. Add one on the Agents page.';
    }
    active.set(entry.topic, { kind: entry.kind, since: runtime.now() });
    queue = queue.filter((candidate) => candidate.topic !== entry.topic);
    saveQueue();
    changed();
    const answer = await runtime.request('knowledge.upkeep', { cwd: root, task });
    if (!answer.ok) {
      active.delete(entry.topic);
      changed();
      return answer.error.issues[0] || 'It could not be started.';
    }
    if (entry.kind === 'deep') {
      deepRuns = { day: today(), count: (deepRuns.day === today() ? deepRuns.count : 0) + 1 };
      env.state.set(DEEP_KEY, deepRuns);
    }
    return undefined;
  };

  /**
   * Starts the next piece of waiting upkeep when the moment is right: nothing of the kind is already
   * under way, and no agent is working (it never competes with the user's own work). Deep research also keeps to its limit per day, and waits while the AI tool it
   * runs on is short of allowance.
   */
  const pump = async (): Promise<void> => {
    const settings = upkeepSettings();
    if (active.size || !queue.length || runtime.journal.listSessions().some((session) => session.state === 'working' || session.state === 'starting')) {
      return;
    }
    const deepAllowed = () => {
      const on = upkeepRunsOn()?.deep;
      const kind = on ? runnerKindOfCommand(getAgentConfigs()[on.runner]?.command ?? '', getAgentConfigs()[on.runner]?.args ?? []) : undefined;
      const used = Math.max(0, ...runtime.usage.list().filter((row) => row.runnerKind === kind).map((row) => row.usedPercent));
      return (deepRuns.day === today() ? deepRuns.count : 0) < settings.deepPerDay && used < settings.deepBelowUsage;
    };
    const next = queue.find((entry) => entry.kind === 'quick') ?? (deepAllowed() ? queue.find((entry) => entry.kind === 'deep') : undefined);
    if (next) {
      await start(next);
    }
  };
  const pumping = setInterval(() => void pump(), 10 * 60_000);
  [
    { dispose: () => clearInterval(pumping) },
    deepWanted.event(({ topic, why }) => (want({ topic, kind: 'deep', why }), changed())),
    // Under way, in a job or by itself: its topic says so, with the chat once there is one
    upkeepStarted.event(({ task, sessionId }) => {
      active.set(task.topic, { kind: task.kind, since: active.get(task.topic)?.since ?? runtime.now(), sessionId: sessionId ?? active.get(task.topic)?.sessionId });
      changed();
    }),
    upkeepFinished.event(({ task, result }) => {
      active.delete(task.topic);
      if (result === 'updated' || result === 'still_true') {
        // What was flagged has been dealt with; the next check says if anything is left
        issues = issues.filter((issue) => issue.area !== task.topic);
        env.state.set(STORE_KEY, { issues, at: checkedAt });
      }
      // (what waits is made again from its cause: a topic just put right no longer waits)
      rebuild();
      if (result === 'needs_deep') {
        want({ topic: task.topic, kind: 'deep', why: 'a quick check found it needs more than a quick look' });
      }
      changed();
      void pump();
    }),
  ].forEach((sub) => env.onDispose(() => sub.dispose()));

  const check = (): Promise<void> => {
    checking ??= (async () => {
      changed();
      const found: HealthIssue[] = [];
      // Looking up newer releases of a topic's cited sources asks outside services (the owner chose on by default)
      const sources = settings.checkKnowledgeSources();
      for (const area of projectAreas()) {
        try {
          found.push(...(await checkArea(area, area.reviewEvery)));
          if (sources) {
            found.push(...(await checkSources(area)));
          }
        } catch {
          log(`knowledge health: a topic could not be checked`);
        }
      }
      issues = found;
      checkedAt = runtime.now();
      env.state.set(STORE_KEY, { issues, at: checkedAt });
      // What the check found is sorted into quick checks and deep research, and waits its turn
      const { deepShare } = upkeepSettings();
      const root = env.root();
      for (const area of root ? topicsIn(root) : []) {
        const plan = planFor(area, flagsOf(area.name), deepShare);
        if (plan && !active.has(area.name)) {
          want({ topic: area.name, kind: plan.kind, why: plan.why });
        }
      }
      rebuild();
      void pump();
    })().finally(() => {
      checking = undefined;
      changed();
    });
    return checking;
  };
  // Soon after start when the last check is over a day old, then daily
  const first = setTimeout(() => runtime.now() - checkedAt > DAY && void check(), 30_000);
  const daily = setInterval(() => void check(), DAY);
  /**
   * The topics' own health checked again (no outside services: what their files say and point to),
   * after their files changed: a flag such as "file is gone" goes as soon as it is put right, not a
   * day later. The sources' findings from the last full check are kept.
   */
  const recheck = async (): Promise<void> => {
    const fresh: HealthIssue[] = [];
    const areas = projectAreas();
    for (const area of areas) {
      try {
        fresh.push(...(await checkArea(area, area.reviewEvery)));
      } catch {
        log(`knowledge health: a topic could not be checked`);
      }
    }
    const own = new Set(['notes', 'age', 'missing-ref', 'changed-ref']);
    issues = [...issues.filter((issue) => !own.has(issue.kind) && areas.some((area) => area.name === issue.area)), ...fresh];
    env.state.set(STORE_KEY, { issues, at: checkedAt });
    rebuild();
    changed();
  };
  // Topic files changed (by an agent, by hand, by git): contents pages are kept up to date, the topics' health is checked again and the tab reads again
  // (several changes close together are one re-check; one that comes while a full check is under way is re-checked
  // after it, never dropped: that check may have read the files before the change. The promise is that re-check's)
  let timer: NodeJS.Timeout | undefined;
  let touching: Promise<void> | undefined;
  const touched = (): Promise<void> =>
    (touching ??= new Promise<void>((done) => {
      timer = setTimeout(() => {
        timer = undefined;
        touching = undefined;
        changed();
        void (checking ? checking.then(recheck) : recheck()).then(done, done);
      }, 400);
    }));
  const contents = watchKnowledge();
  env.onDispose(() => contents.dispose());
  for (const folder of env.folders()) {
    env.onDispose(watchFolder(`${recordsRoot(folder)}/knowledge`, () => void touched()));
  }
  env.onDispose(() => (clearTimeout(first), clearInterval(daily), clearTimeout(timer)));

  return {
    check,
    recheck,
    /** What the folder watch calls when a topic's files change: resolves once the re-check it starts has finished. */
    touched,
    get(): KnowledgeMap {
      const owners = areaOwners();
      const used = new Map<string, { given: number; saved: number; characters: number; last: number | null }>();
      for (const row of runtime.orchestration.knowledgeUse()) {
        // (a contents page and the full text are both use of the same topic)
        const name = row.packName.replace(/#contents$/, '');
        const sum = used.get(name) ?? { given: 0, saved: 0, characters: 0, last: null };
        used.set(name, { given: sum.given + row.given, saved: sum.saved + row.saved, characters: sum.characters + row.characters, last: Math.max(sum.last ?? 0, row.last ?? 0) || null });
      }
      return {
        topics: projectAreas().map((area) => {
          const dates = area.files
            .filter((file) => file.path.startsWith(area.dir + path.sep) && !/(README|sources|notes)\.md$/i.test(file.path))
            .map((file) => {
              try {
                return verifiedDate(fs.readFileSync(file.path, 'utf8'));
              } catch {
                return undefined;
              }
            })
            .filter((date): date is string => !!date)
            .sort();
          const use = used.get(area.name);
          return {
            name: area.name,
            title: area.title,
            description: area.description ?? null,
            scope: area.scope,
            everyone: area.everyone === true,
            dir: area.dir,
            files: area.files.length,
            tokens: area.tokens,
            covers: area.include,
            owners: owners.get(area.name) ?? [],
            verified: dates[0] ?? null,
            toCheck: issues.filter((issue) => issue.area === area.name).map((issue) => ({ kind: issue.kind, text: issue.text, file: issue.file ?? null })),
            given: use?.given ?? 0,
            saved: use?.saved ?? 0,
            tokensGiven: Math.round((use?.characters ?? 0) / 4),
            lastGivenAt: use?.last ?? null,
            upkeep: upkeepOf(area.name),
          };
        }),
        checkedAt,
        checking: !!checking,
        hasProject: !!env.root(),
        runsOn: runsOnText(),
      };
    },
    /** A topic's settings and files, for its page. */
    read(name: string): { problem: string | null; topic?: TopicEdit } {
      const area = projectAreas().find((candidate) => candidate.name === name);
      if (!area) {
        return { problem: 'That topic is no longer there.' };
      }
      return {
        problem: null,
        topic: {
          name: area.name,
          scope: area.scope,
          settings: topicSettings(area),
          files: topicFileRows(area).map(({ rel, heading, label, tokens, path: file }) => ({ rel, heading, label, tokens, path: file })),
          owners: areaOwners().get(area.name) ?? [],
          agents: Object.values(getAgentConfigs()).flatMap((config) => (config.definition && !config.definition.variantOf ? [config.definition.name] : [])),
          upkeep: upkeepOf(name),
        },
      };
    },
    save(name: string, settings: TopicEdit['settings']): { problem: string | null } {
      const area = projectAreas().find((candidate) => candidate.name === name);
      const problem = area ? saveTopicSettings(area, settings) : 'That topic is no longer there.';
      changed();
      return { problem: problem ?? null };
    },
    /** Where the links in one of a topic's files go (`resolveTopicLinks`, the one rule). */
    links(name: string, rel: string, hrefs: string[]): TopicLink[] {
      const area = projectAreas().find((candidate) => candidate.name === name);
      return area ? resolveTopicLinks(area, rel, hrefs) : [];
    },
    async openFile(name: string, rel: string): Promise<void> {
      const area = projectAreas().find((candidate) => candidate.name === name);
      const file = area && topicFileRows(area).find((row) => row.rel === rel);
      if (file) {
        await env.openToRead(file.path, { keep: true });
      }
    },
    async addFile(name: string): Promise<string | null> {
      const area = projectAreas().find((candidate) => candidate.name === name);
      if (!area) {
        return 'That topic is no longer there.';
      }
      const about = await env.ask({ title: `New file in ${area.title}`, prompt: 'What is this file about? It becomes the file\'s name and heading.', placeHolder: 'For example: Known issues, or How refunds work' });
      if (!about?.trim()) {
        return null;
      }
      const made = addTopicFile(area, about);
      if (typeof made === 'string') {
        // (said on the topic's page, where it was asked for)
        return made;
      }
      changed();
      // (just made, to be written: its source)
      await env.openToEdit(made.path);
      return null;
    },
    async remove(name: string, /** Asked already, on a card of Lead's the owner clicked: not asked again. */ asked = false): Promise<boolean> {
      const area = projectAreas().find((candidate) => candidate.name === name);
      if (!area) {
        return false;
      }
      const owners = areaOwners().get(name) ?? [];
      const sure = asked || await env.confirm({ message: `Delete the knowledge topic "${area.title}"?`, action: 'Delete', detail: `Its ${area.files.length} file${area.files.length === 1 ? '' : 's'} go to your computer's bin, so you can get them back.${owners.length ? ` ${owners.join(', ')} ${owners.length === 1 ? 'has' : 'have'} it as ${owners.length === 1 ? 'its' : 'their'} own and will simply no longer be given it.` : ''}` });
      if (!sure) {
        return false;
      }
      await env.trash(area.dir);
      queue = queue.filter((entry) => entry.topic !== name);
      saveQueue();
      changed();
      return true;
    },
    /** A quick check or deep research of a topic, started by the user: now, whatever the limits on doing so automatically. */
    async refresh(name: string, kind: 'quick' | 'deep'): Promise<{ problem: string | null }> {
      if (active.has(name)) {
        return { problem: 'It is already being worked on.' };
      }
      return { problem: (await start({ topic: name, kind, why: 'you asked for it' })) ?? null };
    },
    settings: () => env.openSettings('knowledge'),
    /** A new topic in this project: asks for its name and what it is about, makes its folder, and opens it. */
    async create(): Promise<string | null> {
      const root = env.root();
      if (!root) {
        env.notify('Open a project folder first: a knowledge topic is kept in the project.');
        return null;
      }
      const title = await env.ask({ title: 'New knowledge topic', prompt: 'What is it called?', placeHolder: 'For example: Payments, or How we deploy' });
      if (!title?.trim()) {
        return null;
      }
      const description = await env.ask({ title: 'New knowledge topic', prompt: 'One line on what it covers, so agents know when it applies', placeHolder: 'For example: how card payments are taken and refunded' });
      if (description === undefined) {
        return null;
      }
      const area = createArea(path.join(recordsRoot(root), 'knowledge'), title.trim(), description.trim(), 'project', root);
      changed();
      // (it is opened where it was asked for, inside Relay: see the Knowledge screen)
      return area.name;
    },
    everyone(name: string, on: boolean): void {
      const area = projectAreas().find((candidate) => candidate.name === name);
      if (area) {
        setEveryone(area.dir, on);
        changed();
      }
    },
    async open(name: string): Promise<void> {
      const area = projectAreas().find((candidate) => candidate.name === name);
      if (area) {
        await env.openToRead(path.join(area.dir, 'README.md'));
      }
    },
  };
}
