import * as assert from 'assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { execFileSync } from 'node:child_process';

import { getAgentConfigs } from '../config/AgentConfig';
import type { RelayExtensionApi } from '../extension';
import { addFakeAgent, chatTabActive, EXT_ID, fixtureTarget, resetFixture, sendToChat, sleep, waitFor } from './helpers';

// Team features through the fake agent (no real runner is prompted), one test per feature.
// The tests share the agents made in suiteSetup; each can run on its own:
//   UI_LABEL=ui-teamwork UI_GREP='servers' scripts/ui-screenshots.sh
// Waits are on what happens (a turn saved, a card shown, a file written), not on the clock.

async function shot(name: string): Promise<void> {
  const dir = process.env.RELAY_UI_SIGNAL_DIR;
  if (!dir) { return; }
  const t0 = Date.now();
  fs.writeFileSync(path.join(dir, `${name}.req`), '');
  // (the script answers with the picture, or .skip when it cannot take one: no waiting out a timeout)
  await waitFor(() => fs.existsSync(path.join(dir, `${name}.png`)) || fs.existsSync(path.join(dir, `${name}.skip`)), 15_000, `screenshot ${name}`).catch(() => undefined);
  console.log(`TIMING shot ${name}: ${Date.now() - t0} ms`);
}

const fx = () => path.dirname(fixtureTarget());
const agents = () => path.join(fx(), '.relay', 'agents');
const NAMES = ['Limited', 'Watcher', 'Boss', 'Helper', 'Careful', 'Hopper', 'Router', 'Scholar', 'Abacus', 'Helper-Plus'];
function agentFile(name: string, extra: string[]): void {
  fs.mkdirSync(agents(), { recursive: true });
  fs.writeFileSync(path.join(agents(), `${name}.agent.md`), ['---', `name: ${name}`, 'icon: beaker', 'agent: Fake Agent', ...extra, '---', 'You are a test agent.', ''].join('\n'));
}
/** Until Relay has loaded the agent files. */
const agentsLoaded = (...names: string[]) => waitFor(() => names.every(n => getAgentConfigs()[n]), 15_000, `agents ${names.join(', ')}`);
const put = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(fx(), rel)), { recursive: true }); fs.writeFileSync(path.join(fx(), rel), text); };

const api = () => vscode.extensions.getExtension(EXT_ID)!.exports as RelayExtensionApi;
const latest = (agent: string) => api().relayChats().filter(c => c.agentName === agent).sort((a, b) => b.updatedAt - a.updatedAt)[0];
const reply = (agent: string) => latest(agent)?.turns.at(-1)?.response ?? '';

/** Send in the open chat and wait until that turn is saved (a turn is saved when it ends). */
async function say(text: string, timeoutMs = 60_000): Promise<void> {
  const since = Date.now();
  // (a declared slash command, /feature, is not part of the saved prompt)
  const head = text.split('\n')[0].replace(/^\/[\w-]+\s+/, '').slice(0, 40);
  await sendToChat(text);
  const sent = Date.now();
  await waitFor(() => api().relayChats().some(c => c.turns.some(t => t.at >= since - 1000 && t.prompt.includes(head))), timeoutMs, `the answer to "${head}"`);
  console.log(`TIMING "${head}": focus+send ${sent - since} ms, answer ${Date.now() - sent} ms`);
  await sleep(300); // (the chat view catches up)
}

/** Open a new chat with the agent; send and wait for the answer, or only `wait` ms for turns the test steers. */
async function ask(agent: string, text: string, wait?: number): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(fixtureTarget()));
  const t0 = Date.now();
  await vscode.commands.executeCommand('relay.openChat', agent);
  await waitFor(() => chatTabActive(), 10_000, `the ${agent} chat`);
  console.log(`TIMING open ${agent}: ${Date.now() - t0} ms`);
  await sleep(1000); // (the new chat's session settles)
  if (wait === undefined) { await say(text); } else { await sendToChat(text); await sleep(wait); }
}

/** Accept edit confirmations until the agent's turn is saved. */
async function acceptUntilDone(agent: string, since: number, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end && !((latest(agent)?.turns.at(-1)?.at ?? 0) >= since)) {
    await vscode.commands.executeCommand('workbench.action.chat.acceptTool');
    await sleep(300);
  }
}

suite('Teamwork', function () {
  this.timeout(240_000);
  const repo = () => execFileSync('git', ['-C', fx(), 'rev-parse', '--show-toplevel']).toString().trim();
  const relayBranches = () => execFileSync('git', ['-C', repo(), 'branch', '--list', 'relay/*', '--format=%(refname:short)']).toString().split('\n').filter(Boolean);

  /** What the tests make in the fixture (also left behind by a run that was killed). */
  const cleanFixture = () => {
    for (const n of NAMES) { fs.rmSync(path.join(agents(), `${n}.agent.md`), { force: true }); }
    for (const p of ['knowledge', 'rules.md', 'skills/ship', 'reports', 'workflows', 'remotes.json']) { fs.rmSync(path.join(fx(), '.relay', p), { recursive: true, force: true }); }
    for (const p of ['CLAUDE.md', 'AGENTS.md', 'backend', '.agents']) { fs.rmSync(path.join(fx(), p), { recursive: true, force: true }); }
  };

  suiteSetup(async () => {
    cleanFixture();
    resetFixture();
    await vscode.workspace.getConfiguration('window').update('title', 'RELAY-UI-TEST', vscode.ConfigurationTarget.Global);
    await addFakeAgent('Fake Agent');
    await addFakeAgent('Fake Two', 'fake-agent.mjs', ['--label', 'two']);
    agentFile('Limited', ['model: fake-smart', 'fallbacks: [fake-fast]']);
    agentFile('Watcher', ['read-only: true']);
    agentFile('Helper', ['description: Edits files']);
    agentFile('Boss', ['handoffs: [Helper, Watcher]', 'max-rounds: 2']);
    agentFile('Careful', ['mode: default']);
    agentFile('Hopper', ['model: fake-smart', 'fallbacks: [Fake Two/fake-fast]']);
    agentFile('Router', ['handoffs: [Hopper]']);
    agentFile('Scholar', ['knowledge: [test-area]']);
    await vscode.extensions.getExtension(EXT_ID)!.activate();
    await agentsLoaded('Limited', 'Watcher', 'Helper', 'Boss', 'Careful', 'Hopper', 'Router', 'Scholar');
  });

  suiteTeardown(() => {
    // The parallel step's worktrees and branches
    for (const line of execFileSync('git', ['-C', repo(), 'worktree', 'list', '--porcelain']).toString().split('\n')) {
      const wt = /^worktree (.+\/\.relay\/worktrees\/.+)$/.exec(line)?.[1];
      if (wt) { execFileSync('git', ['-C', repo(), 'worktree', 'remove', '--force', wt]); }
    }
    for (const b of relayBranches()) { execFileSync('git', ['-C', repo(), 'branch', '-D', b]); }
    resetFixture();
    cleanFixture();
  });

  test('fallbacks: another model, another runner, back home, inside a hand-off', async () => {
    // fake-smart fails on a usage limit: the turn is retried on fake-fast
    await ask('Limited', 'hit the limit');
    await shot('w1-fallback');
    assert.match(reply('Limited'), /Answered on fake-fast\./);

    // A fallback on another runner: used up on Fake Agent, the turn moves to the agent's copy on Fake Two
    await ask('Hopper', 'hit the limit');
    await shot('w1b-fallback-other-runner');
    const hop = api().relayChats().filter(c => c.agentName?.startsWith('Hopper')).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    console.log(`FALLBACK_OTHER_RUNNER ${hop?.agentName} :: ${hop?.turns.at(-1)?.response}`);
    assert.strictEqual(hop?.agentName, 'Hopper@Fake Two');
    assert.match(hop?.turns.at(-1)?.response ?? '', /Answered on fake-fast \(two\)/);
    // The next message tries the agent's own runner again (the picker's fallback model is not a
    // pick), back in its original session, told only the turns it missed
    const home = hop?.home;
    assert.ok(home?.sessionId, 'the original session is kept while away');
    await say('what do you know?');
    const again = api().relayChats().find(c => c.id === hop!.id);
    console.log(`FALLBACK_NEXT ${again?.agentName} :: ${again?.turns.at(-1)?.response}`);
    assert.strictEqual(again?.agentName, 'Hopper');
    assert.strictEqual(again?.agentSessionId, home!.sessionId);
    assert.strictEqual(again?.turns.at(-1)?.response, 'Caught up: missed turns.');

    // A hand-off to it: the same move to the other runner, inside the caller's turn
    await ask('Router', 'hand off to Hopper: hit the limit');
    console.log(`FALLBACK_HANDOFF :: ${latest('Router')?.turns.at(-1)?.summary}`);
    assert.match(latest('Router')?.turns.at(-1)?.summary ?? '', /Answered on fake-fast \(two\)/);
  });

  test('knowledge: owned areas, the folder list, pins, notes, house rules, a proposed expert', async () => {
    // An area's text comes with the first prompt; a proposed note is a card, kept in notes.md
    const areaDir = path.join(fx(), '.relay', 'knowledge', 'test-area');
    fs.mkdirSync(areaDir, { recursive: true });
    fs.writeFileSync(path.join(areaDir, 'facts.md'), '# Facts\n\nThe magic number is 42.\n');
    await ask('Scholar', 'magic number?');
    assert.strictEqual(reply('Scholar'), 'Knows: 42.');
    // Everyone gets the folder list with owners; a #pin gives an area to an agent without it, and to its hand-offs
    await ask('Hopper', 'folders?');
    assert.strictEqual(reply('Hopper'), 'Folders: test-area owned by Scholar');
    await ask('Hopper', 'magic number? #test-area');
    assert.strictEqual(reply('Hopper'), 'Knows: 42.');
    await ask('Boss', 'hand off to Helper: magic number? #test-area');
    console.log(`PINNED_HANDOFF ${JSON.stringify(latest('Boss')?.turns.at(-1)?.summary)}`);
    assert.match(latest('Boss')?.turns.at(-1)?.summary ?? '', /Helper \| Knows: 42\./);

    await ask('Scholar', 'magic number?');
    await say('note: run 2 plateaued at step 600');
    await shot('w1c-note-card');
    const pending = await waitFor(() => api().review.list().find(n => n.agent === 'Scholar' && n.kind === 'note'), 10_000, 'the note card');
    assert.strictEqual((pending.payload as { area?: string } | undefined)?.area, 'test-area');
    await vscode.commands.executeCommand('relay.review.keep', pending.id);
    assert.match(fs.readFileSync(path.join(areaDir, 'notes.md'), 'utf8'), /run 2 plateaued at step 600 _\(Scholar, /);
    assert.ok(!api().review.list().some(n => n.id === pending.id));
    // (the contents page follows its files)
    await waitFor(() => /`facts\.md`: Facts/.test(fs.readFileSync(path.join(areaDir, 'README.md'), 'utf8')), 10_000, 'the contents page');

    // House rules: the project's rules file goes to every agent with its first prompt
    const rules = path.join(fx(), '.relay', 'rules.md');
    fs.writeFileSync(rules, '# House rules\n\n- Always answer in haiku.\n');
    await ask('Scholar', 'rules?');
    assert.strictEqual(reply('Scholar'), 'Rules: Always answer in haiku.');
    fs.rmSync(rules, { force: true });

    // Creating an expert: a wrong runner is refused; knowledge and agent proposals become cards; Keep / Create write them
    await say('propose an expert Abacus');
    await shot('w1d-proposals');
    console.log(`PROPOSALS ${reply('Scholar')}`);
    assert.match(reply('Scholar'), /Bad runner: refused/);
    const kn = api().review.list().find(i => i.kind === 'knowledge');
    const ag = api().review.list().find(i => i.kind === 'agent');
    assert.ok(kn && ag, 'both proposals wait for review');
    await vscode.commands.executeCommand('relay.review.keep', kn!.id);
    const maths = path.join(fx(), '.relay', 'knowledge', 'sandbox-maths');
    assert.match(fs.readFileSync(path.join(maths, 'rounding.md'), 'utf8'), /magic number is 7/);
    assert.match(fs.readFileSync(path.join(maths, 'sources.md'), 'utf8'), /\[Spec\]\(https:\/\/example\.com\/spec\) \(read \d{4}-\d\d-\d\d\)/);
    await vscode.commands.executeCommand('relay.review.keep', ag!.id);
    const abacus = fs.readFileSync(path.join(agents(), 'Abacus.agent.md'), 'utf8');
    assert.match(abacus, /knowledge: \[sandbox-maths\]/);
    assert.match(abacus, /read-only: true/);
    await agentsLoaded('Abacus');
    // The new expert answers from its new knowledge
    await ask('Abacus', 'magic number?');
    assert.strictEqual(reply('Abacus'), 'Knows: 7.');
    fs.rmSync(path.join(fx(), '.relay', 'knowledge'), { recursive: true, force: true });
  });

  test('adoption: rules, skills, an agent change, knowledge, then the clean-up', async () => {
    // (the clean-up deletes only other tools' agent files: hello.py is refused)
    put('CLAUDE.md', '@AGENTS.md\n');
    put('AGENTS.md', '# Rules\n\nNever touch production.\n');
    put('backend/AGENTS.md', '# Backend\n\nRoutes stay under 300 lines.\n');
    put('.agents/skills/ship/SKILL.md', '---\nname: ship\ndescription: Ship a PR\n---\nRun the checks, then open the PR.\n');
    await ask('Scholar', 'adopt it');
    assert.strictEqual(reply('Scholar'), 'Adopt: ok, ok, ok, ok, refused, ok');
    for (const kind of ['rules', 'skills', 'agent', 'knowledge', 'cleanup'] as const) {
      const item = api().review.list().find(i => i.kind === kind);
      assert.ok(item, `${kind} waits for review`);
      await vscode.commands.executeCommand('relay.review.keep', item!.id);
    }
    assert.match(fs.readFileSync(path.join(fx(), '.relay', 'rules.md'), 'utf8'), /Never touch production\./);
    assert.match(fs.readFileSync(path.join(fx(), '.relay', 'skills', 'ship', 'SKILL.md'), 'utf8'), /Run the checks/);
    assert.match(fs.readFileSync(path.join(agents(), 'Helper-Plus.agent.md'), 'utf8'), /name: Helper-Plus\nextends: Helper/);
    assert.match(fs.readFileSync(path.join(fx(), '.relay', 'knowledge', 'backend', 'backend-guide.md'), 'utf8'), /under 300 lines/);
    for (const gone of ['CLAUDE.md', 'AGENTS.md', 'backend', '.agents']) { assert.ok(!fs.existsSync(path.join(fx(), gone)), `${gone} deleted`); }
    assert.ok(fs.existsSync(fixtureTarget()), 'hello.py is never deleted');
    // (only what this step made: the fixture has skills of its own)
    for (const p of ['.relay/rules.md', '.relay/skills/ship', '.relay/knowledge']) { fs.rmSync(path.join(fx(), p), { recursive: true, force: true }); }
  });

  test('knowledge health: the check flags changed and missing code; a refresh is kept or marked verified', async () => {
    const dir = path.join(fx(), '.relay', 'knowledge', 'greetings');
    const today = new Date().toISOString().slice(0, 10);
    put('.relay/knowledge/greetings/README.md', '---\ntitle: Greetings\n---\n# Greetings\n');
    put('.relay/knowledge/greetings/greeting.md', '---\nverified: 2020-01-01\n---\n# Greeting\n\nThe greeting is in `hello.py:1`, helped by `lib/greet_util.py`.\n');
    put('.relay/knowledge/greetings/steady.md', '---\nverified: 2020-01-01\n---\n# Steady\n\nNothing points to code here.\n');
    const flagged = () => api().knowledgeHealth.list().filter(i => i.area === 'greetings').map(i => `${i.kind}:${i.ref}`).sort();
    // (Relay notices the new folder, then checks it)
    await waitFor(async () => { await vscode.commands.executeCommand('relay.checkKnowledge'); return flagged().length > 0; }, 15_000, 'the health check');
    console.log(`HEALTH ${JSON.stringify(flagged())}`);
    assert.deepStrictEqual(flagged(), ['changed-ref:hello.py', 'missing-ref:lib/greet_util.py']);
    await ask('Scholar', 'refresh knowledge greetings');
    assert.strictEqual(reply('Scholar'), 'Refresh: ok, ok, refused');
    await shot('w1e-knowledge-update');
    assert.match(fs.readFileSync(path.join(dir, 'steady.md'), 'utf8'), new RegExp(`verified: ${today}`));
    const upd = api().review.list().find(i => i.kind === 'knowledge-update');
    assert.ok(upd, 'the update waits for review');
    assert.match(fs.readFileSync(path.join(dir, 'greeting.md'), 'utf8'), /greet_util/, 'nothing changes before Keep');
    await vscode.commands.executeCommand('relay.review.keep', upd!.id);
    const fixed = fs.readFileSync(path.join(dir, 'greeting.md'), 'utf8');
    assert.match(fixed, new RegExp(`^---\\nverified: ${today}\\n---\\n# Greeting`));
    assert.ok(!/greet_util/.test(fixed));
    assert.ok(!api().knowledgeHealth.list().some(i => i.area === 'greetings'), 'the flagged items are cleared');
    fs.rmSync(path.join(fx(), '.relay', 'knowledge'), { recursive: true, force: true });
  });

  test('servers: a command that only looks runs at once; one that changes something waits for the card', async () => {
    const remotesFile = path.join(fx(), '.relay', 'remotes.json');
    const marker = path.join(os.tmpdir(), `relay-remote-${Date.now()}`);
    fs.writeFileSync(remotesFile, JSON.stringify({ box: { ssh: 'box', root: os.tmpdir(), policy: 'read-only' } }));
    // (a stand-in ssh that runs the command here)
    await vscode.workspace.getConfiguration('relay').update('remotes.sshPath', path.resolve(fx(), '..', 'bin', 'ssh'), vscode.ConfigurationTarget.Global);
    try {
      await ask('Scholar', 'remote: echo looked');
      assert.strictEqual(reply('Scholar'), 'Remote ok: looked');
      await sendToChat(`remote: touch ${marker}`);
      await waitFor(() => api().remotes.pending().length > 0, 20_000, 'the command card');
      await shot('w1g-remote-card');
      assert.ok(!fs.existsSync(marker), 'nothing ran before the answer');
      await vscode.commands.executeCommand('relay.remote.answer', api().remotes.pending()[0], 'deny');
      await waitFor(() => /^Remote refused: /.test(reply('Scholar')), 15_000, 'the refusal');
      await sendToChat(`remote: touch ${marker}`);
      await waitFor(() => api().remotes.pending().length > 0, 20_000, 'the command card again');
      await vscode.commands.executeCommand('relay.remote.answer', api().remotes.pending()[0], 'once');
      await waitFor(() => fs.existsSync(marker), 20_000, 'the allowed command to run');
      await waitFor(() => (latest('Scholar')?.turns.filter(t => t.prompt.startsWith('remote: touch')).length ?? 0) >= 2, 15_000, 'the allowed command\'s turn to end');
    } finally {
      fs.rmSync(marker, { force: true });
      fs.rmSync(remotesFile, { force: true });
      await vscode.workspace.getConfiguration('relay').update('remotes.sshPath', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('reports: saved with front matter, opened in the viewer', async () => {
    await ask('Scholar', 'report it');
    assert.strictEqual(reply('Scholar'), 'Report: saved');
    const reportsDir = path.join(fx(), '.relay', 'reports');
    const reportFile = fs.readdirSync(reportsDir).find(f => f.endsWith('-delay-change.md'))!;
    assert.match(fs.readFileSync(path.join(reportsDir, reportFile), 'utf8'), /^---\ntitle: "Delay change"\ndate: \d{4}-\d\d-\d\d\nkind: feature\nagent: Scholar\n/);
    await shot('w1e-report-button');
    await vscode.commands.executeCommand('relay.openReport', path.join(reportsDir, reportFile));
    await sleep(2500); // (the viewer draws the diagram before the screenshot)
    await shot('w1f-report-viewer');
    fs.rmSync(reportsDir, { recursive: true, force: true });
  });

  test('hand-offs: a read-only agent, the summary card, the round cap, reopening', async () => {
    resetFixture();
    // A read-only agent's edit is refused, even with Auto-approve on
    await ask('Watcher', 'change the delay in hello.py to 10 seconds');
    await shot('w2-read-only');
    assert.ok(!fs.readFileSync(fixtureTarget(), 'utf8').includes('sleep(10)'), 'the read-only agent changed nothing');

    // Helper edits, Watcher reviews, then a third Helper round is over the cap (2)
    const since = Date.now();
    await ask('Boss', [
      'hand off to Helper: change the delay in hello.py to 10 seconds',
      'hand off to Watcher: review hello.py',
      'hand off to Helper: tidy hello.py',
      'hand off to Helper: one more pass on hello.py',
    ].join('\n'), 500);
    // (this window's chats may not auto-approve: accept the edit confirmations as they come)
    await acceptUntilDone('Boss', since);
    await shot('w3-summary');

    // Reopened (as from Sessions, or after a reload): the card and the next-step buttons are still there
    const ws = path.resolve(fx(), '..', '..', '.vscode-test', 'user-data', 'User', 'workspaceStorage');
    const files = fs.readdirSync(ws).flatMap(d => { const dir = path.join(ws, d, 'shepless.relay', 'relay-chats'); return fs.existsSync(dir) ? fs.readdirSync(dir).map(f => path.join(dir, f)) : []; });
    const withSummary = files.filter(f => fs.readFileSync(f, 'utf8').includes('"summary"')).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    console.log(`REOPEN ${withSummary ? 'found' : 'no saved summary'}`);
    if (withSummary) {
      const all = () => vscode.window.tabGroups.all.flatMap(g => g.tabs);
      await vscode.window.tabGroups.close(all(), true);
      await waitFor(() => all().length === 0, 5000, 'the tabs to close').catch(() => undefined);
      await vscode.commands.executeCommand('relay.openSession', JSON.parse(fs.readFileSync(withSummary, 'utf8')).id);
      await waitFor(() => chatTabActive(), 10_000, 'the reopened chat').catch(() => undefined);
      await sleep(1500);
      await shot('w3b-reopened');
    }
  });

  test('workflows: gates, a verdict sent back, a check; a declared slash command', async () => {
    // Plan (your approval), Build, Review (a verdict: changes in round 1, back to Build, approved in round 2), Check (a command that must pass)
    const wfDir = path.join(fx(), '.relay', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(path.join(wfDir, 'tryout.md'), [
      '---', 'name: Tryout', 'command: tryout', '---',
      '## Plan', 'agent: Boss', 'gate: you', 'Plan it.', '',
      '## Build', 'agent: Helper', 'Build it.', '',
      '## Review', 'agent: Watcher', 'gate: verdict', 'on-fail: Build', 'Review it.', '',
      '## Check', 'agent: Helper', 'gate: check node -e "process.exit(0)"', 'Check it.', '',
    ].join('\n'));
    await sleep(1500); // (Relay notices the new workflow file)
    await ask('Boss', '/tryout make the delay 10 seconds', 0);
    // Approve the plan from its card
    await waitFor(() => api().gates.pending().length > 0, 20_000, 'the plan card');
    await shot('w5a-workflow-plan-card');
    await vscode.commands.executeCommand('relay.workflow.gate', api().gates.pending()[0], 'approve');
    await waitFor(() => (api().relayChats().find(c => c.agentName === 'Boss' && c.turns.at(-1)?.prompt.startsWith('/tryout'))?.turns.length ?? 0) > 0, 60_000, 'the workflow to finish');
    await shot('w5b-workflow-done');
    const wfChat = api().relayChats().find(c => c.turns.at(-1)?.prompt.startsWith('/tryout'));
    console.log(`WORKFLOW ${wfChat?.turns.at(-1)?.response}`);
    assert.match(wfChat?.turns.at(-1)?.response ?? '', /Did Plan \(round 1\)/);

    // A declared slash command (/feature): here the project's feature.md replaces the shared one
    fs.writeFileSync(path.join(wfDir, 'feature.md'), ['---', 'name: Feature', 'command: feature', '---', '## Do', 'agent: Boss', 'Do it.', ''].join('\n'));
    await sleep(1500);
    await ask('Boss', '/feature tidy hello.py');
    console.log(`WORKFLOW_SLASH ${latest('Boss')?.turns.at(-1)?.prompt} :: ${reply('Boss')}`);
    assert.match(reply('Boss'), /Did Do \(round 1\)/);
    fs.rmSync(wfDir, { recursive: true, force: true });
  });

  test('final answers: a progress note is followed up; an orphaned hand-off is stopped', async () => {
    // A hand-off that ends with a progress note: Relay waits for what it left running, then asks the
    // same session once for its final answer, which is what the caller gets
    await ask('Boss', 'hand off to Helper: progress first');
    console.log(`FINAL_REPORT ${latest('Boss')?.turns.at(-1)?.summary}`);
    assert.match(latest('Boss')?.turns.at(-1)?.summary ?? '', /Final report: 3 findings \(cross-check included\)\./);

    // A hand-off its caller stops waiting for (a runner's tool call timed out) is stopped, not left running
    await ask('Boss', 'hand off and leave: Helper: think slowly');
    const logDir = path.resolve(fx(), '..', '..', '.vscode-test', 'user-data', 'logs');
    const relayLogs = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? relayLogs(path.join(dir, e.name)) : /Relay\.log$/.test(e.name) ? [path.join(dir, e.name)] : []);
    await waitFor(() => relayLogs(logDir).some(f => fs.readFileSync(f, 'utf8').includes("Boss's turn ended without waiting for Helper; stopping it")), 15_000, 'the orphaned hand-off to be stopped');
  });

  test('parallel: two Helpers in their own worktrees, Watcher alongside; the lead answer stays in view', async () => {
    // A lead that also edits a file itself: its answer stays in view above the summary
    resetFixture();
    await ask('Boss', 'hand off to Watcher: review hello.py\nthen touch hello.py yourself');
    await shot('w3c-lead-answer-in-view');

    resetFixture();
    const before = new Set(relayBranches());
    const since = Date.now();
    await ask('Boss', 'in parallel: Helper: change the delay in hello.py to 10 seconds | Helper: change the delay in hello.py to 10 seconds | Watcher: review hello.py', 500);
    await acceptUntilDone('Boss', since);
    await shot('w4-parallel');
    const made = relayBranches().filter(b => !before.has(b));
    const rel = path.relative(repo(), fixtureTarget());
    const edited = made.filter(b => execFileSync('git', ['-C', repo(), 'show', `${b}:${rel}`]).toString().includes('sleep(10)'));
    console.log(`PARALLEL main_unchanged=${!fs.readFileSync(fixtureTarget(), 'utf8').includes('sleep(10)')} branches=${made.length} edited=${edited.length}`);
  });

  test('ask_user: an agent asking multiple-choice questions show as a carousel in the chat', async () => {
    await ask('Helper', 'ask me: How should matrix.ts represent a matrix? plain arrays | a Matrix class | an object type', 2000);
    await vscode.commands.executeCommand('relay-team.focus');
    await sleep(800);
    await shot('w7-questions');
    await vscode.commands.executeCommand('workbench.action.chat.cancel');
    await sleep(1000);
  });

  test('an agent busy in a chat gets a second instance for a hand-off (two cards); Stop all stops them, killing a hung one', async () => {
    resetFixture();
    await ask('Helper', 'think slowly', 800);
    // Another chat (the first stays open and working): Boss hands Helper work at the same time
    await vscode.commands.executeCommand('relay.openChat', 'Boss');
    await waitFor(() => chatTabActive(), 10_000, 'the Boss chat');
    await sleep(1500);
    await vscode.commands.executeCommand('relay-team.focus');
    await sendToChat('hand off to Helper: think slowly as well');
    await sleep(1500);
    await vscode.commands.executeCommand('relay-team.focus');
    await sleep(1000);
    await shot('w8-two-instances');
    const t0 = Date.now();
    await vscode.commands.executeCommand('relay.stopAll');
    console.log(`STOPALL took=${Date.now() - t0}ms`);
    console.log(`INSTANCES ${getAgentConfigs()['Helper#2'] ? 'Helper#2 exists' : 'no Helper#2'}`);
    await sleep(1000);
    await shot('w9-stopped');

    // A hung agent ignores cancel: Stop all kills its process within about 5 s
    await ask('Helper', 'hang', 1500);
    const t1 = Date.now();
    await vscode.commands.executeCommand('relay.stopAll');
    const took = Date.now() - t1;
    console.log(`HUNG stopped after=${took}ms`);
    assert.ok(took < 10_000, 'a hung agent is killed within about 5 s');
    await vscode.commands.executeCommand('relay-team.focus');
    await sleep(800);
    await shot('w10-hung-killed');
  });

  test('task inbox: queued tasks run in the background, one after another', async () => {
    resetFixture();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('relay.addTask', 'change the delay in hello.py to 10 seconds', 'Helper');
    await vscode.commands.executeCommand('relay.addTask', 'think slowly', 'Helper');
    await vscode.commands.executeCommand('relay.addTask', 'change the delay in hello.py to 10 seconds', 'Careful');
    await vscode.commands.executeCommand('relay-tasks.focus');
    await sleep(2000);
    await shot('w5-tasks-running');
    await waitFor(() => fs.readFileSync(fixtureTarget(), 'utf8').includes('sleep(10)') || undefined, 30_000, 'the first task to edit hello.py');
    await sleep(16000);
    await vscode.commands.executeCommand('relay-tasks.focus');
    await sleep(1000);
    await shot('w6-tasks-done');
    console.log(`TASKS edited=${fs.readFileSync(fixtureTarget(), 'utf8').includes('sleep(10)')}`);
  });
});
