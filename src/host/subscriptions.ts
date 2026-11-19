import * as os from 'node:os';
import * as vscode from 'vscode';
import { getAgentDefinitions } from '../config/AgentConfig';
import { fetchRegistry } from '../config/RegistryClient';
import { signInCli } from '../config/RunnerKind';
import { runnerKindOfCommand } from '../runtime/acp/dialects';
import type { Runtime } from '../runtime/Runtime';
import { buildSubscriptions, commandOfListed, runnerCatalogs, type SubscriptionFacts } from '../team/Subscriptions';

type RunnerConfig = { command: string; args?: string[]; env?: Record<string, string> };
const OPEN = new Set(['starting', 'idle', 'working', 'needs_user']);

/** The Subscriptions tab's side of the host: the AI tools in `relay.agents`, and adding and removing them. */
export function subscriptionsHost(runtime: Runtime, changed: () => void) {
  const asking = new Set<string>();
  const failed = new Set<string>();
  const runners = () => ({ ...vscode.workspace.getConfiguration('relay').get<Record<string, RunnerConfig>>('agents', {}) });
  const facts = (): SubscriptionFacts => {
    const set = runners();
    return {
      runners: set,
      kindOf: (runner) => runnerKindOfCommand(set[runner]?.command ?? '', set[runner]?.args ?? []),
      agents: [...getAgentDefinitions().values()].filter((definition) => !definition.variantOf),
      sessions: runtime.journal.listSessions().map((session) => ({
        runnerKind: session.runnerKind,
        open: OPEN.has(session.state),
        options: (Array.isArray(session.runner?.options) ? session.runner.options : []) as SubscriptionFacts['sessions'][number]['options'],
      })),
      usage: runtime.usage.list(),
      asked: Object.fromEntries(runtime.offered().map((entry) => [entry.name, entry.options as SubscriptionFacts['sessions'][number]['options']])),
      asking,
      failed,
    };
  };
  const save = (set: Record<string, RunnerConfig>) => vscode.workspace.getConfiguration('relay').update('agents', set, vscode.ConfigurationTarget.Global);

  /**
   * Asks each AI tool what it offers: the tool is started and closed again, no message is sent.
   * Every tool is asked at the same time, so the slowest one sets how long it takes, not the sum.
   * Run as soon as Relay is up, every 15 minutes, when a tool is added, and on request.
   */
  const inFlight = new Map<string, Promise<void>>();
  const readOne = (name: string, config: RunnerConfig, cwd: string): Promise<void> => {
    const running = inFlight.get(name);
    if (running) {
      return running;
    }
    asking.add(name);
    const work = (async () => {
      const answer = await runtime.request('runners.probe', { name, runnerKind: runnerKindOfCommand(config.command, config.args ?? []), cwd });
      if (answer.ok && answer.value.read) {
        failed.delete(name);
      } else {
        failed.add(name);
      }
    })()
      .catch(() => void failed.add(name))
      .finally(() => {
        asking.delete(name);
        inFlight.delete(name);
        changed();
      });
    inFlight.set(name, work);
    return work;
  };
  const readModels = async (only?: string): Promise<void> => {
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
    const set = runners();
    const all = Object.keys(set)
      .filter((candidate) => !only || candidate === only)
      .map((name) => readOne(name, set[name], cwd));
    changed();
    await Promise.all(all);
  };

  return {
    readModels,
    get: () => buildSubscriptions(facts()),
    catalogs: () => runnerCatalogs(facts()),
    async add(): Promise<void> {
      // The public list of tools that speak the agent protocol, or a command of the user's own
      const OWN = 'Type a command yourself…';
      const listed = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Relay: reading the list of AI tools…' }, () => fetchRegistry());
      const picked = await vscode.window.showQuickPick(
        [
          ...listed.map((entry) => {
            const start = commandOfListed(entry);
            return { label: entry.name, description: start ? [start.command, ...start.args].join(' ') : 'install it yourself, then give its command', detail: entry.description ?? '', entry, start };
          }),
          { label: OWN, description: '', detail: 'For a tool that is not in the list', entry: undefined, start: undefined },
        ],
        { title: 'Add a subscription', placeHolder: 'Which AI tool?', matchOnDescription: true, matchOnDetail: true },
      );
      if (!picked) {
        return;
      }
      let start = picked.start;
      if (!start) {
        const line = await vscode.window.showInputBox({
          title: 'Add a subscription',
          prompt: picked.entry ? `${picked.entry.name} is not published as a package. Install it${picked.entry.website ? ` (${picked.entry.website})` : ''}, then give the command that starts it in agent protocol mode` : 'The command that starts the tool in agent protocol mode',
          placeHolder: 'npx -y @my-org/agent',
        });
        const [command, ...args] = line?.trim().split(/\s+/).filter(Boolean) ?? [];
        if (!command) {
          return;
        }
        start = { command, args, env: {} };
      }
      const set = runners();
      const name = await vscode.window.showInputBox({
        title: 'Add a subscription',
        prompt: 'What to call it',
        value: picked.entry?.name ?? '',
        validateInput: (value) => (!value.trim() ? 'Give it a name.' : value.includes('/') || value.includes('@') ? 'A name may not contain / or @.' : set[value.trim()] ? 'There is already one of that name.' : undefined),
      });
      if (!name?.trim()) {
        return;
      }
      try {
        await save({ ...set, [name.trim()]: start });
        void vscode.window.showInformationMessage(`Added the subscription "${name.trim()}". Use Sign in on its card if it needs it.`);
        void readModels(name.trim());
      } catch (error) {
        void vscode.window.showErrorMessage(`The subscription could not be added: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    async remove(name: string): Promise<void> {
      const set = runners();
      if (!set[name]) {
        return;
      }
      const users = [...getAgentDefinitions().values()].filter((definition) => !definition.variantOf && definition.agent === name).map((definition) => definition.name);
      const detail = users.length ? `${users.join(', ')} ${users.length === 1 ? 'runs' : 'run'} on it and will not start until ${users.length === 1 ? 'it is' : 'they are'} moved to another AI tool.` : 'No agent runs on it.';
      const answer = await vscode.window.showWarningMessage(`Remove the subscription "${name}"?`, { modal: true, detail }, 'Remove');
      if (answer === 'Remove') {
        delete set[name];
        await save(set);
      }
    },
    edit: () => vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: 'relay.agents' } }),
    signIn(name: string): void {
      const terminal = vscode.window.createTerminal({ name: `Sign in: ${name}` });
      terminal.show();
      // (typed, not run: the user sees the command and presses Enter)
      terminal.sendText(signInCli(name), false);
    },
  };
}
