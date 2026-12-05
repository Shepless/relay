import type { RelayActions } from '../runtime/orchestration/relayActions';
import type { Recipe } from '../shared/contracts/core';
import { MAIN_TARGET, type RunRecipe } from '../shared/contracts/product';
import type { RelayChange } from '../shared/relayChanged';
import { BUILD_FIELDS, RUN_FIELDS } from './agentSettingTools';
import { refused, runCard, said, section, type AgentTextParts } from './agentToolsText';

/** What the product tools reach of `agentTools`' closure. */
export interface ProductParts extends AgentTextParts {
  rootOf: () => string | undefined;
  tell: (sessionId: string, change: RelayChange) => string;
}

/** The product's run, services and backups, and the run and build recipes (moved out of `agentTools`). */
export function agentProductTools(parts: ProductParts): Pick<RelayActions, 'services' | 'backups' | 'product' | 'saveRunRecipe' | 'saveBuildRecipe'> {
  const { runtime, plan, rootOf, tell } = parts;
  return {
  async services(_who, input) {
    const services = await plan.runServices();
    if (!services.length) {
      return refused('the product has no services Relay can see: Relay does not know how to run it yet, or it has never been started');
    }
    if (input.do === 'list') {
      return said(services.map((service) => `- ${service.name}: ${service.state}${service.port ? `, port ${service.port}` : ''}${service.exitCode !== null ? `, exit code ${service.exitCode}` : ''}`).join('\n'));
    }
    const service = services.find((candidate) => candidate.name === input.name);
    if (!service) {
      return refused(`there is no service "${input.name ?? ''}". The services: ${services.map((candidate) => candidate.name).join(', ')}`);
    }
    if (input.do === 'log') {
      const log = await plan.runServiceLog(service.name);
      return said(log.trim() ? `${service.name}'s log, newest last:\n${log.slice(-8000)}` : `${service.name} has printed nothing.`);
    }
    const problem = await plan.runRestartService(service.name);
    return problem ? refused(problem) : said(`${service.name} is restarted. Tell the user.`);
  },
  async backups(_who, input) {
    const view = await plan.runGet();
    if (input.do === 'now') {
      const problem = await plan.runBackup();
      return problem ? refused(problem) : said("The user's data is backed up. They can restore it from Run › Your data.");
    }
    const backups = view.backups ?? [];
    const where = view.recipe?.content?.length ? view.recipe.content.join(', ') : view.recipe?.backup ? 'its database, with its own backup command' : '';
    return said(
      [
        where ? `What is backed up: ${where}. A backup is taken before any work goes into the project.` : 'Relay does not know where the product keeps its data yet, so nothing is backed up. Lead can set it with run_recipe_save ("content", or "backup" and "restore").',
        backups.length ? `The last ${backups.length}, newest first, each by its id (only the user's own click restores one):` : 'No backups yet.',
        ...backups.map((backup) => `- ${backup.id} (${new Date(backup.at).toISOString().slice(0, 16).replace('T', ' ')}): ${backup.why}`),
      ].join('\n'),
    );
  },
  async product(who, input) {
    const view = await plan.runGet();
    const titleOf = (key: string) => view.targets.find((target) => target.key === key)?.title ?? key;
    const running = view.run && view.run.state !== 'stopped' && view.run.state !== 'failed' ? view.run : null;
    if (input.do === 'status') {
      return said(
        [
          view.recipe ? `Started with: ${view.recipe.start}` : `Relay does not know how to run this project yet${view.problem ? `: ${view.problem}` : '.'}`,
          view.run ? `Now: ${titleOf(view.run.target)} is ${view.run.state}${view.run.outside ? ' (started outside Relay)' : ''}${view.run.url ? ` at ${view.run.url}` : ''}${view.run.reason ? ` (${view.run.reason})` : ''}.` : 'Now: nothing is running.',
          ...section('What can be started (give the part before the colon as target)', view.targets.map((target) => `- ${target.key}: ${target.title}`)),
        ].join('\n'),
      );
    }
    if (input.do === 'log') {
      const log = await plan.runLogText();
      return said(log.trim() ? log.slice(-6000) : 'There is no log: nothing has been run.');
    }
    if (input.do === 'refresh') {
      const done = await plan.runRefresh(input.paths);
      return done.ok ? said(`${done.text}. Tell the user in a line.`) : refused(done.text);
    }
    // (the recipe's commands not allowed yet: the owner allows them on a card here, and their click runs it)
    if (input.do === 'restart') {
      const asking = view.recipe ? runCard(parts, who, view.recipe, 'restart') : undefined;
      if (asking) {
        return asking;
      }
      const problem = await plan.runRestart(true);
      return problem ? refused(problem) : said('The product is stopped and started again. Tell the user; ask for status to see when it is up.');
    }
    if (input.do === 'stop') {
      if (!running) {
        return refused('nothing is running');
      }
      const asking = running.outside && view.recipe ? runCard(parts, who, view.recipe, 'stop') : undefined;
      if (asking) {
        return asking;
      }
      const problem = await plan.runStop(true);
      return problem ? refused(problem) : said(`${titleOf(running.target)} is stopped.`);
    }
    if (!view.recipe) {
      return refused(view.problem ?? 'Relay does not know how to run this project yet. It is set in Relay\'s records (run.json): Lead sets it with run_recipe_save, or the user on the Run page.');
    }
    const target = input.target ?? MAIN_TARGET;
    if (!view.targets.some((candidate) => candidate.key === target)) {
      return refused(`"${target}" cannot be run. What can: ${view.targets.map((candidate) => candidate.key).join(', ') || 'nothing yet'}`);
    }
    const asking = runCard(parts, who, view.recipe, 'start', target);
    if (asking) {
      return asking;
    }
    const problem = await plan.runStart(target, true);
    if (problem) {
      return refused(problem);
    }
    const now = (await plan.runGet()).run;
    return now && now.target === target && now.state !== 'stopped' && now.state !== 'failed'
      ? said(`${titleOf(target)} is ${now.state === 'running' ? 'running' : 'starting'}${now.url ? ` at ${now.url}` : ''}. Tell the user; ask for status to see when it is up.`)
      : refused(now?.state === 'failed' ? `it could not be started: ${now.reason ?? 'no reason was given'}` : 'it was not started');
  },
  async saveRunRecipe(who, input) {
    const root = rootOf();
    if (!root) {
      return refused('no project folder is open');
    }
    const { prove, ...given } = input;
    const changes = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined));
    const before = runtime.product.recipe(root).recipe;
    if (!Object.keys(changes).length) {
      return refused('say what changes: start, stop, url, content, backup, restore or refresh');
    }
    if (!before && (!changes.start || !changes.stop)) {
      return refused('Relay does not know how to run this project yet, so give both its start and its stop command');
    }
    const next = { ...(before ?? {}), ...changes } as RunRecipe;
    const fields = Object.keys(changes).map((key) => RUN_FIELDS[key] ?? key);
    if (!prove) {
      const saved = await runtime.product.saveRecipe(root, next);
      if (saved.problem) {
        return refused(`nothing was saved: ${saved.problem}`);
      }
      return said(`${tell(who.sessionId, { kind: 'run_recipe', fields })} The previous way is kept, to be put back. It is used the next time the product is started (product_run); tell the user.`);
    }
    // (commands the owner has not allowed yet: a card first, and nothing changed until their click; then it is proved)
    const running = (await plan.runGet()).run;
    const asking = before && running?.outside && running.state !== 'stopped' && running.state !== 'failed' ? runCard(parts, who, before, 'stop', MAIN_TARGET, 'Save the run recipe again with prove now.') : runCard(parts, who, next, undefined);
    if (asking) {
      return asking;
    }
    // Proved: stopped with the commands that started it, the new ones saved and started through the Run path. A
    // start that fails puts the previous way back (`putBackRecipe`), and that is started again
    const startedOrWhy = async (): Promise<string | null> => {
      const problem = await plan.runStart(MAIN_TARGET, true);
      const now = (await plan.runGet()).run;
      return problem ?? (now && now.target === MAIN_TARGET && (now.state === 'running' || now.state === 'starting') ? null : now?.state === 'failed' ? (now.reason ?? 'it did not start') : 'it did not start');
    };
    if (before) {
      const stopped = await plan.runStop(true);
      if (stopped) {
        return refused(`the product could not be stopped first, so nothing was changed: ${stopped}`);
      }
    }
    const saved = await runtime.product.saveRecipe(root, next);
    if (saved.problem) {
      const again = before ? await startedOrWhy() : null;
      return refused(`nothing was saved: ${saved.problem}${before ? (again ? ` It was stopped to prove it, and starting it again the previous way failed: ${again}` : ' It is running the previous way again.') : ''}`);
    }
    const failed = await startedOrWhy();
    if (!failed) {
      return said(`${tell(who.sessionId, { kind: 'run_recipe', fields, proved: 'started' })} Tell the user it is running with the new commands.`);
    }
    // (what the failed start left up is stopped with its own stop command, before the previous way is put back)
    await plan.runStop(true);
    if (!runtime.product.putBackRecipe(root)) {
      return refused(`it is saved, but the product did not start with it: ${failed}. There was no previous way to put back.`);
    }
    const again = await startedOrWhy();
    tell(who.sessionId, { kind: 'run_recipe', fields, proved: 'put_back' });
    return refused(`it did not start with the new commands: ${failed}. Relay put the previous way back${again ? `, and starting it that way failed too: ${again}` : ', and it is running that way again'}.`);
  },
  async saveBuildRecipe(who, input) {
    const root = rootOf();
    if (!root) {
      return refused('no project folder is open');
    }
    const changes = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
    if (!Object.keys(changes).length) {
      return refused('say what changes: install, test, link, copy, ports or data');
    }
    const base: Omit<Recipe, 'source'> = runtime.newCore.baselineOf(root)?.recipe ?? { install: [], test: null, link: [], copy: [], ports: [], data: [] };
    const test = input.test === undefined ? base.test : /^none$/i.test(input.test.trim()) ? null : input.test.trim();
    const next: Omit<Recipe, 'source'> = { install: input.install ?? base.install, test, link: input.link ?? base.link, copy: input.copy ?? base.copy, ports: input.ports ?? base.ports, data: input.data ?? base.data };
    const fields = Object.keys(changes).map((key) => BUILD_FIELDS[key] ?? key);
    const done = await runtime.newCore.saveRecipe(root, next);
    const kept = done.baseline?.recipe?.test;
    // (the owner's own `check-command:` in the rules names the test command, whatever was given)
    const theirs = input.test !== undefined && done.baseline?.recipe && kept !== next.test ? ` The project's rules name ${kept ? `\`${kept}\`` : 'no test command'} as its tests, and that is what Relay runs.` : '';
    if (done.problem) {
      if (done.baseline) {
        tell(who.sessionId, { kind: 'build_recipe', fields, passed: false });
      }
      const tail = done.baseline?.tail?.trim() ? `\n\nThe end of its output:\n\`\`\`\n${done.baseline.tail.trim().slice(-1500)}\n\`\`\`` : '';
      return refused(`${done.baseline ? 'it did not pass the check that the project can be built, so the previous recipe stays' : 'nothing was saved'}: ${done.problem}${theirs}${tail}`);
    }
    return said(`${tell(who.sessionId, { kind: 'build_recipe', fields, passed: true, tookMs: done.baseline?.tookMs ?? undefined })}${theirs}`);
  },
  };
}
