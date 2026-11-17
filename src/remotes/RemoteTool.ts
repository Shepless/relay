import * as vscode from 'vscode';
import { actionRow } from '../chat/ActionRow';
import * as crypto from 'node:crypto';

import { isReadOnly, loadRemotes, Remote, remotesFiles, runRemote } from './Remotes';
import { log } from '../utils/Logger';

type Answer = 'once' | 'chat' | 'deny';

/** Which ssh to run (`relay.remotes.sshPath`, default `ssh` on the PATH). */
export const sshPath = () => vscode.workspace.getConfiguration('relay').get<string>('remotes.sshPath', 'ssh');

/**
 * `remote_run` for agents: a command on one of the configured servers over SSH. Commands
 * that only look run at once (on a read-only server); anything else shows a card with the
 * exact command (Allow once / Allow for this chat / Deny) and waits. Every command is
 * shown in the chat with how it went.
 */
export class RemoteTool {
  private readonly waiting = new Map<string, (a: Answer) => void>();
  /** "Allow for this chat": server names allowed, by chat and agent (`${chat}\n${agent}`). */
  private readonly allowed = new Map<string, Set<string>>();
  private reported = new Set<string>();

  servers(): Map<string, Remote> {
    const { remotes, errors } = loadRemotes(remotesFiles((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath)));
    for (const e of errors.filter(x => !this.reported.has(x))) { this.reported.add(e); log(`remotes: ${e}`); }
    return remotes;
  }

  /** What agents are told about the servers (the tool's description). */
  describe(): Array<{ name: string; root?: string; notes?: string; policy: string }> {
    return [...this.servers().values()].map(r => ({ name: r.name, root: r.root, notes: r.notes, policy: r.policy }));
  }

  /**
   * A read-only agent (`readOnly`) runs only commands that look, on any server: anything else is
   * refused without asking, whatever the server's policy or an earlier "for this chat".
   */
  async run(chatSession: string | undefined, agent: string, args: { server?: string; command?: string }, stream?: vscode.ChatResponseStream, token?: vscode.CancellationToken, readOnly = false): Promise<{ ok: boolean; report: string }> {
    const servers = this.servers();
    const r = args.server ? servers.get(args.server) : servers.size === 1 ? [...servers.values()][0] : undefined;
    const command = String(args.command ?? '').trim();
    if (!r) { return { ok: false, report: `Unknown server "${args.server ?? ''}". Servers: ${[...servers.keys()].join(', ') || 'none configured (Relay: Add Server…)'}.` }; }
    if (!command) { return { ok: false, report: 'Give the command to run.' }; }
    const looks = isReadOnly(command);
    if (readOnly && !looks) {
      return { ok: false, report: `Not run: ${agent} is read-only, and "${command}" is not a command that only looks. Tell the user the command instead.` };
    }
    // (a grant is the agent's own: another agent in the same chat does not inherit it)
    const key = `${chatSession ?? ''}\n${agent}`;
    const free = r.policy === 'trusted' || (r.policy === 'read-only' && looks) || this.allowed.get(key)?.has(r.name);
    if (!free) {
      if (!stream) { return { ok: false, report: `Not run: "${command}" changes something on ${r.name} and needs the user's approval, which can only be given in a chat. Tell the user the command instead.` }; }
      const answer = await this.ask(stream, token, agent, r, command);
      if (answer === 'deny') { return { ok: false, report: `The user did not allow "${command}" on ${r.name}. Do not try it another way; say what you wanted to do and why.` }; }
      if (answer === 'chat') { this.allowed.set(key, new Set([...this.allowed.get(key) ?? [], r.name])); }
    }
    log(`remotes: ${agent} on ${r.name}: ${command}`);
    const res = await runRemote(r, command, 120_000, sshPath());
    stream?.markdown(`\n\n\`${r.name} $ ${command.replace(/`/g, "'").split('\n')[0].slice(0, 160)}\` ${res.ok ? '✓' : `✗ (exit ${res.code ?? '?'})`} _${(res.ms / 1000).toFixed(1)} s_\n\n`);
    return { ok: res.ok, report: `${r.name} $ ${command}\n(exit ${res.code ?? 'unknown'}, ${(res.ms / 1000).toFixed(1)} s)\n\n${res.output}` };
  }

  /** The card for a command that changes something: the exact command, and the choice. */
  private ask(stream: vscode.ChatResponseStream, token: vscode.CancellationToken | undefined, agent: string, r: Remote, command: string): Promise<Answer> {
    const id = crypto.randomUUID().slice(0, 8);
    stream.markdown(`\n\n**${agent} wants to run on ${r.name}** (it changes something there):\n\n\`\`\`sh\n${command}\n\`\`\`\n\n`);
    actionRow(stream, [
      { title: 'Allow once', command: 'relay.remote.answer', arguments: [id, 'once'] },
      { title: `Allow on ${r.name} for this chat`, command: 'relay.remote.answer', arguments: [id, 'chat'] },
      { title: 'Deny', command: 'relay.remote.answer', arguments: [id, 'deny'] },
    ]);
    return new Promise(resolve => {
      const sub = token?.onCancellationRequested(() => { this.waiting.delete(id); resolve('deny'); });
      this.waiting.set(id, a => { sub?.dispose(); resolve(a); });
    });
  }

  answer(id: string, a: Answer): void {
    const resolve = this.waiting.get(id);
    if (!resolve) { void vscode.window.showInformationMessage('Relay: that command was already decided.'); return; }
    this.waiting.delete(id);
    resolve(a);
  }

  /** Cards waiting (tests answer them). */
  pending(): string[] { return [...this.waiting.keys()]; }
}
