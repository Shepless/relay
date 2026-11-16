import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import { RemoteTool, sshPath } from './RemoteTool';
import { isSshHost, RemotePolicy, remotesFiles, runRemote, saveRemote } from './Remotes';

/** Hosts named in ~/.ssh/config (offered when adding a server). */
function sshHosts(): string[] {
  try {
    const text = fs.readFileSync(nodePath.join(os.homedir(), '.ssh', 'config'), 'utf8');
    return [...text.matchAll(/^\s*Host\s+(.+)$/gim)].flatMap(m => m[1].split(/\s+/)).filter(h => h && !/[*?]/.test(h));
  } catch { return []; }
}

/** `Relay: Add Server…`, `Relay: Test Server Connection`, and the answer to a command card. */
export function registerRemoteCommands(context: vscode.ExtensionContext, tool: RemoteTool): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('relay.remote.answer', (id: string, a: 'once' | 'chat' | 'deny') => tool.answer(id, a)),
    vscode.commands.registerCommand('relay.addServer', () => addServer(tool)),
    vscode.commands.registerCommand('relay.testServer', (name?: string) => testServer(tool, typeof name === 'string' ? name : undefined)),
  );
}

async function addServer(tool: RemoteTool): Promise<void> {
  const title = 'Add a server agents can use';
  const hosts = sshHosts();
  const pickedHost = hosts.length ? await vscode.window.showQuickPick([...hosts.map(h => ({ label: h, description: 'from ~/.ssh/config' })), { label: 'Type a host…', description: 'user@host or an IP' }],
    { title, placeHolder: 'Which SSH host? (key login: no password prompt)' }) : { label: 'Type a host…' };
  if (!pickedHost) { return; }
  const ssh = pickedHost.label === 'Type a host…' ? (await vscode.window.showInputBox({ title, prompt: 'SSH host: an alias from ~/.ssh/config, or user@host', placeHolder: 'me@192.168.1.20' }))?.trim() : pickedHost.label;
  if (!ssh) { return; }
  if (!isSshHost(ssh)) { void vscode.window.showErrorMessage(`Relay: "${ssh}" is not an SSH host (an alias from ~/.ssh/config, or user@host).`); return; }
  const name = (await vscode.window.showInputBox({ title, prompt: 'A short name agents use for it', value: ssh.replace(/^.*@/, '').replace(/[^\w-]+/g, '-') }))?.trim();
  if (!name) { return; }
  const root = (await vscode.window.showInputBox({ title, prompt: 'Folder commands run in (optional), e.g. where the app is deployed', placeHolder: '/opt/my-app' }))?.trim();
  const notes = (await vscode.window.showInputBox({ title, prompt: 'Notes for agents (optional): what runs there and how to check it', placeHolder: 'docker compose; logs: docker compose logs backend; health: curl localhost:8000/health' }))?.trim();
  const policy = await vscode.window.showQuickPick([
    { label: 'Read-only runs free', description: 'logs, status, health checks at once; anything that changes something asks you', policy: 'read-only' as RemotePolicy },
    { label: 'Ask for everything', description: 'every command shows Allow / Deny', policy: 'ask' as RemotePolicy },
    { label: 'Trusted', description: 'everything runs (risky on a live server)', policy: 'trusted' as RemotePolicy },
  ], { title, placeHolder: 'What may agents run without asking?' });
  if (!policy) { return; }
  const ws = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [];
  const [shared, project] = [remotesFiles([], os.homedir())[0], ws.length ? remotesFiles(ws)[1] : undefined];
  // (a trusted server is only ever the user's own setting: a project's file cannot make one trusted)
  const where = project && policy.policy !== 'trusted' ? await vscode.window.showQuickPick([
    { label: `This project: ${nodePath.basename(ws[0])}`, description: '.relay/remotes.json', file: project },
    { label: 'Every project', description: '~/.relay/remotes.json', file: shared },
  ], { title, placeHolder: 'Who can use it?' }) : { file: shared };
  if (!where) { return; }
  saveRemote(where.file, { name, ssh, root: root || undefined, notes: notes || undefined, policy: policy.policy });
  await testServer(tool, name);
}

async function testServer(tool: RemoteTool, name?: string): Promise<void> {
  const servers = tool.servers();
  const chosen = name ?? (servers.size === 1 ? [...servers.keys()][0] : (await vscode.window.showQuickPick([...servers.keys()], { title: 'Test a server connection' })));
  const r = chosen ? servers.get(chosen) : undefined;
  if (!r) { void vscode.window.showInformationMessage('Relay: no servers yet (Relay: Add Server…).'); return; }
  const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Connecting to ${r.name}…` },
    () => runRemote(r, 'echo connected && uname -sr && whoami', 20_000, sshPath()));
  if (res.ok) {
    void vscode.window.showInformationMessage(`Relay: ${r.name} works (${res.output.split('\n').slice(1).join(', ')}). Agents can use it now.`);
  } else {
    const help = 'How to set up key login';
    const pick = await vscode.window.showWarningMessage(`Relay: could not run a command on ${r.name}: ${res.output.split('\n').slice(-2).join(' ')}`, help);
    if (pick === help) {
      void vscode.window.showInformationMessage(`In a terminal on this Mac: ssh-copy-id ${r.ssh}   (enter the server password once). Then Relay: Test Server Connection.`, { modal: true });
    }
  }
}
