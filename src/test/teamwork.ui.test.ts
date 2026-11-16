import * as assert from 'assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { execFileSync } from 'node:child_process';

import { getAgentConfigs } from '../config/AgentConfig';
import type { RelayExtensionApi } from '../extension';
import { addFakeAgent, EXT_ID, fixtureTarget, resetFixture, sendToChat, sleep, waitFor } from './helpers';

// Team features through the fake agent (no real runner is prompted):
// a usage-limit retry on the fallback model, a read-only agent, hand-offs with the
// summary card and next steps, and the hand-off round cap.
// Run with UI_LABEL=ui-teamwork UI_WINDOW=RELAY-UI-TEST.

async function shot(name: string): Promise<void> {
  const dir = process.env.RELAY_UI_SIGNAL_DIR;
  if (!dir) { return; }
  fs.writeFileSync(path.join(dir, `${name}.req`), '');
  await waitFor(() => fs.existsSync(path.join(dir, `${name}.png`)), 15_000, `screenshot ${name}`).catch(() => undefined);
}

const agents = path.join(path.dirname(fixtureTarget()), '.relay', 'agents');
const NAMES = ['Limited', 'Watcher', 'Boss', 'Helper', 'Careful', 'Hopper', 'Router', 'Scholar', 'Abacus', 'Helper-Plus'];
function agentFile(name: string, extra: string[]): void {
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, `${name}.agent.md`), ['---', `name: ${name}`, 'icon: beaker', 'agent: Fake Agent', ...extra, '---', 'You are a test agent.', ''].join('\n'));
}

async function ask(agent: string, text: string, wait: number): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(fixtureTarget()));
  await vscode.commands.executeCommand('relay.openChat', agent);
  await sleep(4000);
  await sendToChat(text);
  await sleep(wait);
}

suite('Teamwork', function () {
  this.timeout(400_000);
  const repo = () => execFileSync('git', ['-C', path.dirname(fixtureTarget()), 'rev-parse', '--show-toplevel']).toString().trim();
  const relayBranches = () => execFileSync('git', ['-C', repo(), 'branch', '--list', 'relay/*', '--format=%(refname:short)']).toString().split('\n').filter(Boolean);
  suiteTeardown(() => {
    // The parallel step's worktrees and branches
    for (const line of execFileSync('git', ['-C', repo(), 'worktree', 'list', '--porcelain']).toString().split('\n')) {
      const wt = /^worktree (.+\/\.relay\/worktrees\/.+)$/.exec(line)?.[1];
      if (wt) { execFileSync('git', ['-C', repo(), 'worktree', 'remove', '--force', wt]); }
    }
    for (const b of relayBranches()) { execFileSync('git', ['-C', repo(), 'branch', '-D', b]); }
    resetFixture();
    for (const n of NAMES) { fs.rmSync(path.join(agents, `${n}.agent.md`), { force: true }); }
  });

  test('fallbacks, read-only, hand-off summary and round cap', async () => {
    resetFixture();
    await vscode.workspace.getConfiguration('window').update('title', 'RELAY-UI-TEST', vscode.ConfigurationTarget.Global);
    await addFakeAgent('Fake Agent');
    agentFile('Limited', ['model: fake-smart', 'fallbacks: [fake-fast]']);
    agentFile('Watcher', ['read-only: true']);
    agentFile('Helper', ['description: Edits files']);
    agentFile('Boss', ['handoffs: [Helper, Watcher]', 'max-rounds: 2']);
    agentFile('Careful', ['mode: default']);
    await vscode.extensions.getExtension(EXT_ID)!.activate();
    await sleep(3000);

    // fake-smart fails on a usage limit: the turn is retried on fake-fast
    await ask('Limited', 'hit the limit', 6000);
    await shot('w1-fallback');
    const limited = (vscode.extensions.getExtension(EXT_ID)!.exports as RelayExtensionApi).relayChats().filter(c => c.agentName === 'Limited').sort((a, b) => b.updatedAt - a.updatedAt)[0];
    assert.match(limited?.turns.at(-1)?.response ?? '', /Answered on fake-fast\./);

    // A fallback on another runner: used up on Fake Agent, the turn moves to the agent's copy on Fake Two
    await addFakeAgent('Fake Two', 'fake-agent.mjs', ['--label', 'two']);
    agentFile('Hopper', ['model: fake-smart', 'fallbacks: [Fake Two/fake-fast]']);
    await sleep(3000);
    await ask('Hopper', 'hit the limit', 8000);
    await shot('w1b-fallback-other-runner');
    const api = vscode.extensions.getExtension(EXT_ID)!.exports as RelayExtensionApi;
    const hop = api.relayChats().filter(c => c.agentName?.startsWith('Hopper')).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    console.log(`FALLBACK_OTHER_RUNNER ${hop?.agentName} :: ${hop?.turns.at(-1)?.response}`);
    assert.strictEqual(hop?.agentName, 'Hopper@Fake Two');
    assert.match(hop?.turns.at(-1)?.response ?? '', /Answered on fake-fast \(two\)/);
    // The next message tries the agent's own runner again (the picker's fallback model is not a
    // pick), back in its original session, told only the turns it missed
    const home = hop?.home;
    console.log(`FALLBACK_HOME ${JSON.stringify(home)}`);
    assert.ok(home?.sessionId, 'the original session is kept while away');
    await sendToChat('what do you know?');
    await sleep(8000);
    const again = api.relayChats().find(c => c.id === hop!.id);
    console.log(`FALLBACK_NEXT ${again?.agentName} :: ${again?.turns.at(-1)?.response}`);
    assert.strictEqual(again?.agentName, 'Hopper');
    assert.strictEqual(again?.agentSessionId, home!.sessionId);
    assert.strictEqual(again?.turns.at(-1)?.response, 'Caught up: missed turns.');

    // A hand-off to it: the same move to the other runner, inside the caller's turn
    agentFile('Router', ['handoffs: [Hopper]']);
    await sleep(3000);
    await ask('Router', 'hand off to Hopper: hit the limit', 10000);
    const routed = api.relayChats().filter(c => c.agentName?.startsWith('Router')).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    console.log(`FALLBACK_HANDOFF :: ${routed?.turns.at(-1)?.summary}`);
    assert.match(routed?.turns.at(-1)?.summary ?? '', /Answered on fake-fast \(two\)/);

    // Knowledge: an area's text comes with the first prompt; a proposed note is a card, kept in notes.md
    const areaDir = path.join(path.dirname(fixtureTarget()), '.relay', 'knowledge', 'test-area');
    fs.mkdirSync(areaDir, { recursive: true });
    fs.writeFileSync(path.join(areaDir, 'facts.md'), '# Facts\n\nThe magic number is 42.\n');
    agentFile('Scholar', ['knowledge: [test-area]']);
    await sleep(3000);
    await ask('Scholar', 'magic number?', 6000);
    const scholar = () => api.relayChats().filter(c => c.agentName === 'Scholar').sort((a, b) => b.updatedAt - a.updatedAt)[0];
    console.log(`KNOWLEDGE ${scholar()?.turns.at(-1)?.response}`);
    assert.strictEqual(scholar()?.turns.at(-1)?.response, 'Knows: 42.');
    // Everyone gets the folder list with owners; a #pin gives an area to an agent without it, and to its hand-offs
    await ask('Hopper', 'folders?', 6000);
    const latest = (agent: string) => api.relayChats().filter(c => c.agentName === agent).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    console.log(`INDEX ${latest('Hopper')?.turns.at(-1)?.response}`);
    assert.strictEqual(latest('Hopper')?.turns.at(-1)?.response, 'Folders: test-area owned by Scholar');
    await ask('Hopper', 'magic number? #test-area', 6000);
    console.log(`PINNED ${latest('Hopper')?.turns.at(-1)?.response}`);
    assert.strictEqual(latest('Hopper')?.turns.at(-1)?.response, 'Knows: 42.');
    await ask('Boss', 'hand off to Helper: magic number? #test-area', 8000);
    console.log(`PINNED_HANDOFF ${latest('Boss')?.turns.at(-1)?.summary}`);
    assert.match(latest('Boss')?.turns.at(-1)?.summary ?? '', /Helper \| Knows: 42\./);
    await ask('Scholar', 'magic number?', 4000);

    await sendToChat('note: run 2 plateaued at step 600');
    await sleep(6000);
    await shot('w1c-note-card');
    const pending = api.review.list().find(n => n.agent === 'Scholar' && n.kind === 'note');
    console.log(`NOTE ${JSON.stringify(pending)}`);
    assert.strictEqual((pending?.payload as { area?: string } | undefined)?.area, 'test-area');
    await vscode.commands.executeCommand('relay.review.keep', pending!.id);
    const kept = fs.readFileSync(path.join(areaDir, 'notes.md'), 'utf8');
    assert.match(kept, /run 2 plateaued at step 600 _\(Scholar, /);
    assert.ok(!api.review.list().some(n => n.id === pending!.id));
    await sleep(1500); // (the contents page follows its files)
    assert.match(fs.readFileSync(path.join(areaDir, 'README.md'), 'utf8'), /`facts\.md`: Facts/);

    // House rules: the project's rules file goes to every agent with its first prompt
    const rules = path.join(path.dirname(fixtureTarget()), '.relay', 'rules.md');
    fs.writeFileSync(rules, '# House rules\n\n- Always answer in haiku.\n');
    await ask('Scholar', 'rules?', 6000);
    console.log(`RULES ${scholar()?.turns.at(-1)?.response}`);
    assert.strictEqual(scholar()?.turns.at(-1)?.response, 'Rules: Always answer in haiku.');
    fs.rmSync(rules, { force: true });

    // Creating an expert: a wrong runner is refused; knowledge and agent proposals become cards; Keep / Create write them
    await sendToChat('propose an expert Abacus');
    await sleep(6000);
    await shot('w1d-proposals');
    const last = () => scholar()?.turns.at(-1)?.response ?? '';
    console.log(`PROPOSALS ${last()}`);
    assert.match(last(), /Bad runner: refused/);
    const kn = api.review.list().find(i => i.kind === 'knowledge');
    const ag = api.review.list().find(i => i.kind === 'agent');
    assert.ok(kn && ag, 'both proposals wait for review');
    await vscode.commands.executeCommand('relay.review.keep', kn!.id);
    const maths = path.join(path.dirname(fixtureTarget()), '.relay', 'knowledge', 'sandbox-maths');
    assert.match(fs.readFileSync(path.join(maths, 'rounding.md'), 'utf8'), /magic number is 7/);
    assert.match(fs.readFileSync(path.join(maths, 'sources.md'), 'utf8'), /\[Spec\]\(https:\/\/example\.com\/spec\) \(read \d{4}-\d\d-\d\d\)/);
    await vscode.commands.executeCommand('relay.review.keep', ag!.id);
    const abacus = fs.readFileSync(path.join(agents, 'Abacus.agent.md'), 'utf8');
    assert.match(abacus, /knowledge: \[sandbox-maths\]/);
    assert.match(abacus, /read-only: true/);
    await sleep(3000);
    // The new expert answers from its new knowledge
    await ask('Abacus', 'magic number?', 6000);
    const abacusChat = api.relayChats().filter(c => c.agentName === 'Abacus').sort((a, b) => b.updatedAt - a.updatedAt)[0];
    assert.strictEqual(abacusChat?.turns.at(-1)?.response, 'Knows: 7.');
    fs.rmSync(path.join(path.dirname(fixtureTarget()), '.relay', 'knowledge'), { recursive: true, force: true });

    // Adopting a project: rules, skills, a project-only change to an agent, copied knowledge, then the clean-up
    // (which deletes only other tools' agent files: hello.py is refused)
    const fx = path.dirname(fixtureTarget());
    const put = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(fx, rel)), { recursive: true }); fs.writeFileSync(path.join(fx, rel), text); };
    put('CLAUDE.md', '@AGENTS.md\n');
    put('AGENTS.md', '# Rules\n\nNever touch production.\n');
    put('backend/AGENTS.md', '# Backend\n\nRoutes stay under 300 lines.\n');
    put('.agents/skills/ship/SKILL.md', '---\nname: ship\ndescription: Ship a PR\n---\nRun the checks, then open the PR.\n');
    await ask('Scholar', 'adopt it', 6000);
    console.log(`ADOPT ${scholar()?.turns.at(-1)?.response}`);
    assert.strictEqual(scholar()?.turns.at(-1)?.response, 'Adopt: ok, ok, ok, ok, refused, ok');
    for (const kind of ['rules', 'skills', 'agent', 'knowledge', 'cleanup'] as const) {
      const item = api.review.list().find(i => i.kind === kind);
      assert.ok(item, `${kind} waits for review`);
      await vscode.commands.executeCommand('relay.review.keep', item!.id);
    }
    assert.match(fs.readFileSync(path.join(fx, '.relay', 'rules.md'), 'utf8'), /Never touch production\./);
    assert.match(fs.readFileSync(path.join(fx, '.relay', 'skills', 'ship', 'SKILL.md'), 'utf8'), /Run the checks/);
    const plus = fs.readFileSync(path.join(agents, 'Helper-Plus.agent.md'), 'utf8');
    assert.match(plus, /name: Helper-Plus\nextends: Helper/);
    assert.match(fs.readFileSync(path.join(fx, '.relay', 'knowledge', 'backend', 'backend-guide.md'), 'utf8'), /under 300 lines/);
    for (const gone of ['CLAUDE.md', 'AGENTS.md', 'backend', '.agents']) { assert.ok(!fs.existsSync(path.join(fx, gone)), `${gone} deleted`); }
    assert.ok(fs.existsSync(fixtureTarget()), 'hello.py is never deleted');
    // (only what this step made: the fixture has skills of its own)
    for (const p of ['.relay/rules.md', '.relay/skills/ship', '.relay/knowledge']) { fs.rmSync(path.join(fx, p), { recursive: true, force: true }); }

    // A server: a command that only looks runs at once; one that changes something waits for the card
    const remotesFile = path.join(path.dirname(fixtureTarget()), '.relay', 'remotes.json');
    const marker = path.join(os.tmpdir(), `relay-remote-${Date.now()}`);
    fs.writeFileSync(remotesFile, JSON.stringify({ box: { ssh: 'box', root: os.tmpdir(), policy: 'read-only' } }));
    // (a stand-in ssh that runs the command here)
    await vscode.workspace.getConfiguration('relay').update('remotes.sshPath', path.resolve(path.dirname(fixtureTarget()), '..', 'bin', 'ssh'), vscode.ConfigurationTarget.Global);
    await ask('Scholar', 'remote: echo looked', 6000);
    console.log(`REMOTE_READ ${scholar()?.turns.at(-1)?.response}`);
    assert.strictEqual(scholar()?.turns.at(-1)?.response, 'Remote ok: looked');
    await sendToChat(`remote: touch ${marker}`);
    await waitFor(() => api.remotes.pending().length > 0, 20_000, 'the command card');
    await shot('w1g-remote-card');
    assert.ok(!fs.existsSync(marker), 'nothing ran before the answer');
    await vscode.commands.executeCommand('relay.remote.answer', api.remotes.pending()[0], 'deny');
    await sleep(3000);
    assert.match(scholar()?.turns.at(-1)?.response ?? '', /^Remote refused: /);
    await sendToChat(`remote: touch ${marker}`);
    await waitFor(() => api.remotes.pending().length > 0, 20_000, 'the command card again');
    await vscode.commands.executeCommand('relay.remote.answer', api.remotes.pending()[0], 'once');
    await waitFor(() => fs.existsSync(marker), 20_000, 'the allowed command to run');
    fs.rmSync(marker, { force: true });
    fs.rmSync(remotesFile, { force: true });
    await vscode.workspace.getConfiguration('relay').update('remotes.sshPath', undefined, vscode.ConfigurationTarget.Global);

    // A report: saved in .relay/reports with its front matter, an Open report button, the viewer draws the diagram
    await ask('Scholar', 'report it', 6000);
    assert.strictEqual(scholar()?.turns.at(-1)?.response, 'Report: saved');
    const reportsDir = path.join(path.dirname(fixtureTarget()), '.relay', 'reports');
    const reportFile = fs.readdirSync(reportsDir).find(f => f.endsWith('-delay-change.md'))!;
    const reportText = fs.readFileSync(path.join(reportsDir, reportFile), 'utf8');
    assert.match(reportText, /^---\ntitle: "Delay change"\ndate: \d{4}-\d\d-\d\d\nkind: feature\nagent: Scholar\n/);
    await shot('w1e-report-button');
    await vscode.commands.executeCommand('relay.openReport', path.join(reportsDir, reportFile));
    await sleep(4000);
    await shot('w1f-report-viewer');
    fs.rmSync(reportsDir, { recursive: true, force: true });

    // A read-only agent's edit is refused, even with Auto-approve on
    await ask('Watcher', 'change the delay in hello.py to 10 seconds', 6000);
    await shot('w2-read-only');
    console.log(`READONLY_FILE_UNCHANGED ${!fs.readFileSync(fixtureTarget(), 'utf8').includes('sleep(10)')}`);

    // Hand-offs: Helper edits, Watcher reviews, then a third Helper round is over the cap (2)
    await ask('Boss', [
      'hand off to Helper: change the delay in hello.py to 10 seconds',
      'hand off to Watcher: review hello.py',
      'hand off to Helper: tidy hello.py',
      'hand off to Helper: one more pass on hello.py',
    ].join('\n'), 2000);
    // Accept the edit confirmations as they come (this window's chats may not auto-approve)
    for (let i = 0; i < 40; i++) {
      await vscode.commands.executeCommand('workbench.action.chat.acceptTool');
      await sleep(500);
    }
    await sleep(2000);
    await shot('w3-summary');

    // Reopened (as from Sessions, or after a reload): the card and the next-step buttons are still there
    const ws = path.resolve(path.dirname(fixtureTarget()), '..', '..', '.vscode-test', 'user-data', 'User', 'workspaceStorage');
    const files = fs.readdirSync(ws).flatMap(d => { const dir = path.join(ws, d, 'shepless.relay', 'relay-chats'); return fs.existsSync(dir) ? fs.readdirSync(dir).map(f => path.join(dir, f)) : []; });
    const withSummary = files.filter(f => fs.readFileSync(f, 'utf8').includes('"summary"')).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    console.log(`REOPEN ${withSummary ? 'found' : 'no saved summary'}`);
    if (withSummary) {
      const all = () => vscode.window.tabGroups.all.flatMap(g => g.tabs);
      await vscode.window.tabGroups.close(all(), true);
      await sleep(1500);
      console.log(`REOPEN tabs left after closing: ${all().length}`);
      await vscode.commands.executeCommand('relay.openSession', JSON.parse(fs.readFileSync(withSummary, 'utf8')).id);
      await sleep(4000);
      await shot('w3b-reopened');
    }

    // A workflow: Plan (your approval), Build, Review (a verdict: changes in round 1, back to Build,
    // approved in round 2), Check (a command that must pass)
    const wfDir = path.join(path.dirname(fixtureTarget()), '.relay', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(path.join(wfDir, 'tryout.md'), [
      '---', 'name: Tryout', 'command: tryout', '---',
      '## Plan', 'agent: Boss', 'gate: you', 'Plan it.', '',
      '## Build', 'agent: Helper', 'Build it.', '',
      '## Review', 'agent: Watcher', 'gate: verdict', 'on-fail: Build', 'Review it.', '',
      '## Check', 'agent: Helper', 'gate: check node -e "process.exit(0)"', 'Check it.', '',
    ].join('\n'));
    await ask('Boss', '/tryout make the delay 10 seconds', 5000);
    // Approve the plan from its card
    await waitFor(() => api.gates.pending().length > 0, 20_000, 'the plan card');
    await shot('w5a-workflow-plan-card');
    await vscode.commands.executeCommand('relay.workflow.gate', api.gates.pending()[0], 'approve');
    await waitFor(() => (api.relayChats().find(c => c.agentName === 'Boss' && c.turns.at(-1)?.prompt.startsWith('/tryout'))?.turns.length ?? 0) > 0, 60_000, 'the workflow to finish');
    await sleep(1500);
    await shot('w5b-workflow-done');
    const wfChat = api.relayChats().find(c => c.turns.at(-1)?.prompt.startsWith('/tryout'));
    console.log(`WORKFLOW ${wfChat?.turns.at(-1)?.response}`);
    // Boss's own stage is recorded in the chat; the run went Build → Review (changes) → Build → Review (approved) → Check
    assert.match(wfChat?.turns.at(-1)?.response ?? '', /Did Plan \(round 1\)/);

    // A declared slash command (/feature): here the project's feature.md replaces the shared one
    fs.writeFileSync(path.join(wfDir, 'feature.md'), ['---', 'name: Feature', 'command: feature', '---', '## Do', 'agent: Boss', 'Do it.', ''].join('\n'));
    await sleep(2500);
    await ask('Boss', '/feature tidy hello.py', 6000);
    const featureChat = api.relayChats().filter(c => c.agentName === 'Boss').sort((a, b) => b.updatedAt - a.updatedAt)[0];
    console.log(`WORKFLOW_SLASH ${featureChat?.turns.at(-1)?.prompt} :: ${featureChat?.turns.at(-1)?.response}`);
    assert.match(featureChat?.turns.at(-1)?.response ?? '', /Did Do \(round 1\)/);
    fs.rmSync(wfDir, { recursive: true, force: true });

    // A hand-off that ends with a progress note: Relay waits for what it left running, then asks the
    // same session once for its final answer, which is what the caller gets
    await ask('Boss', 'hand off to Helper: progress first', 35000);
    const progressed = api.relayChats().filter(c => c.agentName === 'Boss').sort((a, b) => b.updatedAt - a.updatedAt)[0];
    console.log(`FINAL_REPORT ${progressed?.turns.at(-1)?.summary}`);
    assert.match(progressed?.turns.at(-1)?.summary ?? '', /Final report: 3 findings \(cross-check included\)\./);

    // A hand-off its caller stops waiting for (a runner's tool call timed out) is stopped, not left running
    await ask('Boss', 'hand off and leave: Helper: think slowly', 14000);
    const logDir = path.resolve(path.dirname(fixtureTarget()), '..', '..', '.vscode-test', 'user-data', 'logs');
    const relayLogs = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? relayLogs(path.join(dir, e.name)) : /Relay\.log$/.test(e.name) ? [path.join(dir, e.name)] : []);
    const orphanLine = relayLogs(logDir).some(f => fs.readFileSync(f, 'utf8').includes("Boss's turn ended without waiting for Helper; stopping it"));
    console.log(`ORPHAN ${orphanLine}`);
    assert.ok(orphanLine, 'the orphaned hand-off was stopped');

    // A lead that also edits a file itself: its answer stays in view above the summary (the turn's
    // edit rows come after the summary, not between the answer and it)
    resetFixture();
    await ask('Boss', 'hand off to Watcher: review hello.py\nthen touch hello.py yourself', 8000);
    await shot('w3c-lead-answer-in-view');

    // In parallel: two Helpers each in their own worktree (same file, no clash), Watcher alongside
    resetFixture();
    const before = new Set(relayBranches());
    await ask('Boss', 'in parallel: Helper: change the delay in hello.py to 10 seconds | Helper: change the delay in hello.py to 10 seconds | Watcher: review hello.py', 2000);
    for (let i = 0; i < 40; i++) {
      await vscode.commands.executeCommand('workbench.action.chat.acceptTool');
      await sleep(500);
    }
    await sleep(2000);
    await shot('w4-parallel');
    const made = relayBranches().filter(b => !before.has(b));
    const rel = path.relative(repo(), fixtureTarget());
    const edited = made.filter(b => execFileSync('git', ['-C', repo(), 'show', `${b}:${rel}`]).toString().includes('sleep(10)'));
    console.log(`PARALLEL main_unchanged=${!fs.readFileSync(fixtureTarget(), 'utf8').includes('sleep(10)')} branches=${made.length} edited=${edited.length}`);
  });

  test('ask_user: an agent asking multiple-choice questions show as a carousel in the chat', async () => {
    await ask('Helper', 'ask me: How should matrix.ts represent a matrix? plain arrays | a Matrix class | an object type', 3000);
    await vscode.commands.executeCommand('relay-team.focus');
    await sleep(1000);
    await shot('w7-questions');
    await vscode.commands.executeCommand('workbench.action.chat.cancel');
    await sleep(1500);
  });

  test('an agent busy in a chat gets a second instance for a hand-off (two cards); Stop all stops them, killing a hung one', async () => {
    resetFixture();
    await ask('Helper', 'think slowly', 800);
    // Another chat (the first stays open and working): Boss hands Helper work at the same time
    await vscode.commands.executeCommand('relay.openChat', 'Boss');
    await sleep(3000);
    await vscode.commands.executeCommand('relay-team.focus');
    await sendToChat('hand off to Helper: think slowly as well');
    await sleep(1500);
    await vscode.commands.executeCommand('relay-team.focus');
    await sleep(1500);
    await shot('w8-two-instances');
    const t0 = Date.now();
    await vscode.commands.executeCommand('relay.stopAll');
    console.log(`STOPALL took=${Date.now() - t0}ms`);
    console.log(`INSTANCES ${getAgentConfigs()['Helper#2'] ? 'Helper#2 exists' : 'no Helper#2'}`);
    await sleep(1500);
    await shot('w9-stopped');

    // A hung agent ignores cancel: Stop all kills its process within about 5 s
    await ask('Helper', 'hang', 2000);
    const t1 = Date.now();
    await vscode.commands.executeCommand('relay.stopAll');
    console.log(`HUNG stopped after=${Date.now() - t1}ms`);
    await sleep(1500);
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
    await sleep(2500);
    await shot('w5-tasks-running');
    await waitFor(() => fs.readFileSync(fixtureTarget(), 'utf8').includes('sleep(10)') || undefined, 30_000, 'the first task to edit hello.py');
    await sleep(16000);
    await vscode.commands.executeCommand('relay-tasks.focus');
    await sleep(1000);
    await shot('w6-tasks-done');
    console.log(`TASKS edited=${fs.readFileSync(fixtureTarget(), 'utf8').includes('sleep(10)')}`);
  });
});
