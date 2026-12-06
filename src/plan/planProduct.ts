import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { MAIN_TARGET, type ProductService, type ProductView, type RunRecipe } from '../shared/contracts/product';
import { RUN_NOT_ALLOWED, type PlanHost } from './planTypes';

/**
 * The run recipe's commands the user has allowed Relay to run (asked again when they change): stored in
 * `runtime.consents` (`standing_answers`) so they appear in Settings › Standing answers and `project_setup`,
 * with fallback migration from legacy `relay.run.allowed`.
 */
const RUN_ALLOWED = 'relay.run.allowed';
const runConsentKey = (folder: string, recipe: { start: string; stop: string }): string => `run:${createHash('sha256').update(`${folder}\0${recipe.start}\n${recipe.stop}`).digest('hex').slice(0, 24)}`;
const runConsentLabel = (folder: string, recipe: { start: string; stop: string }): string => `Run ${path.basename(folder)} (${recipe.start})`;

/** Running the product (Home's "Run the product", Product › Services, Your data): the plan service's methods for it. */
export function productActs(host: PlanHost) {
  const legacyAllowedRuns = (): string[] => ((kept) => (Array.isArray(kept) ? kept.filter((one): one is string => typeof one === 'string') : typeof kept === 'string' ? [kept] : []))(host.env.state.get<unknown>(RUN_ALLOWED));
  const commandsAllowed = (recipe: { start: string; stop: string }): boolean => {
    const root = host.rootOf();
    if (root) {
      const key = runConsentKey(root, recipe);
      // Explicit consent check (`get === 'allow'`), never bypassed by `permissions: 'auto'`
      if (host.runtime.consents.get(key) === 'allow') {
        return true;
      }
      const asked = `${recipe.start}\n${recipe.stop}`;
      const legacy = legacyAllowedRuns();
      if (legacy.includes(asked)) {
        host.runtime.consents.set(key, runConsentLabel(root, recipe), 'allow');
        const rest = legacy.filter((one) => one !== asked);
        host.env.state.set(RUN_ALLOWED, rest.length ? rest : undefined);
        return true;
      }
      return false;
    }
    return legacyAllowedRuns().includes(`${recipe.start}\n${recipe.stop}`);
  };
  const allowCommands = (recipe: { start: string; stop: string }): void => {
    const root = host.rootOf();
    if (root) {
      host.runtime.consents.set(runConsentKey(root, recipe), runConsentLabel(root, recipe), 'allow');
      return;
    }
    const asked = `${recipe.start}\n${recipe.stop}`;
    host.env.state.set(RUN_ALLOWED, [...legacyAllowedRuns().filter((one) => one !== asked), asked].slice(-5));
  };
  /**
   * The recipe's commands are run only once the owner has allowed them, asked once and again when they change: for a
   * start, and for stopping a product Relay did not start. Asked in the app's dialog only when the owner clicked; an
   * agent's run (`byAgent`) is never asked in a dialog: its card in the chat is the asking (`allowCommands`).
   */
  const allowRun = async (recipe: { start: string; stop: string }, byAgent = false): Promise<boolean> => {
    if (commandsAllowed(recipe)) {
      return true;
    }
    if (byAgent) {
      return false;
    }
    const allowed = await host.env.confirm({ message: 'Run this project with these commands?', detail: `To start it:\n${recipe.start}\n\nTo stop it:\n${recipe.stop}\n\nRelay runs them for you from now on. You are asked again if they change.`, action: 'Allow' });
    if (allowed) {
      allowCommands(recipe);
    }
    return allowed;
  };
  return {
    /** Home's "Run the product": the recipe, what can be run, and what is running. */
    async runGet(): Promise<ProductView> {
      const root = host.rootOf();
      const view = root ? await host.runtime.request('product.get', { project: root }) : undefined;
      return view?.ok ? view.value : { recipe: null, problem: null, targets: [], run: null };
    },
    /** Whether the owner has allowed Relay to run these commands (an agent puts a card up before it runs them). */
    commandsAllowed,
    /** The owner's click on an agent's card allowed these commands, exactly as the card showed them. */
    allowCommands,
    /**
     * Starts the product from main or a milestone. The recipe's commands are run only once the user has allowed them
     * (asked again when they change); for an agent (`byAgent`) never in a dialog: not allowed yet is a problem, said.
     */
    async runStart(target: string, byAgent = false): Promise<string | null> {
      const root = host.rootOf();
      const view = root ? await host.runtime.request('product.get', { project: root }) : undefined;
      if (!root || !view?.ok || !view.value.recipe) {
        return view?.ok ? (view.value.problem ?? 'Relay does not know how to run this project yet.') : 'Open a project folder first.';
      }
      if (!(await allowRun(view.value.recipe, byAgent))) {
        return byAgent ? RUN_NOT_ALLOWED : null;
      }
      const started = await host.runtime.request('product.start', { project: root, target });
      host.changed();
      return started.ok ? null : (started.error.issues[0] ?? 'It could not be started.');
    },
    async runStop(byAgent = false): Promise<string | null> {
      const root = host.rootOf();
      const before = root ? await host.runtime.request('product.get', { project: root }) : undefined;
      // (one Relay did not start is stopped with the project's stop command: allowed first, as its start is)
      if (before?.ok && before.value.run?.outside && before.value.recipe && !(await allowRun(before.value.recipe, byAgent))) {
        return byAgent ? RUN_NOT_ALLOWED : null;
      }
      const stopped = root ? await host.runtime.request('product.stop', { project: root }) : undefined;
      host.changed();
      if (!stopped?.ok) {
        return 'It could not be stopped.';
      }
      // (what was found, never a bare "try again": its stop command ran, and it is still up)
      return stopped.value.run?.outside ? `It is still running. Relay ran its stop command (${stopped.value.recipe?.stop ?? 'none'}), and that did not stop what was started outside Relay. Stop it where you started it.` : null;
    },
    /** Opens the running product in the browser. */
    async runOpen(): Promise<void> {
      const root = host.rootOf();
      const view = root ? await host.runtime.request('product.get', { project: root }) : undefined;
      const url = view?.ok ? (view.value.run?.url ?? view.value.recipe?.url) : undefined;
      if (url) {
        await host.env.openExternal(url);
      }
    },
    /** The product's services (Product › Services). */
    async runServices(): Promise<ProductService[]> {
      const root = host.rootOf();
      const read = root ? await host.runtime.request('product.services', { project: root }) : undefined;
      return read?.ok ? read.value : [];
    },
    /** A service's log, newest last. */
    async runServiceLog(name: string): Promise<string> {
      const root = host.rootOf();
      const read = root ? await host.runtime.request('product.serviceLog', { project: root, name }) : undefined;
      return (read?.ok && read.value.log) || '';
    },
    /** Restarts one service, or the whole product ("app"). */
    async runRestartService(name: string): Promise<string | null> {
      const root = host.rootOf();
      const done = root ? await host.runtime.request('product.restartService', { project: root, name }) : undefined;
      host.changed();
      return done?.ok ? done.value.problem : 'It could not be restarted.';
    },
    /** Refreshes the running product now by the recipe's refresh rules: all, or those for the paths given. */
    async runRefresh(paths?: string[]): Promise<{ ok: boolean; text: string }> {
      const root = host.rootOf();
      const done = root ? await host.runtime.request('product.refresh', { project: root, ...(paths?.length ? { paths } : {}) }) : undefined;
      host.changed();
      return done?.ok ? done.value : { ok: false, text: 'no project folder is open' };
    },
    /** Backs up the owner's data now (Product › Your data). */
    async runBackup(): Promise<string | null> {
      const root = host.rootOf();
      const done = root ? await host.runtime.request('product.backup', { project: root }) : undefined;
      host.changed();
      return done?.ok ? done.value.problem : 'It could not be backed up.';
    },
    /** Puts the owner's data back from a backup, after asking: the product is stopped, and started again if it ran. */
    async runRestore(id: string): Promise<{ problem: string | null; cancelled?: boolean }> {
      const root = host.rootOf();
      const view = root ? await host.runtime.request('product.get', { project: root }) : undefined;
      const backup = view?.ok ? view.value.backups?.find((one) => one.id === id) : undefined;
      if (!root || !backup) {
        return { problem: 'That backup is not there any more.' };
      }
      const when = new Date(backup.at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      const sure = await host.env.confirm({ message: `Restore your data from ${when}?`, detail: `Relay stops the product, puts your data back as it was then (${backup.why}), and starts it again if it was running. Your data as it is now is backed up first, so this can be undone.`, action: 'Restore' });
      if (!sure) {
        return { problem: null, cancelled: true };
      }
      const done = await host.runtime.request('product.restore', { project: root, id });
      host.changed();
      return { problem: done.ok ? done.value.problem : 'It could not be restored.' };
    },
    /** Restarts the whole product: stopped with its stop command, then started again from the project. */
    async runRestart(byAgent = false): Promise<string | null> {
      const stopped = await host.calls.runStop(byAgent);
      return stopped ?? (await host.calls.runStart(MAIN_TARGET, byAgent));
    },
    /** What the last start or stop printed, beside the chat. */
    /** What starting the product printed, as text. */
    async runLogText(): Promise<string> {
      const root = host.rootOf();
      const read = root ? await host.runtime.request('product.log', { project: root }) : undefined;
      return (read?.ok && read.value.log) || 'It printed nothing.';
    },
    async runLog(): Promise<void> {
      const root = host.rootOf();
      const read = root ? await host.runtime.request('product.log', { project: root }) : undefined;
      await host.env.showText((read?.ok && read.value.log) || 'It printed nothing.', 'log');
    },
    /** Run › How it runs › Save: the recipe checked and saved by the engine's one rule (`ProductRuns.saveRecipe`). */
    async runSaveRecipe(recipe: RunRecipe): Promise<{ problem: string | null; field?: 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh' }> {
      const root = host.rootOf();
      if (!root) {
        return { problem: 'Open a project folder first.' };
      }
      const saved = await host.runtime.request('product.saveRecipe', { project: root, recipe });
      host.changed();
      return saved.ok ? saved.value : { problem: saved.error.issues[0] ?? 'It could not be saved.' };
    },
    /** "Restart it with the new command": stopped, then started with the saved recipe; the one before is put back when that fails. */
    async runRestartNew(): Promise<string | null> {
      const root = host.rootOf();
      const view = root ? await host.runtime.request('product.get', { project: root }) : undefined;
      if (!root || !view?.ok || !view.value.recipe) {
        return 'Relay does not know how to run this project yet.';
      }
      const stopped = await host.calls.runStop();
      if (stopped) {
        return stopped;
      }
      if (!(await allowRun(view.value.recipe))) {
        return null;
      }
      const started = await host.runtime.request('product.startNew', { project: root });
      host.changed();
      return started.ok ? null : (started.error.issues[0] ?? 'It could not be started.');
    },
    /**
     * "Let Lead fix it, then start again"on a start that failed (or, for its port, "Let Lead free the port, then
     * start"): Lead is given what failed, what it found and the last lines, in the project's chat. A change to the
     * project goes through a slice in Side Requests, never an edit of Lead's own; Lead starts the product again once it
     * is in, with product_run.
     */
    async runFix(): Promise<string | null> {
      const root = host.rootOf();
      const view = root ? await host.runtime.request('product.get', { project: root }) : undefined;
      const failure = view?.ok ? view.value.run?.start?.failure : undefined;
      // (a refresh after a merge that failed, on a product that still runs: "Let Lead fix the refresh")
      const refresh = view?.ok && view.value.run?.state === 'running' ? view.value.refresh : undefined;
      if (refresh?.failure) {
        return host.ask(
          [
            `After a merge, Relay refreshed the running product so that it runs the new code, and that failed. ${refresh.failure.what}`,
            refresh.failure.found ? `What you found when you read it: ${refresh.failure.found}` : '',
            refresh.failure.lines ? `The end of what it printed:\n\n${refresh.failure.lines.slice(-3000)}` : '',
            `What Relay does after a merge is the "refresh" of how the product runs: ${JSON.stringify(view?.ok ? (view.value.recipe?.refresh ?? []) : [])}.`,
            'Find out what stops it. If the rules are wrong, correct them with run_recipe_save (refresh). If the project itself must change (its scripts, its compose files), write that as a slice with slice_save in Side Requests and start it with slice_build; you never edit the project yourself. Then bring the product up to date: start it again with product_run (what runs is stopped first). Tell me in plain words what was wrong and what happens next.',
          ]
            .filter(Boolean)
            .join('\n\n'),
          'Fix the product\'s refresh',
          undefined,
          true,
        );
      }
      if (!view?.ok || view.value.run?.state !== 'failed' || !failure) {
        return 'The product has no failed start to fix.';
      }
      const recipe = view.value.recipe;
      const port = failure.kind === 'port' && failure.holder;
      return host.ask(
        (port
          ? [
              `Starting the product failed before anything ran: port ${port.port} is already in use by another program, ${port.command} (process ${port.pid}).`,
              `Find out what that program is. Stop it only if it belongs to this project (one of its own servers or containers, started by hand and left running); otherwise do not touch it, and tell me plainly what it is, so I can decide.`,
              'Once the port is free, start the product again with product_run.',
            ]
          : [
              `Starting the product failed. ${failure.what}`,
              recipe ? `Its start command: ${recipe.start}` : '',
              failure.found ? `What you found when you read it: ${failure.found}` : '',
              failure.lines ? `${failure.service ? `The last lines ${failure.service} printed` : 'The end of what it printed'}:\n\n${failure.lines.slice(-3000)}` : '',
              'Find out what stops it. If the project itself must change (its compose files, its scripts, its code, how it runs), write that as a slice with slice_save in Side Requests and start it with slice_build; you never edit the project yourself. If nothing in the project needs to change (a stale image, a leftover container), say what it was and what you did. Then start the product again with product_run, once the fix is in. Tell me in plain words what was wrong and what happens next.',
            ]
        )
          .filter(Boolean)
          .join('\n\n'),
        port ? 'Free the port and start the product' : 'Fix the product\'s start',
        undefined,
        true,
      );
    },
    /** Has Lead work out, once, how the project's product is run, and write it to .relay/run.json. Nothing is started. */
    runSetup: () =>
      host.ask(
        [
          'Work out how this project\'s product is started, so its owner can try it, and write that to `.relay/run.json`. Do not start, stop or install anything.',
          'Read what the project has: Docker and compose files, package scripts, a Makefile, the README. Then write `.relay/run.json` as JSON with these keys:',
          '- "start": one command that starts the product and RETURNS once it is up (with Docker, `docker compose up -d`; never a command that stays in the foreground).',
          '- "stop": the command that stops what "start" started (with Docker, `docker compose down`).',
          '- "url": the address the running product is opened at, if it has one.',
          '- "steps": a short plain name for each part of "start" between its `&&`, in order, as a person who does not code would say what it does ("Build its images and start its services", "Update the database"). Relay shows them as the steps of a start.',
          '- "content": paths inside the project where the product keeps its own content (a database file, an uploads folder). Relay backs these up before each new piece of work reaches the running product. Leave it out when the content is kept elsewhere (a Docker volume, a remote database) or you cannot tell.',
          '- "backup" and "restore": only when the data is kept in a database service rather than in files (Postgres in a Docker container, say). "backup" writes a backup of it into the folder named by the environment variable RELAY_BACKUP_DIR (for example `docker compose exec -T db pg_dump -Fc app > "$RELAY_BACKUP_DIR/db.dump"`); "restore" puts it back from that same folder. Try both on a throwaway copy if you can; leave them out when you cannot tell.',
          'Commit nothing. Then tell me, in a few lines: the two commands, the address, where the content is kept, and anything you were unsure of.',
        ].join('\n\n'),
        'Work out how to run this project',
      ),
  };
}
