import * as path from 'node:path';
import { MAIN_TARGET, type ProductService, type ProductStart, type ProductStep, type ProductView, type RunRecipe, type StartFailure } from '../../shared/contracts/product';
import { failureWhat, hostOf, leftoversNote, stepNames } from '../../shared/runStart';
import { composeCommand, composeConfig, lastLines, markedCommand, plainLine, psRows, rowsOf, SERVICES_BEGIN, servicesOf, STEP_MARK, stepsOf, withoutMarks } from './startSteps';
import { ANSWER_S, GUESS_FAILED, NO_HAND_WORK, RUN_MS, type ProductRunsHost } from './productTypes';
import { httpAnswers } from './productRecipeRules';
import { lastLine, lastLinesOfText } from './productCompose';

/**
 * Starts the product from a target, step by step (docs/design/mockups/run-starting.html). Whatever was running for
 * the project is stopped first. Its port is looked at before anything runs: held by the project's own containers left
 * from an earlier start, they are stopped and that is said; held by another program, nothing is started and the
 * program is named. Its start command runs with its output read as it comes, each part between its top-level `&&` a
 * step; with Docker Compose its services are read every 2 s. It is running only once its address answers. A start
 * that fails is read by Lead, in the background, before the owner is asked anything.
 */
export function start(runs: ProductRunsHost, project: string, target: string): Promise<ProductView> {
  runs.cancelled.delete(project);
  return runs.inTurn(project, async () => {
    const { recipe, problem } = runs.recipe(project);
    if (!recipe) {
      runs.save(project, { target, folder: project, state: 'failed', url: null, reason: problem ?? 'Relay does not know how to run this project yet.', log: null, copied: false }, { start: null });
      return runs.view(project);
    }
    const folder = runs.folderOf(project, target);
    if (!folder) {
      runs.save(project, { target, folder: project, state: 'failed', url: recipe.url ?? null, reason: target.startsWith('slice:') ? 'That slice has no work to run: it is merged, or being built again.' : 'That milestone has no work to run: it is merged, or not started.', log: null, copied: false }, { start: null });
      return runs.view(project);
    }
    await runs.stopNow(project, recipe);
    const { core, log } = runs.deps;
    const now = () => core.clock.now();
    const host = hostOf(recipe.url);
    const parts = stepsOf(recipe);
    const compose = composeCommand(recipe.start);
    const start: ProductStart = { beganAt: now(), steps: rowsOf(parts), lastGoodMs: runs.row(project)?.goodMs ?? null, tookMs: null, failure: null, note: null };
    if (recipe.url) {
      start.steps.push({ name: stepNames.answer(host), shown: null, state: 'ahead', startedAt: null, endedAt: null, line: null, services: false, address: true });
    }
    const base = { target, folder, url: recipe.url ?? null, copied: false };
    // Its address taken before anything runs: by its own containers left from an earlier start (stopped, and said),
    // or by another program (one started by hand and forgotten): its start would fail unseen, and the page shown
    // would be that program's, so it is named and the owner decides
    let holder = await portHolder(runs, recipe.url);
    if (holder && compose) {
      const listed = await runs.deps.commands.run({ cwd: folder, command: `${compose} ps --format json`, timeoutMs: 20_000, tailChars: 200_000 });
      const port = holder.port;
      const own = listed.code === 0 && psRows(listed.tail).some((row) => String(row.State ?? '').toLowerCase() === 'running' && (row.Publishers ?? []).some((one) => Number(one.PublishedPort) === port));
      if (own) {
        const step: ProductStep = { name: stepNames.leftovers, shown: null, state: 'now', startedAt: now(), endedAt: null, line: `they held port ${port}`, services: false };
        start.steps.unshift(step);
        runs.save(project, { ...base, state: 'starting', reason: null, log: null }, { start });
        const stopped = await runs.deps.commands.run({ cwd: folder, command: recipe.stop, timeoutMs: RUN_MS });
        Object.assign(step, { state: 'done', endedAt: now() });
        holder = await portHolder(runs, recipe.url);
        start.note = holder ? null : leftoversNote(path.basename(project), port);
        log.info('product.leftovers_stopped', { port, code: stopped.code, freed: !holder });
      }
    }
    if (holder) {
      const at = now();
      start.steps = [{ name: stepNames.free(host), shown: null, state: 'failed', startedAt: null, endedAt: at, line: null, services: false }, ...start.steps.filter((step) => step.name !== stepNames.leftovers).map((step) => ({ ...step, state: 'skipped' as const }))];
      const what = failureWhat({ kind: 'port', step: undefined, waiting: [], holder, host });
      start.failure = { kind: 'port', what, at, step: 0, service: null, waiting: [], lines: '', found: null, looking: false, holder };
      runs.save(project, { ...base, state: 'failed', reason: what.replace(/\.$/, ''), log: null }, { start });
      log.info('product.port_taken', { port: holder.port });
      return runs.view(project);
    }
    // A trial run (a milestone's, a slice's): on a copy of the owner's content, never the real thing
    const copied = folder !== project && runs.copyContent(project, folder, recipe.content ?? []);
    Object.assign(base, { copied });
    const guessed = runs.guessed(project);
    log.info('product.starting', { target: target === MAIN_TARGET ? MAIN_TARGET : target.startsWith('slice:') ? 'slice' : 'milestone', steps: parts.length });

    // The steps as the output says them: a marker before each part (one part needs none), and Docker Compose's own
    // lines for when its images are built and its services start
    const rows = parts.flatMap((part, index) => part.rows.map((row) => ({ part: index, phase: row.phase })));
    const offset = start.steps.length - rows.length - (recipe.url ? 1 : 0);
    const stepAt = (index: number) => start.steps[offset + index];
    let current = -1;
    const begin = (index: number) => {
      for (let earlier = 0; earlier < index; earlier++) {
        const step = stepAt(earlier);
        if (step.state === 'now' || step.state === 'ahead') {
          Object.assign(step, { state: 'done', startedAt: step.startedAt ?? now(), endedAt: now() });
        }
      }
      current = index;
      Object.assign(stepAt(index), { state: 'now', startedAt: now() });
    };
    let saved = 0;
    let soon: NodeJS.Timeout | undefined;
    const flush = () => {
      soon = undefined;
      saved = now();
      if (runs.row(project)?.state === 'starting') {
        runs.save(project, { ...base, state: 'starting', reason: null, log: null }, { start });
      }
    };
    const later = () => {
      if (!soon) {
        soon = setTimeout(flush, Math.max(0, 250 - (now() - saved)));
      }
    };
    let pending = '';
    const heard = (chunk: string) => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop() ?? '';
      for (const raw of lines) {
        const line = plainLine(raw);
        const mark = line.startsWith(STEP_MARK) ? Number(line.slice(STEP_MARK.length).trim()) : NaN;
        if (!Number.isNaN(mark)) {
          const first = rows.findIndex((row) => row.part === mark);
          if (first >= 0) {
            begin(first);
          }
          continue;
        }
        if (!line.trim() || current < 0) {
          continue;
        }
        if (rows[current]?.phase === 'build' && SERVICES_BEGIN.test(line)) {
          begin(current + 1);
        }
        stepAt(current).line = line.trim().slice(0, 400);
      }
      later();
    };
    begin(0);
    runs.live.delete(project);
    runs.save(project, { ...base, state: 'starting', reason: null, log: null }, { start });
    // (its services, read every 2 s while it starts: each one's state, health and latest line)
    let reading = false;
    const read = async () => {
      if (!compose || reading) {
        return;
      }
      reading = true;
      try {
        const services = await readServices(runs, project, folder, recipe, true);
        if (services && JSON.stringify(services) !== JSON.stringify(runs.live.get(project))) {
          runs.live.set(project, services);
          core.emit({ table: 'product_runs', op: 'update', id: project });
        }
      } finally {
        reading = false;
      }
    };
    const servicesTimer = setInterval(() => void read().catch(() => undefined), runs.deps.timing?.servicesMs ?? 2000);
    try {
      const result = await runs.deps.commands.run({ cwd: folder, command: parts.length > 1 ? markedCommand(parts) : recipe.start, timeoutMs: RUN_MS, onOutput: heard });
      if (pending) {
        heard('\n');
      }
      clearTimeout(soon);
      const tail = withoutMarks(result.tail);
      const failed = result.code !== 0;
      if (!failed) {
        for (let index = 0; index < rows.length; index++) {
          const step = stepAt(index);
          if (step.state !== 'done') {
            Object.assign(step, { state: 'done', startedAt: step.startedAt ?? now(), endedAt: now() });
          }
        }
        // Running only once its address answers: asked every second, for as long as its recipe allows
        const answer = start.steps.find((step) => step.address);
        let answered = !answer;
        if (answer && recipe.url) {
          Object.assign(answer, { state: 'now', startedAt: now() });
          runs.save(project, { ...base, state: 'starting', reason: null, log: tail }, { start });
          const until = now() + (recipe.waitS ?? ANSWER_S) * 1000;
          const answers = runs.deps.answers ?? httpAnswers;
          while (!answered && !runs.cancelled.has(project) && now() < until && now() - start.beganAt < RUN_MS) {
            answered = await answers(recipe.url).catch(() => false);
            if (!answered) {
              await new Promise((resolve) => setTimeout(resolve, runs.deps.timing?.answerMs ?? 1000));
            }
          }
          if (answered) {
            Object.assign(answer, { state: 'done', endedAt: now() });
          }
        }
        if (answered) {
          // (a start Relay guessed is proved by its first Run that answers: a guess no longer)
          if (guessed) {
            runs.markGuessed(project, false);
          }
          start.tookMs = now() - start.beganAt;
          runs.save(project, { ...base, state: 'running', reason: null, log: tail }, { start });
          core.run('UPDATE product_runs SET good_ms = ? WHERE project = ?', start.tookMs, project);
          log.info('product.started', { ok: true, ms: start.tookMs });
          return runs.view(project);
        }
        if (runs.cancelled.has(project)) {
          // (Stop was pressed while it waited for its address: what it started is stopped next, by Stop)
          runs.save(project, { ...base, state: 'running', reason: null, log: tail }, { start });
          return runs.view(project);
        }
      }
      // It failed: where, and what Docker Compose says of its services, before anything is said
      clearInterval(servicesTimer);
      const services = compose ? await readServices(runs, project, folder, recipe, true) : undefined;
      if (services) {
        runs.live.set(project, services);
      }
      const bad = services?.find((service) => service.health === 'unhealthy' || (service.state === 'exited' && service.exitCode !== 0));
      const kind: StartFailure['kind'] = result.timedOut ? 'timeout' : !failed ? 'address' : bad ? 'service' : 'step';
      const at = start.steps.findIndex((step) => step.state === 'now');
      const where = at >= 0 ? at : start.steps.findIndex((step) => step.state === 'ahead');
      start.steps.forEach((step, index) => {
        if (index === where) {
          Object.assign(step, { state: 'failed', startedAt: step.startedAt ?? now(), endedAt: now() });
        } else if (step.state === 'now' || step.state === 'ahead') {
          Object.assign(step, { state: 'skipped' });
        }
      });
      const waiting = kind === 'service' ? (services ?? []).filter((service) => service.state === 'waiting').map((service) => service.name) : [];
      const lines = bad ? (await lastLinesOf(runs, folder, compose, bad.name)) || lastLinesOfText(tail) : lastLinesOfText(tail);
      const what = failureWhat({ kind, step: start.steps[where], service: bad, waiting, host, lastLine: lastLine(tail), waitS: recipe.waitS ?? ANSWER_S });
      start.failure = { kind, what, at: now(), step: where >= 0 ? where : null, service: bad?.name ?? null, waiting, lines, found: null, looking: !!runs.deps.ask && !guessed, holder: null };
      // (one Relay guessed says so, and Lead is asked to correct it, adding.ts, instead of reading it for the owner)
      runs.save(project, { ...base, state: 'failed', reason: guessed ? `${GUESS_FAILED} ${what.replace(/\.$/, '')}. Lead is asked to correct it` : what.replace(/\.$/, ''), log: tail }, { start });
      log.info('product.started', { ok: false, kind, code: result.code, timedOut: result.timedOut, guessed });
      if (!guessed) {
        diagnose(runs, project, recipe, start);
      }
      return runs.view(project);
    } finally {
      clearInterval(servicesTimer);
      clearTimeout(soon);
      if (runs.row(project)?.state !== 'failed') {
        runs.live.delete(project);
      }
    }
  });
}

/**
 * A failed start is read by Lead before the owner is asked (the owner's rule: never a bare Retry): what it printed,
 * and the failing service's last lines, with its normal tools to look, and nothing changed. Its few plain words are
 * the failure box's "What Lead found". Done in the background: the start has already said it failed.
 */
function diagnose(runs: ProductRunsHost, project: string, recipe: RunRecipe, start: ProductStart): void {
  const ask = runs.deps.ask;
  const failure = start.failure;
  if (!ask || !failure) {
    return;
  }
  const step = failure.step !== null ? start.steps[failure.step] : undefined;
  const text = [
    `Starting this project's product failed. ${failure.what}`,
    `Its start command: ${recipe.start}`,
    step ? `It failed at the step "${step.name}".` : '',
    failure.service ? `The last lines ${failure.service} printed:\n\n${failure.lines}` : `The end of what it printed:\n\n${failure.lines}`,
    `The end of the start's whole output:\n\n${runs.logOf(project).slice(-3000)}`,
    'Do not change anything, and do not start or stop anything. Look at what you need (its compose files, its scripts, its logs). Then say, in one or two plain sentences a person who does not code can follow, what went wrong and what would put it right. Nothing else.',
    NO_HAND_WORK,
  ]
    .filter(Boolean)
    .join('\n\n');
  const work = ask(project, text)
    .catch(() => undefined)
    .then((said) => {
      const row = runs.row(project);
      if (!row?.start?.failure || row.start.beganAt !== start.beganAt) {
        return;
      }
      const words = (said ?? '').replace(/\s+/g, ' ').trim().slice(0, 700);
      const read = { ...row.start, failure: { ...row.start.failure, found: words || null, looking: false } };
      runs.save(project, { target: row.target, folder: row.folder, state: row.state, url: row.url, reason: row.reason, log: row.log, copied: row.copied }, { start: read });
      runs.deps.log.info('product.diagnosed', { found: !!words });
    });
  const tracked: Promise<unknown> = work.finally(() => runs.reading.delete(tracked));
  runs.reading.add(tracked);
}

/**
 * A merge landed after the failed start shown, and changed nothing it involved (`ProductRefresh`): the box stays, and
 * says it is from before that merge.
 */
export function markFailureBefore(runs: ProductRunsHost, project: string, before: { after: string; at: number }): void {
  const row = runs.row(project);
  if (row?.state !== 'failed' || !row.start?.failure) {
    return;
  }
  runs.save(project, { target: row.target, folder: row.folder, state: row.state, url: row.url, reason: row.reason, log: row.log, copied: row.copied }, { start: { ...row.start, failure: { ...row.start.failure, before } } });
}

/** A service's last 20 lines, from Docker Compose. */
export async function lastLinesOf(runs: ProductRunsHost, folder: string, compose: string | undefined, name: string): Promise<string> {
  if (!compose || !/^[\w.-]+$/.test(name)) {
    return '';
  }
  const read = await runs.deps.commands.run({ cwd: folder, command: `${compose} logs --no-color --no-log-prefix --tail 20 ${name}`, timeoutMs: 20_000, tailChars: 20_000 });
  return read.code === 0 ? read.tail.trimEnd() : '';
}

/**
 * The product's services as Docker Compose has them, with health and each one's latest line (one `ps` and one
 * `logs --tail 1` for them all); `starting`, with the services not started yet said as waiting, and on what.
 */
export async function readServices(runs: ProductRunsHost, project: string, folder: string, recipe: RunRecipe, starting: boolean): Promise<ProductService[] | undefined> {
  const compose = composeCommand(recipe.start);
  if (!compose) {
    return undefined;
  }
  const [listed, logs] = await Promise.all([
    runs.deps.commands.run({ cwd: folder, command: `${compose} ps --all --format json`, timeoutMs: 20_000, tailChars: 200_000 }),
    runs.deps.commands.run({ cwd: folder, command: `${compose} logs --no-color --timestamps --tail 1`, timeoutMs: 20_000, tailChars: 200_000 }),
  ]);
  if (listed.code !== 0) {
    return undefined;
  }
  let known = runs.configs.get(project);
  if (!known || known.start !== recipe.start) {
    const read = await runs.deps.commands.run({ cwd: folder, command: `${compose} config --format json`, timeoutMs: 20_000, tailChars: 500_000 });
    known = { start: recipe.start, config: read.code === 0 ? composeConfig(read.tail) : undefined };
    runs.configs.set(project, known);
  }
  return servicesOf(psRows(listed.tail), lastLines(logs.code === 0 ? logs.tail : ''), known.config, starting);
}

/** What already listens on the port of a product's address on this computer, if anything does. */
export async function portHolder(runs: ProductRunsHost, url: string | undefined): Promise<{ port: number; pid: string; command: string } | undefined> {
  const address = url ? /^\w+:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d+))?/i.exec(url) : null;
  const port = address?.[2] ? Number(address[2]) : undefined;
  if (!port) {
    return undefined;
  }
  const owner = await runs.deps.portOwner?.(port).catch(() => undefined);
  return owner ? { port, ...owner } : undefined;
}
