import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { ProductStart, ProductRefresh as Refresh, RefreshRule, RunRecipe } from '../../shared/contracts/product';
import { MAIN_TARGET } from '../../shared/contracts/product';
import { andList, REFRESH_WAITS_LINE, refreshDid, refreshLine, refreshingLine, refusedAsBusy, reloadsByItself, rulesMatching } from '../../shared/refresh';
import type { CommandRunner } from '../commands/CommandRunner';
import type { RuntimeLog } from '../store/StoreCore';
import { NO_HAND_WORK, type ProductRuns } from './ProductRuns';

/** How long a refresh command may take. */
const REFRESH_MS = 10 * 60_000;
/** How long its address may take to answer again after a refresh, when its recipe does not say. */
const ANSWER_S = 180;
/** How often a refresh the product refused as busy is tried again, and for how long before it is a failure. */
const BUSY_RETRY_MS = 2 * 60_000;
const BUSY_FOR_MS = 60 * 60_000;

/** What failed in a refresh: in a sentence, its last lines, and whether the product refused it as busy (`refusedAsBusy`). */
type Failed = { what: string; lines: string; busy?: boolean };

/** A merge that landed in the project, as a refresh is told it. */
export interface Landed {
  runId: string;
  /** How the slice is named in the line: "03", else its title in quotes (`sliceLabel`). */
  label: string;
  /** The files the merge changed, from the project folder. */
  files: string[];
}

export interface ProductRefreshDeps {
  product: ProductRuns;
  commands: CommandRunner;
  log: RuntimeLog;
  now: () => number;
  /** Small things kept between runs: whether Lead was asked to work out the rules. */
  state: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void };
  /** Says a line in the project's chat, as a note of Relay's that asks nothing. */
  said?: (project: string, id: string, text: string) => void;
  /** Writes "product refreshed" in the slice's own event list. */
  sliceEvent?: (runId: string, refreshed: { ok: boolean; text: string; ms: number }) => void;
  /** Lead reads a refresh that failed, in a chat of Relay's own that only looks: its reply. */
  ask?: (project: string, text: string) => Promise<string | undefined>;
  /** Lead is given work, once: to work out the rules and save them with run_recipe_save. */
  askLead?: (project: string, text: string, title: string) => Promise<void>;
  /** Whether the product's address answers (any answer). A real request when not given. */
  answers?: (url: string) => Promise<boolean>;
  /**
   * How long after the last merge it waits for more (5 s), how often it asks the address (1 s), and how often and for
   * how long a refresh refused as busy is tried again (every 2 min, for an hour): shortened in tests.
   */
  timing?: { settleMs?: number; answerMs?: number; busyRetryMs?: number; busyForMs?: number };
}

/** What Lead is asked, once for a project, when a merge changed files while its product ran and nothing says what to do then. */
export const REFRESH_ASK = [
  'A merge just changed files while this project\'s product was running, and Relay does not know what must be done to the RUNNING product so that it runs the new code. Work that out once and save it with run_recipe_save as "refresh". Do not start, stop, restart or install anything.',
  'Read its compose files, its dev scripts and its README. Find which parts reload by themselves when their files change (vite, uvicorn --reload, nodemon, a dev server watching a mounted folder) and which load code once at start (a daemon, a worker, a container whose code is read only when it starts).',
  'For each part that does not reload by itself, one rule: "when", the paths from the project folder whose change it must pick up, as globs ("backend/scripts/*.py", "physics/**"); then either "run", a command run in the project folder that reloads it (a script the project already has), or "restart", the Docker Compose services to restart (["physics"]), or "restart": "all" when only stopping and starting the whole product will do; and "what", a few plain words for the owner ("reloaded the Blender daemons"). Rules run in order, once after each merge, only while the product runs.',
  'When everything reloads by itself, save "refresh": [] so Relay knows nothing is needed. Then tell me in a line or two what you set.',
].join('\n\n');

/** Whether something answers at an address: any HTTP answer, within 2 s. */
function httpAnswers(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const request = http.get(url, { timeout: 2000 }, (response) => {
        response.resume();
        resolve(true);
      });
      request.on('timeout', () => (request.destroy(), resolve(false)));
      request.on('error', () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

/**
 * Brings the owner's RUNNING product up to date by itself after a merge changes files (docs/plans/relay-core.md,
 * rule 5: Relay acts, then tells). The recipe's `refresh` rules say what to do; those the merge's files match run in
 * order, once, a few seconds after the last of the merges that land close together. Then the address must answer
 * again, and one quiet line says what was done, in the project's chat, on the Run page and in each slice's events.
 *
 * - A product that is not running is left alone; nothing runs while Relay starts or stops it, or backs up or restores
 *   its data (it waits for that to end).
 * - No rules at all: a dev server that reloads by itself needs nothing (`reloadsByItself`); otherwise Lead is asked
 *   once to work them out from the project and save them (run_recipe_save). The owner is never asked.
 * - A refresh that fails is the Run page's failure box: what failed, what Lead found when it read it, the last lines.
 */
export class ProductRefresh {
  /** The merges waiting for a refresh, by project. */
  private readonly waiting = new Map<string, Landed[]>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** The refreshes under way, by project: for `quiet`. */
  private readonly running = new Map<string, Promise<void>>();
  private readonly reading = new Set<Promise<unknown>>();
  /** When the product first refused a refresh as busy, by project, while it waits to be tried again. */
  private readonly busySince = new Map<string, number>();
  private stopped = false;

  constructor(private readonly deps: ProductRefreshDeps) {}

  /** A merge landed in the project: its refresh is run once the merges stop coming for a moment. */
  merged(project: string, landed: Landed): void {
    if (this.stopped || !landed.files.length) {
      return;
    }
    this.waiting.set(project, [...(this.waiting.get(project) ?? []), landed]);
    this.soon(project);
  }

  /**
   * The running product refreshed now, when asked (Lead's product_run refresh): all of the recipe's refresh rules, or
   * those whose "when" matches the paths given, in order, as after a merge; then its address must answer again. The
   * Run page's own record of the last refresh after a merge is left as it is: what came of it is said to whoever asked.
   */
  async now(project: string, paths?: readonly string[]): Promise<{ ok: boolean; text: string }> {
    await this.running.get(project)?.catch(() => undefined);
    const { product, log } = this.deps;
    const recipe = product.recipe(project).recipe;
    if (!recipe) {
      return { ok: false, text: 'Relay does not know how to run this project yet, so there is nothing to refresh.' };
    }
    if (!recipe.refresh?.length) {
      return { ok: false, text: 'The recipe has no refresh rules (run_recipe_save, refresh), so Relay does not know how to refresh the running product.' };
    }
    if (!((await product.standing(project)).up && product.view(project).run?.state === 'running')) {
      return { ok: false, text: 'The product is not running: there is nothing to refresh, and its next start runs the code as it is.' };
    }
    const rules = paths?.length ? rulesMatching(recipe.refresh, paths) : recipe.refresh;
    if (!rules.length) {
      return { ok: false, text: `No refresh rule is for ${andList([...paths ?? []])}, so nothing was run.` };
    }
    const began = this.deps.now();
    const did: string[] = [];
    const work = this.runRules(project, recipe, rules, did);
    const tracked: Promise<void> = work.then(() => undefined, () => undefined).finally(() => this.running.get(project) === tracked && this.running.delete(project));
    this.running.set(project, tracked);
    const failed = await work;
    const seconds = Math.max(1, Math.round((this.deps.now() - began) / 1000));
    log.info('product.refreshed_now', { ok: !failed, done: did.length, busy: !!failed?.busy });
    if (failed) {
      const done = did.length ? ` Done before it: ${did.join(', ')}.` : '';
      return { ok: false, text: failed.busy ? `The product refused it as busy: ${failed.what}${done} Try again once its jobs are done.${failed.lines ? `\n\n${failed.lines}` : ''}` : `Refreshing it failed: ${failed.what}${done}${failed.lines ? `\n\n${failed.lines}` : ''}` };
    }
    return { ok: true, text: `Refreshed: ${did.join(', ')} · ${seconds} s` };
  }

  /** Resolves once nothing is waiting, running or being read by Lead. For tests and shutdown. */
  async quiet(): Promise<void> {
    for (;;) {
      const busy = [...this.running.values(), ...this.reading];
      if (busy.length) {
        await Promise.all(busy.map((work) => work.catch(() => undefined)));
        continue;
      }
      if (!this.timers.size) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** Nothing more is started (Relay is quitting); what waits is dropped. */
  stop(): void {
    this.stopped = true;
    this.timers.forEach((timer) => clearTimeout(timer));
    this.timers.clear();
    this.waiting.clear();
    this.busySince.clear();
  }

  private soon(project: string, ms = this.deps.timing?.settleMs ?? 5000): void {
    clearTimeout(this.timers.get(project));
    const timer = setTimeout(() => {
      this.timers.delete(project);
      if (this.stopped) {
        return;
      }
      // (one at a time, and not while Relay starts or stops it or works on its data: tried again in a moment)
      if (this.running.has(project) || this.deps.product.busyNow(project)) {
        this.soon(project);
        return;
      }
      const work = this.refresh(project)
        .catch((error) => this.deps.log.warn('product.refresh_error', { message: error instanceof Error ? error.message : String(error) }))
        .finally(() => this.running.delete(project));
      this.running.set(project, work);
    }, ms);
    timer.unref?.();
    this.timers.set(project, timer);
  }

  private async refresh(project: string): Promise<void> {
    const merges = this.waiting.get(project) ?? [];
    this.waiting.delete(project);
    const { product, log } = this.deps;
    const recipe = product.recipe(project).recipe;
    if (!merges.length || !recipe) {
      return;
    }
    // A start that failed is about the code it ran on: a merge since is started again on, the same way, unless it
    // changed nothing the failure involved (then the box stays, saying it is from before)
    const last = product.view(project).run;
    if (last?.state === 'failed' && last.target === MAIN_TARGET && last.start?.failure) {
      await this.afterFailedStart(project, merges, recipe, last.start);
      return;
    }
    // Never a product that is not running: there is nothing to bring up to date, its next start runs the new code
    const up = (await product.standing(project)).up && product.view(project).run?.state === 'running';
    if (!up) {
      log.info('product.refresh_skipped', { why: 'not_running' });
      return;
    }
    const files = [...new Set(merges.flatMap((merge) => merge.files))];
    if (!recipe.refresh) {
      if (reloadsByItself(recipe.start, scriptsOf(project))) {
        log.info('product.refresh_skipped', { why: 'reloads' });
        return;
      }
      // (asked once for the project, never the owner: Lead saves the rules, and the next merge uses them)
      const key = `refreshAsked:${project}`;
      if (this.deps.askLead && !this.deps.state.get(key)) {
        this.deps.state.set(key, this.deps.now());
        log.info('product.refresh_lead_asked', {});
        await this.deps.askLead(project, REFRESH_ASK, 'Work out how the running product is refreshed').catch(() => undefined);
      }
      return;
    }
    const rules = rulesMatching(recipe.refresh, files);
    if (!rules.length) {
      log.info('product.refresh_skipped', { why: 'no_rule', files: files.length });
      return;
    }
    const after = andList(merges.map((merge) => merge.label).filter((label, index, all) => all.indexOf(label) === index));
    const began = this.deps.now();
    const did: string[] = [];
    const keep = (state: Refresh['state'], line: string, failure: Refresh['failure'] = null) => product.keepRefresh(project, { state, after, beganAt: began, at: state === 'refreshing' ? null : this.deps.now(), did: [...did], line, failure });
    keep('refreshing', refreshingLine(after));
    log.info('product.refreshing', { rules: rules.length, merges: merges.length });
    let failed = await this.runRules(project, recipe, rules, did);
    // Refused because the product is busy (its jobs still running): it waits, one quiet line, and is tried again every
    // 2 minutes with the merges it was for; a failure only after an hour of that
    if (failed?.busy && !this.stopped) {
      const since = this.busySince.get(project) ?? began;
      if (this.deps.now() - since < (this.deps.timing?.busyForMs ?? BUSY_FOR_MS)) {
        if (!this.busySince.has(project)) {
          this.deps.said?.(project, `refresh-waits:${merges.map((merge) => merge.runId).join(',')}`, REFRESH_WAITS_LINE);
        }
        this.busySince.set(project, since);
        this.waiting.set(project, [...merges, ...(this.waiting.get(project) ?? [])]);
        product.keepRefresh(project, { state: 'refreshing', after, beganAt: since, at: null, did: [], line: REFRESH_WAITS_LINE, failure: null });
        log.info('product.refresh_waits', { busyMs: this.deps.now() - since });
        this.soon(project, this.deps.timing?.busyRetryMs ?? BUSY_RETRY_MS);
        return;
      }
      failed = { ...failed, what: `${failed.what.replace(/\.$/, '')}, and it was still busy after an hour of trying again.` };
    }
    this.busySince.delete(project);
    const ms = this.deps.now() - began;
    if (failed) {
      const what = `Refreshing it after ${after} merged failed: ${failed.what.charAt(0).toLowerCase()}${failed.what.slice(1)}`;
      keep('failed', what, { what, lines: failed.lines, found: null, looking: !!this.deps.ask });
      this.tell(project, merges, what, { ok: false, text: failed.what, ms });
      log.warn('product.refreshed', { ok: false, done: did.length, ms });
      this.diagnose(project, began, what, failed.lines, rules);
      return;
    }
    const line = refreshLine({ after, did, ms });
    keep('done', line);
    this.tell(project, merges, line, { ok: true, text: `${did.join(', ')} · ${Math.max(1, Math.round(ms / 1000))} s`, ms });
    log.info('product.refreshed', { ok: true, done: did.length, ms });
  }

  /**
   * The rules run in order, each said in `did` once done; then, unless the whole product was restarted (which waited
   * for it already), its address must answer again. Undefined when all went well, else what failed.
   */
  private async runRules(project: string, recipe: RunRecipe, rules: readonly RefreshRule[], did: string[]): Promise<Failed | undefined> {
    let failed: Failed | undefined;
    for (const rule of rules) {
      failed = await this.runRule(project, rule);
      if (failed) {
        return failed;
      }
      did.push(refreshDid(rule));
    }
    if (recipe.url && !rules.some((rule) => rule.restart === 'all')) {
      const until = this.deps.now() + (recipe.waitS ?? ANSWER_S) * 1000;
      const answers = this.deps.answers ?? httpAnswers;
      let answered = false;
      while (!answered && !this.stopped && this.deps.now() < until) {
        answered = await answers(recipe.url).catch(() => false);
        if (!answered) {
          await new Promise((resolve) => setTimeout(resolve, this.deps.timing?.answerMs ?? 1000));
        }
      }
      if (!answered) {
        return { what: `After it was refreshed, ${recipe.url.replace(/^https?:\/\//, '').replace(/\/$/, '')} did not answer again within ${recipe.waitS ?? ANSWER_S} s.`, lines: '' };
      }
    }
    return undefined;
  }

  /**
   * The product's last start failed, and merges landed since: started again by itself, through the same start path
   * (its steps take the old box's place), and the outcome said in one line, "Started again after 09 merged: running"
   * or "…: still fails at step 2" (the new failure read by Lead as any is). A merge that changed nothing the failure
   * involved (`touchesFailure`) leaves the box, with a line saying it is from before that merge.
   */
  private async afterFailedStart(project: string, merges: Landed[], recipe: RunRecipe, start: ProductStart): Promise<void> {
    const { product, log } = this.deps;
    const after = andList(merges.map((merge) => merge.label).filter((label, index, all) => all.indexOf(label) === index));
    const files = [...new Set(merges.flatMap((merge) => merge.files))];
    if (!touchesFailure(files, recipe, start, product.logOf(project))) {
      product.markFailureBefore(project, { after, at: this.deps.now() });
      log.info('product.failed_start_kept', { files: files.length });
      return;
    }
    const view = await product.start(project, MAIN_TARGET);
    const now = view.run;
    const step = now?.start?.failure?.step;
    const line = `Started again after ${after} merged: ${now?.state === 'running' ? 'running' : `still fails${step !== null && step !== undefined ? ` at step ${step + 1}` : ''}`}`;
    this.deps.said?.(project, `restarted:${merges.map((merge) => merge.runId).join(',')}`, line);
    log.info('product.failed_start_restarted', { running: now?.state === 'running' });
  }

  /** One rule run: undefined when it went well, else what failed and its last lines. */
  private async runRule(project: string, rule: RefreshRule): Promise<Failed | undefined> {
    const { product } = this.deps;
    if (rule.restart === 'all') {
      // (the whole product, through the Run path: its stop command, then its start, which waits for its address)
      await product.stop(project);
      const view = await product.start(project, MAIN_TARGET);
      return view.run?.state === 'running' ? undefined : { what: `Starting it again failed: ${view.run?.reason ?? 'it did not start'}.`, lines: lastLines(product.logOf(project)) };
    }
    const done = rule.restart ? await product.restartServices(project, rule.restart) : await this.deps.commands.run({ cwd: project, command: rule.run as string, timeoutMs: REFRESH_MS, tailChars: 20_000 });
    if (done.code === 0) {
      return undefined;
    }
    const doing = rule.restart ? `restarting ${andList(rule.restart)}` : `\`${rule.run}\``;
    const why = done.timedOut ? 'did not finish in time' : `ended with exit code ${done.code ?? 'none'}`;
    return { what: `${doing} ${why}.`, lines: lastLines(done.tail), ...(rule.run && refusedAsBusy(done) ? { busy: true } : {}) };
  }

  /** Said once it is over: a quiet line in the project's chat, and "product refreshed" in each merged slice's events. */
  private tell(project: string, merges: Landed[], line: string, refreshed: { ok: boolean; text: string; ms: number }): void {
    this.deps.said?.(project, `refreshed:${merges.map((merge) => merge.runId).join(',')}`, line);
    for (const merge of merges) {
      this.deps.sliceEvent?.(merge.runId, refreshed);
    }
  }

  /** A refresh that failed is read by Lead before anything else (never a bare Retry): its few words are the failure box's "What Lead found". */
  private diagnose(project: string, began: number, what: string, lines: string, rules: RefreshRule[]): void {
    const ask = this.deps.ask;
    if (!ask) {
      return;
    }
    const text = [
      `After a merge, Relay refreshed this project's running product so that it runs the new code, and that failed. ${what}`,
      `What it was to do, in order: ${rules.map((rule) => (rule.run ? `run \`${rule.run}\`` : rule.restart === 'all' ? 'restart the whole product' : `restart ${rule.restart?.join(', ')}`)).join('; ')}.`,
      lines ? `The end of what it printed:\n\n${lines}` : '',
      'Do not change anything, and do not start, stop or restart anything. Look at what you need (its scripts, its compose files, its logs). Then say, in one or two plain sentences a person who does not code can follow, what went wrong and what would put it right. Nothing else.',
      NO_HAND_WORK,
    ]
      .filter(Boolean)
      .join('\n\n');
    const work = ask(project, text)
      .catch(() => undefined)
      .then((said) => {
        const now = this.deps.product.lastRefresh(project);
        if (!now?.failure || now.beganAt !== began) {
          return;
        }
        const words = (said ?? '').replace(/\s+/g, ' ').trim().slice(0, 700);
        this.deps.product.keepRefresh(project, { ...now, failure: { ...now.failure, found: words || null, looking: false } });
      });
    const tracked: Promise<unknown> = work.finally(() => this.reading.delete(tracked));
    this.reading.add(tracked);
  }
}

/** The project's package scripts, to tell whether its start runs a dev server that reloads by itself. */
function scriptsOf(project: string): Record<string, string> {
  try {
    return (JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
  } catch {
    return {};
  }
}

/** The last 20 lines of what a command printed. */
function lastLines(tail: string): string {
  return tail.trimEnd().split('\n').slice(-20).join('\n');
}

/**
 * Whether a merge's files may have to do with a failed start: a file the start's commands, its failure or its output
 * name (by path, or by a name of its own), or one of what runs the product (compose files, Dockerfiles, Makefile,
 * package.json, env files, scripts). When the failure names no path at all, nothing can be ruled out: true.
 */
export function touchesFailure(files: readonly string[], recipe: RunRecipe, start: ProductStart, output = ''): boolean {
  const failure = start.failure;
  const said = [recipe.start, recipe.stop, failure?.what ?? '', failure?.lines ?? '', output].join('\n');
  if (!/[\w.-]+\/[\w.-]+|[\w-]+\.[a-z]{1,5}\b/i.test([failure?.what ?? '', failure?.lines ?? ''].join('\n'))) {
    return true;
  }
  return files.some((file) => {
    const name = path.basename(file);
    return said.includes(file) || (name.length > 3 && said.includes(name)) || /(^|\/)((docker-)?compose[^/]*\.ya?ml|Dockerfile[^/]*|Makefile|package\.json|\.env[^/]*)$|(^|\/)scripts\//.test(file);
  });
}
