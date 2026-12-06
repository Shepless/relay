import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useStoredPlans } from '../roadmap/PlanFiles';
import { buildDashboard } from '../runtime/board/dashboard';
import type { CommandRunner } from '../runtime/commands/CommandRunner';
import { callTool } from '../runtime/orchestration/tools';
import { useRecordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import type { Item, Session } from '../shared/contracts/journal';
import { CHANGED_NOTICE } from '../shared/relayChanged';
import { readSettings } from '../shared/settings';
import { agentTools } from './agentTools';
import { createPlan, type PlanEnv } from './PlanService';
import { slicePlanOf } from './runtimeDeps';

const ROOT = path.resolve(__dirname, '..', '..');

/**
 * Every place Relay asks the owner in the app's own dialog (a confirm, a line of text, a pick), each by its file, the
 * function or window request it is in, and the kind of dialog; and who starts it. Every one is the owner's own click
 * in a window. What an agent's action needs of the owner is never here: it is a card in the agent's chat
 * (`OwnerCard` in leadActions.ts), which waits for their click with no window, through a reload or a restart.
 * A new dialog fails the guard below until it is added here, as the owner's, with the button that starts it.
 */
const OWNER_DIALOGS: Record<string, string> = {
  'src/app/engine/hostEnv.ts › ask › ask': 'the app\'s dialogs themselves (Questions, one for every window)',
  'src/app/engine/hostEnv.ts › confirm › ask': 'the app\'s dialogs themselves (Questions, one for every window)',
  'src/app/engine/hostEnv.ts › pick › ask': 'the app\'s dialogs themselves (Questions, one for every window)',
  'src/app/engine/windowRequests.ts › deleteChats › confirm': 'the chat list\'s Delete (Lead deletes a chat on a card: chat_manage)',
  'src/plan/planProduct.ts › allowRun › confirm': 'the Run page\'s Start, Stop and Restart (an agent\'s run is a card first: runCard, then byAgent)',
  'src/plan/planBuild.ts › setCheck › ask': 'the set-up\'s "Set the test command" (Lead gives the command itself: project_setup)',
  'src/plan/planProduct.ts › runRestore › confirm': 'Your data\'s Restore (Lead: backup_restore, a card)',
  'src/plan/planEdit.ts › deleteSlice › confirm': 'the slice\'s Delete (an agent: slice_remove, a card; asked = true)',
  'src/plan/planEdit.ts › deleteMilestone › confirm': 'the milestone\'s Delete (an agent: milestone_remove, a card; asked = true)',
  'src/plan/planRelease.ts › commitFirst › ask': 'the merge\'s "Commit first" (Lead: git_tidy commit_first, a card)',
  'src/plan/planBuild.ts › stopSlice › confirm': 'the Board\'s Stop, when it asks (Lead: slice_stop, which never asks)',
  'src/plan/knowledgeFiles.ts › addFile › ask': 'the Knowledge page\'s "New file" (Lead: topic_write)',
  'src/plan/knowledgeFiles.ts › remove › confirm': 'the Knowledge page\'s Delete (Lead: topic_remove, a card; asked = true)',
  'src/plan/knowledgeFiles.ts › create › ask': 'the Knowledge page\'s "New topic" (Lead: topic_save)',
  'src/plan/screenRequests.ts › fix › ask': 'the set-up\'s "Make a branch" (Lead gives the name itself: project_setup)',
  'src/plan/screenRequests.ts › setRelease › ask': 'the release note\'s "Another way" (Lead: release_recipe_save)',
  'src/plan/screenRequests.ts › host.git.drop › confirm': 'the Git page\'s Drop (Lead: git_tidy drop_stash, a card)',
  'src/plan/screenRequests.ts › host.git.removeCopy › confirm': 'the Git page\'s Remove (Lead: git_tidy remove_copy, a card)',
  'src/plan/subscriptions.ts › add › pick': 'Subscriptions\' Add (the owner\'s alone: host.subs.add)',
  'src/plan/subscriptions.ts › add › ask': 'Subscriptions\' Add (the owner\'s alone: host.subs.add)',
  'src/plan/subscriptions.ts › remove › confirm': 'Subscriptions\' Remove (Lead: ai_tools remove, a card; asked = true)',
};

/** Each dialog asked in Relay's source, as `file › where › kind` (the function or request it is in, found above it). */
function dialogSites(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        files.push(full);
      }
    }
  };
  walk(path.join(ROOT, 'src'));
  const call = /\b(?:env|questions)\.(confirm|ask|pick)\(/;
  const keywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'await']);
  const definitions = [/^\s*(?:async\s+)?(\w+)\(.*\{\s*$/, /^\s*(?:const|let)\s+(\w+)\s*=\s*async\b/, /^\s*'([\w.]+)':\s*async\b/, /^\s*(\w+):\s*async\b/];
  const sites: string[] = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, at) => {
      const found = call.exec(line);
      if (!found) {
        return;
      }
      let where = '?';
      for (let back = at; back >= 0 && where === '?'; back--) {
        const named = definitions.map((definition) => definition.exec(lines[back])).find((match) => match && !keywords.has(match[1]));
        where = named ? named[1] : '?';
      }
      sites.push(`${path.relative(ROOT, file).split(path.sep).join('/')} › ${where} › ${found[1]}`);
    });
  }
  return sites;
}

suite('No agent\'s action goes through a window dialog: the owner is asked on a card in the chat, which cannot be lost', () => {
  test('every dialog in Relay is listed here, and each is the owner\'s own click in a window', () => {
    const sites = dialogSites();
    assert.ok(sites.length > 10, 'the dialogs were read');
    assert.deepEqual([...new Set(sites)].sort(), Object.keys(OWNER_DIALOGS).sort(), 'a dialog was added or moved: an agent\'s action is put to the owner as a card (OwnerCard in leadActions.ts), never a dialog; the owner\'s own is listed in OWNER_DIALOGS with the button that starts it');
  });

  test('what agents call never asks in a dialog: deletes are asked already, runs are an agent\'s, and the window handlers Lead uses have their dialogs answered from the tool', () => {
    const source = (file: string) => fs.readFileSync(path.join(ROOT, 'src', ...file.split('/')), 'utf8');
    const agentSide = ['plan/agentTools.ts', 'plan/leadActions.ts', 'plan/leadCards.ts', 'plan/leadChats.ts', 'plan/leadSetup.ts', 'plan/leadPlanActs.ts', 'plan/leadAgents.ts', 'plan/leadTopics.ts'].map(source).join('\n');
    assert.doesNotMatch(agentSide, /\benv\.(confirm|ask|pick)\(/);
    const calls = (name: string) => [...agentSide.matchAll(new RegExp(`plan\\.${name}\\(([^)]*)\\)`, 'g'))].map((found) => found[1]);
    for (const name of ['deleteSlice', 'deleteMilestone']) {
      assert.ok(calls(name).length, `${name} is called`);
      assert.deepEqual(calls(name).filter((args) => !/,\s*true$/.test(args)), [], `${name} from an agent is always asked already (the owner's click on its card)`);
    }
    for (const name of ['runStart', 'runStop', 'runRestart']) {
      assert.ok(calls(name).length, `${name} is called`);
      assert.deepEqual(calls(name).filter((args) => !/(^|,\s*)true$/.test(args)), [], `${name} from an agent is always byAgent: never the Run page's dialog`);
    }
    for (const name of ['runRestore', 'setCheck', 'commitFirst', 'runRestartNew']) {
      assert.deepEqual(calls(name), [], `${name} asks in a dialog: an agent never calls it`);
    }
    assert.deepEqual(calls('stopSlice').filter((args) => /,/.test(args)), [], 'slice_stop never asks');
    // (the window's own handlers Lead is given: none that asks in a dialog is reached; its value comes with the tool)
    const lead = ['plan/leadActions.ts', 'plan/leadCards.ts', 'plan/leadChats.ts', 'plan/leadSetup.ts', 'plan/leadPlanActs.ts', 'plan/leadAgents.ts', 'plan/leadTopics.ts'].map(source).join('\n');
    assert.deepEqual([...new Set([...lead.matchAll(/host\('(host\.[\w.]+)'/g)].map((found) => found[1]))].sort(), ['host.note.act', 'host.project.remove', 'host.setup.fix', 'host.setup.get', 'host.setup.hide']);
    for (const asks of ['setCheck', 'branch', 'releaseOther', 'scm']) {
      assert.match(lead, new RegExp(`if \\(action === '${asks}'\\) \\{`), `${asks} asks in a dialog: Lead's project_setup answers it before the window's handler is reached`);
    }
    assert.match(lead, /remove: async \(name\) => \(\(await input\.knowledge\.remove\(name, true\)\)/);
    assert.match(lead, /remove: \(name: string\) => \(input\.subs as NonNullable<typeof input\.subs>\)\.remove\(name, true\)/);
  });
});

/** The project's commands, scripted: each answered by the first rule that matches it. */
class Commands implements CommandRunner {
  seen: string[] = [];
  async run(input: Parameters<CommandRunner['run']>[0]) {
    this.seen.push(input.command);
    return { code: 0, timedOut: false, tail: '' };
  }
}

const PLAN = (what: string) => `## Outcome\n\n${what} works.\n\n## Acceptance\n\n- [ ] ${what} gives the right answer (proof: tests | id: right-answer)\n\n## Tasks\n\n- [ ] Write it\n`;

/**
 * An agent's delete with no window connected (the engine on its own, as in wan-editor on 2026-11-30, when
 * `app.question_unasked` said "no window" and the delete reached Lead as the owner's no): a card in its chat that waits.
 */
suite('An agent\'s delete with no window: a card that waits for the owner\'s click', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let records: string;
  let lead: Session;
  let plan: ReturnType<typeof createPlan>;
  let commands: Commands;
  const stops: (() => void)[] = [];
  /** What was asked in a dialog: with no window, each is answered as Questions answers it (nobody: no). */
  const dialogs: string[] = [];
  const state = new Map<string, unknown>();
  const call = async (name: string, args: Record<string, unknown> = {}) => callTool(runtime.tools, lead.id, name, args);
  const card = () => runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question' && item.payload.state === 'open').at(-1) as Item | undefined;
  const lines = () => runtime.journal.listItems(lead.id).filter((item: Item) => item.kind === 'notice' && item.payload.noticeKind === CHANGED_NOTICE).map((item) => String(item.payload.text));
  const toldLead = (text: RegExp) => runtime.journal.listItems(lead.id).some((item) => item.kind === 'user_message' && text.test(String(item.payload.text)));
  const click = (label: string) => {
    const open = card();
    const option = (open?.payload.options as { id: string; label: string }[] | undefined)?.find((one) => one.label === label);
    assert.ok(open && option, `the card has "${label}"`);
    assert.ok(runtime.sessions.answer(lead.id, open.itemId, { optionId: option.id }).ok);
  };
  const waitFor = async (what: string, check: () => boolean) => {
    const deadline = Date.now() + 10000;
    while (!check()) {
      assert.ok(Date.now() < deadline, `timed out waiting for ${what}: the lines were ${JSON.stringify(lines().slice(-2))}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  };
  const slices = () => plan.get().milestones.flatMap((milestone) => milestone.slices.map((slice) => slice.specPath));
  const env = (): PlanEnv => ({
    root: () => repo,
    watchRecords: () => () => undefined,
    state: { get: (key) => state.get(key) as never, set: (key, value) => void state.set(key, value) },
    settings: readSettings(() => undefined),
    leadAgent: () => 'Lead',
    openChat: () => undefined,
    openToRead: async () => undefined,
    ask: async (question) => (dialogs.push(question.title), undefined),
    confirm: async (question) => (dialogs.push(question.message), false),
    openExternal: async () => undefined,
    showText: async () => undefined,
    onDispose: (stop) => void stops.push(stop),
  });
  /** The engine started (again, after a restart), and Relay's actions given as the app gives them. */
  const start = async () => {
    runtime = await world.start();
    plan = createPlan(env(), runtime, () => undefined);
    plan.movePlan();
    runtime.relayActions = agentTools(runtime, plan, () => repo, undefined, undefined, async () => null, { write: async () => undefined });
  };
  const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));

  setup(async () => {
    world = new TestWorld();
    world.inCharge = 'Lead';
    world.permissions = 'auto';
    commands = new Commands();
    world.commands = commands;
    world.slicePlan = slicePlanOf as typeof world.slicePlan;
    dialogs.length = 0;
    state.clear();
    fs.mkdirSync(path.join(world.dir, 'ws'));
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    records = path.join(fs.realpathSync(world.dir), 'records');
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=o@example.test', '-c', 'user.name=O', 'commit', '-q', '--allow-empty', '-m', 'start'], { cwd: repo });
    write(path.join(records, 'roadmap.md'), '# Roadmap\n\n## m1: First things\n\n- status: active\n\n## m2: Later things\n\n- status: planned\n');
    write(path.join(records, 'milestones', 'm1', 'roadmap.md'), '---\ntitle: First things\nmilestone: m1\n---\n\n- [ ] `01-parser.md` The parser\n- [ ] `02-printer.md` The printer\n');
    write(path.join(records, 'milestones', 'm1', '01-parser.md'), `---\ntitle: The parser\n---\n\n${PLAN('The parser')}`);
    write(path.join(records, 'milestones', 'm1', '02-printer.md'), `---\ntitle: The printer\n---\n\n${PLAN('The printer')}`);
    write(path.join(records, 'milestones', 'm2', 'roadmap.md'), '---\ntitle: Later things\nmilestone: m2\n---\n\n- [ ] `01-later.md` Later\n');
    write(path.join(records, 'milestones', 'm2', '01-later.md'), `---\ntitle: Later\n---\n\n${PLAN('Later')}`);
    await start();
    const opened = await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo });
    assert.ok(opened.ok);
    lead = opened.value;
  });
  teardown(async () => {
    stops.splice(0).forEach((stop) => stop());
    await world.shutdown();
    useStoredPlans(undefined);
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  test('slice_remove puts a card up and waits (shown in Needs you); "Keep" keeps the slice, "Delete" deletes it; no dialog is ever asked', async () => {
    const A = '.relay/milestones/m1/01-parser.md';
    assert.ok(slices().includes(A));
    const asked = await call('slice_remove', { slice: A });
    assert.equal(asked.isError, false, asked.text);
    assert.match(asked.text, /waiting for the owner's click/i);
    assert.doesNotMatch(asked.text, /did not confirm/);
    assert.equal(card()?.payload.title, 'Delete the slice "The parser"? Its plan file and its line in First things are removed.');
    assert.deepEqual((card()?.payload.options as { label: string }[]).map((option) => option.label), ['Delete', 'Keep']);
    assert.equal(lines().at(-1), 'Lead asked you whether to delete the slice "The parser" from ws.');
    // (it waits: in Needs you, and nothing is done before the click)
    const needs = buildDashboard(runtime.journal, runtime.orchestration, [], { recent: 12 }).needsYou;
    assert.ok(needs.some((need) => need.sessionId === lead.id && need.questionId === card()?.itemId), 'the card is in Needs you');
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(slices().includes(A), 'nothing is deleted before the click');
    // "Keep": kept, said, and Lead told
    click('Keep');
    await waitFor('"kept" to be said', () => lines().at(-1) === 'Nothing was done: you chose not to delete the slice "The parser" from ws.');
    assert.ok(slices().includes(A));
    await waitFor('Lead to be told', () => toldLead(/^The user chose "Keep": nothing was done\./));
    // "Delete": deleted, through the Delete button's own path, and Lead told
    assert.equal((await call('slice_remove', { slice: A })).isError, false);
    click('Delete');
    await waitFor('the slice to go', () => !slices().includes(A));
    await waitFor('the line', () => lines().at(-1) === 'The slice "The parser" is deleted, as you said.');
    await waitFor('Lead to be told', () => toldLead(/^The user said "Delete": The slice "The parser" is deleted\./));
    assert.ok(slices().includes('.relay/milestones/m1/02-printer.md'), 'only that one');
    // milestone_remove: the same card
    assert.match((await call('milestone_remove', { id: 'm2' })).text, /waiting for the owner's click/i);
    assert.equal(card()?.payload.title, 'Delete the milestone "Later things"? Its entry in the roadmap and its 1 slice plan are removed. Work already merged stays in your project.');
    click('Delete');
    await waitFor('the milestone to go', () => !plan.get().milestones.some((milestone) => milestone.id === 'm2'));
    assert.deepEqual(dialogs, [], 'no dialog was asked');
  });

  test('the card survives an engine restart, and its click still deletes the slice after it', async () => {
    const B = '.relay/milestones/m1/02-printer.md';
    assert.match((await call('slice_remove', { slice: B })).text, /waiting for the owner's click/i);
    const asked = card();
    assert.ok(asked);
    // Relay is closed and opened again: the card is still open, and the same one
    await runtime.shutdown();
    stops.splice(0).forEach((stop) => stop());
    await start();
    assert.equal(card()?.itemId, asked.itemId);
    assert.equal(card()?.payload.state, 'open');
    assert.ok(slices().includes(B), 'nothing done by the restart');
    click('Delete');
    await waitFor('the slice to go', () => !slices().includes(B));
    await waitFor('the line', () => lines().at(-1) === 'The slice "The printer" is deleted, as you said.');
    assert.deepEqual(dialogs, [], 'no dialog was asked');
  });

  test('product_run with commands not allowed yet: a card, never the Run page\'s dialog; the click allows them and starts it', async () => {
    write(path.join(records, 'run.json'), JSON.stringify({ start: 'bash start.sh', stop: 'echo stop' }));
    fs.writeFileSync(path.join(repo, 'start.sh'), '');
    const asked = await call('product_run', { do: 'start' });
    assert.equal(asked.isError, false, asked.text);
    assert.match(asked.text, /waiting for the owner's click/i);
    assert.equal(card()?.payload.title, 'Run ws with these commands? To start it: bash start.sh. To stop it: echo stop. Relay runs them for you from now on.');
    assert.ok(!commands.seen.includes('bash start.sh'), 'nothing is run before the click');
    click('Allow and start it');
    await waitFor('it to start', () => commands.seen.includes('bash start.sh'));
    await waitFor('Lead to be told', () => toldLead(/^The user said "Allow and start it": Relay may run ws with those commands, and it is started\./));
    // Allowed now: stored in runtime.consents (standing_answers), so it shows in Settings & project_setup and can be forgotten
    assert.equal(plan.commandsAllowed({ start: 'bash start.sh', stop: 'echo stop' }), true);
    const listed = await runtime.request('answers.list', {});
    assert.ok(listed.ok);
    const runAnswer = listed.value.find((row) => row.key.startsWith('run:'));
    assert.ok(runAnswer, 'run allowance is stored in standing_answers');
    await runtime.request('answers.remove', { key: runAnswer.key });
    assert.equal(plan.commandsAllowed({ start: 'bash start.sh', stop: 'echo stop' }), false, 'forgetting the standing answer revokes run allowance');
    assert.deepEqual(dialogs, [], 'no dialog was asked');
  });
});
