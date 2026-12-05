import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ProductService, MAIN_TARGET, type ProductView, type RunRecipe } from '../../shared/contracts/product';
import { composeCommand } from './startSteps';
import { COMPOSE, RUN_MS, type ProductRunsHost } from './productTypes';
import { readServices } from './productStart';
import { composeServices as composeServicesOf, lastLine } from './productCompose';

/** Stops the product wherever it runs from this folder (a copy about to be removed), with its own stop command. */
export async function stopIfFrom(host: ProductRunsHost, folder: string): Promise<void> {
  const rows = host.deps.core.all<{ project: string; folder: string; state: string }>('SELECT project, folder, state FROM product_runs');
  for (const row of rows.filter((one) => path.resolve(one.folder) === path.resolve(folder) && (one.state === 'running' || one.state === 'starting'))) {
    await host.stop(row.project);
  }
}

/**
 * The product's services, each with its state and port. With Docker Compose (its start command says so), read from
 * `docker compose ps`; otherwise the product itself is the one service, "app", standing as its run does.
 */
export async function services(host: ProductRunsHost, project: string): Promise<ProductService[]> {
  const { recipe } = host.recipe(project);
  const run = host.view(project).run;
  // (while a start of Relay's own is under way: what it read last, every 2 s; after one failed, read again with
  // the services it never started said as waiting)
  const live = host.live.get(project);
  if (live && run?.state === 'starting') {
    return live;
  }
  const listed = recipe && COMPOSE.test(recipe.start) ? await readServices(host, project, host.row(project)?.folder ?? project, recipe, run?.state === 'starting' || run?.state === 'failed') : undefined;
  if (listed) {
    return listed;
  }
  if (!recipe) {
    return [];
  }
  const port = run?.url ? Number(/:(\d+)/.exec(run.url.replace(/^\w+:\/\//, ''))?.[1] ?? '') || null : null;
  const state = run?.state === 'running' ? 'running' : run?.state === 'starting' ? 'starting' : run?.state === 'failed' ? 'exited' : 'stopped';
  return [{ name: 'app', state, port, exitCode: null }];
}

/** Docker Compose's own list of the product's services; undefined when it cannot be read (Docker is not running). */
export async function composeServices(host: ProductRunsHost, project: string): Promise<ProductService[] | undefined> {
  const { recipe } = host.recipe(project);
  const compose = (recipe && composeCommand(recipe.start)) ?? 'docker compose';
  const listed = await host.deps.commands.run({ cwd: host.row(project)?.folder ?? project, command: `${compose} ps --all --format json`, timeoutMs: 20_000, tailChars: 200_000 });
  return listed.code === 0 ? composeServicesOf(listed.tail) : undefined;
}

/** A service's log, newest last: Docker Compose's last 300 lines of it, or what the product's start printed. */
export async function serviceLog(host: ProductRunsHost, project: string, name: string): Promise<string> {
  const { recipe } = host.recipe(project);
  if (recipe && COMPOSE.test(recipe.start) && name !== 'app' && /^[\w.-]+$/.test(name)) {
    const read = await host.deps.commands.run({ cwd: host.row(project)?.folder ?? project, command: `${composeCommand(recipe.start) ?? 'docker compose'} logs --no-color --no-log-prefix --tail 300 ${name}`, timeoutMs: 20_000, tailChars: 200_000 });
    return read.tail;
  }
  return host.logOf(project);
}

/** Restarts one service (Docker Compose's own restart), or the whole product for "app". A problem in a line, or null. */
export async function restartService(host: ProductRunsHost, project: string, name: string): Promise<string | null> {
  const { recipe } = host.recipe(project);
  if (!recipe) {
    return 'Relay does not know how to run this project yet.';
  }
  if (COMPOSE.test(recipe.start) && name !== 'app' && /^[\w.-]+$/.test(name)) {
    const done = await host.deps.commands.run({ cwd: host.row(project)?.folder ?? project, command: `${composeCommand(recipe.start) ?? 'docker compose'} restart ${name}`, timeoutMs: RUN_MS });
    return done.code === 0 ? null : lastLine(done.tail) || `it ended with exit code ${done.code ?? 'none'}`;
  }
  const run = await host.start(project, host.row(project)?.target ?? MAIN_TARGET);
  return run.run?.state === 'failed' ? (run.run.reason ?? 'it did not start') : null;
}

/**
 * Stops what is running for the project: Relay's own run of it, or one started outside Relay, with the same stop
 * command from the project's folder. Whether that stopped one Relay did not start is looked at again before the
 * answer: still up, the answer says so (`run.outside`).
 */
export function stop(host: ProductRunsHost, project: string): Promise<ProductView> {
  // (a start that waits for its address stops waiting: Stop is not held behind it)
  host.cancelled.add(project);
  return host.inTurn(project, async () => {
    host.cancelled.delete(project);
    const { recipe } = host.recipe(project);
    if (recipe) {
      const state = host.row(project)?.state;
      const own = state === 'running' || state === 'starting' || state === 'failed';
      if (!own && (await host.standing(project)).outside) {
        host.save(project, { target: MAIN_TARGET, folder: project, state: 'stopping', url: recipe.url ?? null, reason: null, log: null, copied: false });
        const result = await host.deps.commands.run({ cwd: project, command: recipe.stop, timeoutMs: RUN_MS });
        host.save(project, { target: MAIN_TARGET, folder: project, state: 'stopped', url: recipe.url ?? null, reason: null, log: result.tail, copied: false });
        host.deps.log.info('product.stopped', { code: result.code, outside: true });
      } else {
        await host.stopNow(project, recipe);
      }
    }
    return host.seen(project);
  });
}

/** Stops what is running when it is this target: a slice that was approved or sent back is no longer what is shown. */
export function stopIf(host: ProductRunsHost, project: string, target: string): Promise<ProductView> {
  const row = host.row(project);
  return row?.target === target && (row.state === 'running' || row.state === 'starting') ? host.stop(project) : Promise.resolve(host.view(project));
}

/** The ready copy a job's work is in, when it has one. */
export function copyOf(host: ProductRunsHost, runId: string | null): string | undefined {
  return runId ? host.deps.worktrees()?.list().find((worktree) => worktree.runId === runId && worktree.state === 'ready')?.path : undefined;
}

export async function stopNow(host: ProductRunsHost, project: string, recipe: RunRecipe): Promise<void> {
  const row = host.row(project);
  if (!row || (row.state !== 'running' && row.state !== 'starting' && row.state !== 'failed')) {
    return;
  }
  // (said while its stop command runs: stopping can take a while, and a Start that waits on it would look like nothing happened)
  if (row.state !== 'failed') {
    host.save(project, { target: row.target, folder: row.folder, state: 'stopping', url: row.url, reason: null, log: row.log, copied: row.copied });
  }
  // (a failed start may have left part of it up: stopped all the same; its folder may be gone with its milestone)
  const result = fs.existsSync(row.folder) ? await host.deps.commands.run({ cwd: row.folder, command: recipe.stop, timeoutMs: RUN_MS }) : { code: 0, tail: '', timedOut: false };
  host.save(project, { target: row.target, folder: row.folder, state: 'stopped', url: row.url, reason: null, log: result.tail || row.log, copied: row.copied });
  host.deps.log.info('product.stopped', { code: result.code });
}

/** The folder a target runs from: the project itself, a milestone's own worktree, or the copy a slice was built in. */
export function folderOf(_host: ProductRunsHost, project: string, target: string): string | undefined {
  if (target === MAIN_TARGET) {
    return project;
  }
  return undefined;
}
