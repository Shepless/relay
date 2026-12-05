import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ChatView } from '../chat/ChatView';
import { ClockProvider } from '../ui';
import { renderToStaticMarkup } from 'react-dom/server';
import { needsOf } from '../../../src/shared/needs';
import { feedOf } from './acts';
import { matchCommands } from '../next/CommandBar';
import { homeActions, withCode } from './Home';
import { DONE_SHOWN, ProjectPage, runSaid } from './Project';
import { ProjectSwitch, switchKey } from './ProjectSwitch';
import { RemoveChoices } from './Remove';
import { initialsOf } from '../projects';
import { EarlierChats } from './Sections';
import { splitActions } from '../kit';
import { starting, withSlice } from '../actions';
import { CANVASED, EVERY_PROJECT, GLOBAL_SECTIONS, HOME_ACROSS, LISTED, PROJECT_SECTIONS, SECTIONS, commandsOf, routeFromOpen, toastMs } from './Shell';
import { cellOf, countOf, doneThisWeek, milestoneLine, milestoneNow, projectLine, entriesOf, standingOf, type SliceEntry, replyLinkSaid } from './model';
import { noop, MIN, NOW, record, slice, slices, milestone, plan, entries, entry } from './shellTestKit';

suite('Toasts', () => {
  test('a toast is read and then goes: a few seconds, more for a problem and for more words, never more than twenty', () => {
    // A toast is read and then goes: a few seconds, more for a problem and for more words, never more than twenty
    assert.deepEqual([toastMs({ text: 'Plan agreed.', bad: false }), toastMs({ text: 'Plan agreed.', bad: true }), toastMs({ text: 'x'.repeat(1000), bad: true })], [5480, 9480, 20000]);
  });
});

suite('The bar: what a page can do', () => {
  const act = (label: string, more: Record<string, unknown> = {}) => ({ label, run: noop, ...more });
  const names = (actions: Parameters<typeof splitActions>[0]) => ((split) => [split.shown.map((action) => action.label), split.more.map((action) => action.label)])(splitActions(actions));
  test('at most two buttons have words, the main one last; what is rare or cannot be undone is under More; More is never there for one thing alone', () => {
    // The main thing is last, with one other before it; the rest, and what cannot be undone, are under More
    assert.deepEqual(names([act('Open its chat'), act('Agree the plan', { primary: true }), act('Open its plan file', { rare: true }), act('Delete', { danger: true })]), [['Open its chat', 'Agree the plan'], ['Open its plan file', 'Delete']]);
    // One rare thing and room in the bar: it is a button, and there is no More
    assert.deepEqual(names([act('Open its chat'), act('Open its plan file', { rare: true })]), [['Open its plan file', 'Open its chat'], []]);
    assert.deepEqual(names([act('Delete', { danger: true })]), [['Delete'], []]);
    // What cannot be undone is never beside another button, even alone under More; and More is never the only thing in a bar
    assert.deepEqual(names([act('Plan its slices', { primary: true }), act('Delete', { danger: true })]), [['Plan its slices'], ['Delete']]);
    assert.deepEqual(names([act('Open its plan file', { rare: true }), act('Delete', { danger: true })]), [['Open its plan file'], ['Delete']]);
    // No room: the one thing stays under More, not as a third button
    assert.deepEqual(names([act('Quick check'), act('Read and edit it', { primary: true }), act('Research it', { rare: true })]), [['Quick check', 'Read and edit it'], ['Research it']]);
    // Three plain things: two are shown, the third is under More
    assert.deepEqual(names([act('One'), act('Two'), act('Three'), false, null]), [['One', 'Two'], ['Three']]);
    assert.deepEqual(names([]), [[], []]);
  });
});

suite('The full layout: getting around', () => {
  test('the rail separates top project sections (Lead, App Preview, Roadmap, Board, Knowledge, Git, Project Settings) from bottom global sections (Agents, Subscriptions, Settings)', () => {
    assert.deepEqual(
      PROJECT_SECTIONS.map(([, label]) => label),
      ['Lead', 'App Preview', 'Roadmap', 'Board', 'Knowledge', 'Git', 'Project Settings'],
    );
    assert.deepEqual(
      GLOBAL_SECTIONS.map(([, label]) => label),
      ['Agents', 'Subscriptions', 'Efficiency', 'Settings'],
    );
    assert.deepEqual(
      SECTIONS.map(([, label]) => label),
      ['Lead', 'App Preview', 'Roadmap', 'Board', 'Knowledge', 'Git', 'Project Settings', 'Agents', 'Subscriptions', 'Efficiency', 'Settings'],
    );
    // (the old names are nowhere on the rail; with every project together its first section is Home across them)
    assert.ok(!SECTIONS.some(([id, label]) => (id as string) === 'chats' || label === 'Chats' || label === 'Product' || label === 'Project' || label === 'Run' || label === 'Home'));
    assert.equal(HOME_ACROSS, 'Home');
    assert.deepEqual(LISTED, ['agents', 'usage', 'knowledge']);
    assert.deepEqual(CANVASED, ['slices', 'roadmap', 'board']);
    assert.deepEqual(EVERY_PROJECT, ['slices', 'agents', 'usage', 'settings']);
  });

  test('routeFromOpen resolves legacy boot and notification open strings into React Router routes', () => {
    assert.deepEqual(routeFromOpen(undefined, 'p1', false), { kind: 'project', projectId: 'p1', section: 'lead' });
    assert.deepEqual(routeFromOpen(undefined, undefined, true), { kind: 'all' });
    assert.deepEqual(routeFromOpen('product/how', 'p1'), { kind: 'project', projectId: 'p1', section: 'preview', preview: { page: 'how' } });
    assert.deepEqual(routeFromOpen('chat/s1', 'p1'), { kind: 'project', projectId: 'p1', section: 'chat', sessionId: 's1' });
    assert.deepEqual(routeFromOpen('milestone/M1', 'p1'), { kind: 'project', projectId: 'p1', section: 'roadmap', drawer: { kind: 'milestone', id: 'M1' } });
    assert.deepEqual(routeFromOpen('slice/changes/.relay/M1/01.md', 'p1'), {
      kind: 'project',
      projectId: 'p1',
      section: 'lead',
      drawer: { kind: 'slice', specPath: '.relay/M1/01.md', tab: 'changes' },
    });
    assert.deepEqual(routeFromOpen('usage', 'p1'), { kind: 'subscriptions', subscriptions: { view: 'index' } });
    assert.deepEqual(routeFromOpen('agents', 'p1'), { kind: 'agents', agents: { view: 'index' } });
    assert.deepEqual(routeFromOpen('settings/notifications', 'p1'), { kind: 'globalSettings', tab: 'notifications' });
    assert.deepEqual(routeFromOpen('settings/server', 'p1'), { kind: 'globalSettings', tab: 'server' });
    assert.deepEqual(routeFromOpen('settings/health', 'p1'), { kind: 'globalSettings', tab: 'health' });
    assert.deepEqual(routeFromOpen('settings', 'p1'), { kind: 'project', projectId: 'p1', section: 'settings', tab: 'general' });
    assert.deepEqual(routeFromOpen('settings/logs', undefined), { kind: 'globalSettings', tab: 'logs' });
    assert.deepEqual(routeFromOpen('settings', undefined), { kind: 'globalSettings', tab: 'general' });
  });

  test('the command bar: the slices under way, earlier chats, every section, and the window; each goes straight there; there is no New chat', () => {
    const went: unknown[] = [];
    const commands = commandsOf({
      entries,
      chats: [{ id: 's1', title: 'Plan the Foundation milestone' }],
      projectId: 'p1',
      go: (to) => went.push(to),
      full: () => went.push('full'),
      narrow: false,
    });
    assert.deepEqual(
      commands.map((command) => command.label),
      ['Slice v1 · 02: Job queue', 'Slice v1 · 03: Scrapbook grid', 'Slice v1 · 04: Prompts', 'Slice v1 · 07: Timeline', 'Chat: Plan the Foundation milestone', 'Lead', 'App Preview', 'Roadmap', 'Board', 'Knowledge', 'Git', 'Project Settings', 'Agents', 'Subscriptions', 'Efficiency', 'Settings', 'Collapse: put Relay beside your code'],
    );
    assert.deepEqual(matchCommands(commands, 'grid').map((command) => command.label), ['Slice v1 · 03: Scrapbook grid']);
    matchCommands(commands, 'slice 03')[0].run();
    matchCommands(commands, 'collapse')[0].run();
    assert.deepEqual(matchCommands(commands, 'new chat'), []);
    matchCommands(commands, 'plan the foundation')[0].run();
    assert.deepEqual(went, [
      { kind: 'project', projectId: 'p1', section: 'lead', drawer: { kind: 'slice', specPath: '.relay/milestones/v1/03-grid.md', tab: 'overview' } },
      'full',
      { kind: 'project', projectId: 'p1', section: 'chat', sessionId: 's1' },
    ]);
    assert.equal(commandsOf({ entries: [], chats: [], go: noop, full: noop, narrow: true }).at(-1)?.label, 'Open full view');
    // Standalone app omits VS Code full-view / collapse command
    assert.equal(commandsOf({ entries: [], chats: [], go: noop, full: noop, narrow: true, inApp: true }).some((command) => /full view|Collapse/i.test(command.label)), false);
  });
});

suite('Actions that answer at once', () => {
  test('Build shows the slice starting at once, on Home and the Roadmap alike, and nothing else changes', () => {
    const before = plan();
    const after = withSlice(before, '.relay/milestones/v1/04-prompts.md', (one) => starting(one, NOW));
    const shownNow = entriesOf(after).find((candidate) => candidate.n === '04') as SliceEntry;
    assert.equal(shownNow.phase, 'build');
    assert.equal(standingOf(shownNow).word, standingOf(entry('07')).word, 'the same word as a slice being built');
    assert.equal(after.milestones[0].slices[0], before.milestones[0].slices[0], 'the other slices are the same objects');
    assert.equal(before.milestones[0].slices[3].record, undefined, 'the plan itself is not changed');
  });
});

suite('A project\'s Home, Home across projects, and the switcher (the owner, 2026-11-27)', () => {
  test('where the milestone under way stands, in one line, from the same entries as the Board', () => {
    // (what the owner has to do in it is a question or a failure: there is no plan to agree and nothing to review)
    assert.deepEqual(countOf(entries), { total: 8, done: 1, working: 2, question: 0, failed: 1 });
    const line = projectLine([milestone()], entries);
    assert.equal(line.milestone?.id, 'v1');
    assert.equal(line.text, 'is under way: 1 of 8 slices in, 2 being built and 1 failed.');
    assert.equal(milestoneLine(milestone(), entries, NOW), '1 of 8 in · 2 being built · 1 failed');
    // Every slice in: said so, with how many; no milestone under way
    const done = milestone({ slices: [slices[0]] });
    assert.equal(milestoneNow([done]), undefined);
    assert.equal(projectLine([done], entriesOf(plan(done))).text, 'Every planned slice is in: 1 of 1 across 1 milestone. Nothing is being built.');
    assert.equal(milestoneLine(done, entriesOf(plan(done)), NOW), 'Done · 2h ago');
    // A milestone with no slices yet, or being planned
    assert.equal(milestoneLine(milestone({ slices: [], canPlan: true }), [], NOW), 'Not planned yet');
    assert.equal(milestoneLine(milestone({ slices: [], planning: 'chat-9' }), [], NOW), 'Lead is planning it');
    assert.equal(projectLine([milestone({ slices: [], canPlan: true })], []).text, 'is next, and not planned yet.');
    assert.equal(projectLine([], []).text, 'No roadmap yet.');
    // While Relay moves the project to its new core, the line says so (the one sentence, `movingSaid`), in place of "nothing is being built"
    const moving = 'Relay is moving this project to its new core: checking it can be built: running its tests, 1 min so far';
    assert.equal(projectLine([done], entriesOf(plan(done)), { needs: 0, chats: 0, moving }).text, `Every planned slice is in: 1 of 1 across 1 milestone. ${moving}.`);
    assert.equal(projectLine([milestone()], entries, { needs: 0, chats: 0, moving }).text, `is under way: 1 of 8 slices in, 2 being built and 1 failed. ${moving}.`);
    // On Home, with nothing needing the owner and nothing at work, the line says so once (Home then shows no empty parts)
    assert.equal(projectLine([done], entriesOf(plan(done)), { needs: 0, chats: 0 }).text, 'Every planned slice is in: 1 of 1 across 1 milestone. Nothing needs you, and nothing is being built.');
    assert.equal(projectLine([done], entriesOf(plan(done)), { needs: 1, chats: 0 }).text, 'Every planned slice is in: 1 of 1 across 1 milestone. Nothing is being built.');
  });

  test('a milestone\'s bar has a square per slice, in the colour of where it stands; what was done counts for a week', () => {
    assert.deepEqual(entries.map(cellOf), ['done', 'work', 'failed', 'quiet', 'quiet', 'quiet', 'work', 'quiet']);
    assert.deepEqual(doneThisWeek(entries, NOW).map((one) => one.n), ['01']);
    assert.deepEqual(doneThisWeek(entries, NOW + 8 * 24 * 60 * MIN), [], 'older than a week: not on the Project page');
  });

  /** The Project page as the shell draws it, with a stand-in for the conversation (the chat itself is tested with the chats). */
  const page = (more: Partial<Parameters<typeof ProjectPage>[0]> = {}) => (
    <ProjectPage
      project={{ id: 'abc', name: 'wan-editor', root: '/Users/someone/Development/wan-editor' }}
      milestones={[milestone()]}
      entries={entries}
      actions={homeActions(entries, [], { retry: noop, open: noop })}
      chats={[]}
      product={{ state: 'running', url: 'http://127.0.0.1:8765/' }}
      lead="Lead"
      conversation={<div className="rl-chat">the chat</div>}
      now={NOW}
      onEarlier={noop}
      onSlice={noop}
      onChat={noop}
      onMilestone={noop}
      onRoadmap={noop}
      onBoard={noop}
      onRun={noop}
      {...more}
    />
  );

  test('the Project page (Approach B): centered conversation with Lead beside a slim context strip showing Needs you, Building now, and Open more…', () => {
    const html = renderToStaticMarkup(page());
    // No legacy header banner on Lead: top command bar is in the shell
    assert.doesNotMatch(html, /k-proj-head|~\/Development\/wan-editor|Product/);
    // Left: the conversation, headed by who it is with and "Earlier chats"; right: the slim context strip
    assert.match(html, /^<div class="k-proj"><div class="k-proj-body"><section class="k-conv" aria-label="The conversation with Lead"><div class="k-conv-head"><span class="k-av" aria-hidden="true">L<\/span><b>Lead<\/b><span class="k-conv-sub">· the project’s one conversation<\/span><span class="k-grow"><\/span><button type="button" class="k-btn k-btn-quiet k-btn-sm">Earlier chats<\/button><\/div><div class="rl-chat">the chat<\/div><\/section><aside class="k-side" aria-label="Where the project is">/);
    // While Relay moves the project to its new core, the status banner appears quietly in the conversation column
    const moving = renderToStaticMarkup(page({ core: { on: false, switching: true, main: null, baseline: { state: 'none', running: true, doing: { step: 'test', since: NOW - 70_000 }, recipe: null, at: null, tookMs: null, commit: null, tail: null, missing: [], hooks: [] }, need: null, outside: [] } }));
    assert.match(moving, /<div class="k-conv-note" role="status">.*Relay is moving this project to its new core: checking it can be built: running its tests, 1 min so far\.<\/div>/);
    // Right strip: ONLY Needs you and Building now (one line each, 2px progress line under active builds) plus Open more…
    assert.deepEqual([...html.matchAll(/<section class="k-st-sec" aria-label="([^"]+)">/g)].map((match) => match[1]), ['Needs you', 'Building now']);
    assert.match(html, /<h2 class="k-st-head">Needs you<span class="k-st-n k-st-needs">1<\/span><\/h2>/);
    assert.match(html, /<h2 class="k-st-head">Building now<span class="k-st-n">2<\/span><button type="button" class="k-st-link">Board →<\/button><\/h2>/);
    assert.match(html, /<span class="k-st-t"><b>v1 · 02<\/b>Job queue<\/span>.*<span class="k-st-pl" aria-hidden="true"><i style="width:/);
    assert.match(html, /<button type="button" class="k-disc" aria-expanded="false">.*<span>Open more…<\/span><\/button>/);
    // Secondary sections stay behind Open more… by default
    assert.doesNotMatch(html, /Done this week|Milestones|Up next|New chat|Merged as/);
  });

  test('whether the product runs is said in a word on the Project page’s top line; the whole of it is on Run', () => {
    assert.deepEqual(runSaid({ state: 'running', url: 'http://localhost:3000/' }), { tone: 'done', word: 'Running', url: 'localhost:3000' });
    assert.deepEqual([runSaid({ state: 'starting', url: null }), runSaid({ state: 'stopping', url: null }), runSaid({ state: 'failed', url: null })], [{ tone: 'work', word: 'Starting' }, { tone: 'work', word: 'Stopping' }, { tone: 'bad', word: 'Could not start' }]);
    assert.deepEqual([runSaid({ state: 'stopped', url: null }), runSaid(undefined)], [{ tone: 'quiet', word: 'Not running' }, { tone: 'quiet', word: 'Not running' }]);
  });

  test('Done in the last 7 days constant stays at five and narrow mobile Lead shows the 40px status bar trigger', () => {
    assert.equal(DONE_SHOWN, 5);
    const mobile = renderToStaticMarkup(page({ narrow: true }));
    assert.match(mobile, /^<div class="k-proj k-proj-narrow">/);
    assert.match(mobile, /<button type="button" class="k-ctx-line" aria-haspopup="dialog" aria-expanded="false"><b>1 need you<\/b><span class="k-ctx-sep" aria-hidden="true">·<\/span><span class="k-spin" aria-hidden="true"><\/span><span>2 being built<\/span>/);
  });

  test('a quiet Project page shows only the quiet message plus Open more…; withCode formats backticks; empty roadmap stays in the strip', () => {
    const done = milestone({ slices: [slices[0], slice('09-revert.md', 'Revert Core backend', 'Done', { reverts: slices[0].specPath, record: record('done') as never })] });
    const all = entriesOf(plan(done));
    const html = renderToStaticMarkup(page({ milestones: [done], entries: all, actions: [], product: undefined }));
    assert.match(html, /<p class="k-st-quiet">Nothing needs you, and nothing is being built\.<\/p>/);
    assert.deepEqual([...html.matchAll(/<section class="k-st-sec" aria-label="([^"]+)">/g)].map((match) => match[1]), [], 'no empty active/needs sections');
    // (what is in backticks in a sentence is shown as code)
    assert.match(renderToStaticMarkup(<>{withCode('Adds the `Ans` key and `Copy`.')}</>), /^Adds the <code class="k-code">Ans<\/code> key and <code class="k-code">Copy<\/code>\.$/);
    // With no roadmap, the empty roadmap message renders cleanly inside the strip alongside Open more…
    const none = renderToStaticMarkup(page({ milestones: [], entries: [], actions: [], empty: <div className="k-box">This project has no roadmap yet.</div> }));
    assert.match(none, /<aside class="k-side" aria-label="Where the project is"><div class="k-box">This project has no roadmap yet\.<\/div>/);
    assert.match(none, /Open more…/);
  });

  test('a project\'s square has two letters that tell projects apart; ⌘ and a digit picks a project', () => {
    assert.deepEqual(['relay-sandbox', 'relay-sandbox-notes', 'relay-sandbox-habits', 'argus', 'wan editor'].map(initialsOf), ['RS', 'RN', 'RH', 'AR', 'WE']);
    const row = (id: string) => ({ id, name: id, root: `/p/${id}`, up: true, needs: 0, working: 0, problem: null });
    const now = { shown: 'a', project: 'a', projects: [row('a'), row('b'), row('c')] };
    assert.deepEqual(['0', '1', '3', '4', 'k'].map((key) => switchKey(key, now)), ['all', 'a', 'c', undefined, undefined]);
    assert.equal(switchKey('0', { ...now, projects: [row('a')] }), undefined, 'one project: no All projects');
  });
});

suite("Relay's window draws only what changed (docs/plans/performance.md, item 11)", () => {
  test('the time is read by the pages that print it, from one clock: the window itself holds none, and a page given a time uses that one', () => {
    // (the window is not drawn again every 20 seconds: it reads no clock of its own)
    const shell = fs.readFileSync(path.resolve(__dirname, '../../../../../webview/app/shell/Shell.tsx'), 'utf8');
    assert.doesNotMatch(shell, /useNow\(/);
    assert.match(shell, /<ClockProvider>/);
    const old = new Date(2026, 9, 3, 12, 0).getTime();
    const list = (at: number, now?: number) => <EarlierChats rows={[{ id: 'a', title: 'Dashboard', agent: 'Lead', at, slice: undefined, state: 'open' as const }]} onPick={noop} now={now} old={0} onDeleteOld={noop} />;
    // Given a time, that one
    assert.match(renderToStaticMarkup(list(old, new Date(2026, 10, 27, 15, 0).getTime())), /<span class="k-ci-at">3 Oct<\/span>/);
    // Given none: the shared clock's, and outside Relay's window the time it is (a day 40 days back reads the same either way)
    const before = Date.now() - 40 * 24 * 60 * MIN;
    const said = renderToStaticMarkup(list(before, Date.now()));
    assert.equal(renderToStaticMarkup(<ClockProvider>{list(before)}</ClockProvider>), said);
    assert.equal(renderToStaticMarkup(list(before)), said);
  });

  test('what the window reads from the plan is read once: the feed made from slices and needs already read is the same feed', () => {
    const acts = { openChat: noop, answer: noop, decide: noop, carryOn: noop };
    const more = { retry: noop, retryMilestone: noop, commitFirst: noop };
    const without = { ...plan(), check: null, offerTests: true };
    const afresh = feedOf(without, undefined, acts, more);
    const known = feedOf(without, undefined, acts, more, undefined, { entries: entriesOf(without), needs: needsOf(without, undefined) });
    assert.deepEqual(known.entries, afresh.entries);
    assert.deepEqual(known.others.map((row) => [row.key, row.title, row.actions.map((action) => action.label)]), afresh.others.map((row) => [row.key, row.title, row.actions.map((action) => action.label)]));
  });

  test('a chat is drawn again only for what is its own, not each time the window around it is', () => {
    assert.equal((ChatView as unknown as { $$typeof: symbol }).$$typeof, Symbol.for('react.memo'));
  });
});

suite('Removing a project from Relay (question-cards.html, B)', () => {
  const view = {
    name: 'tiktok',
    folder: '/Users/someone/Development/tiktok',
    branch: 'main',
    kept: '~/.relay/projects/d494e1f757c4',
    milestones: 14,
    slices: 72,
    merged: 19,
    chats: 72,
    knowledge: 55,
    backups: 10,
    unfinished: [
      { specPath: '.relay/milestones/M1/19-presence.md', where: 'M1 · 19', title: 'Show recorded presence bursts and live packets separately on the Instagram account card', kind: 'building' as const },
      { specPath: '.relay/milestones/M2/01-worker.md', where: 'M2 · 01', title: 'Worker tables, credential vault split schema, and database roles', kind: 'built' as const },
    ],
    sizes: { store: 69 * 1024 ** 2, records: 6.8 * 1024 ** 2, backups: 157 * 1024 ** 2, logs: 8.1 * 1024 ** 2, copies: 257 * 1024 ** 2, data: 241 * 1024 ** 2, total: 498 * 1024 ** 2 },
  };

  test('each project in the project menu has its own "…" with "Remove from Relay…", where its shortcut is; removed projects with their data kept are listed last, each with "Add it again"', () => {
    const now = { shown: 'p1', project: 'p1', projects: [{ id: 'p1', name: 'tiktok', root: '/w/tiktok', up: true, needs: 0, working: 0, problem: null }, { id: 'p2', name: 'wan-editor', root: '/w/wan-editor', up: true, needs: 0, working: 1, problem: null }], removed: [{ id: 'p3', name: 'calculator', root: '/w/calculator' }] };
    const html = renderToStaticMarkup(<ProjectSwitch now={now} onSwitch={noop} onAdd={noop} onRemove={noop} onAddAgain={noop} opened />);
    assert.match(html, /<div class="rm-row"><button type="button" role="menuitemradio" aria-checked="true" class="k-pswitch-item">.*?tiktok.*?<kbd>⌘1<\/kbd><\/button><span class="k-menu"><button type="button" class="k-btn k-btn-quiet k-btn-icon" aria-label="More for tiktok" title="More for tiktok" aria-haspopup="menu" aria-expanded="false"><span class="codicon codicon-ellipsis" aria-hidden="true"><\/span><\/button><span class="k-menu-list" role="menu" hidden=""><button type="button" role="menuitem" class="k-menu-item">Remove from Relay…<\/button><\/span><\/span><\/div>/);
    assert.match(html, /aria-label="More for wan-editor"/);
    // (no "Remove from Relay…" at the foot of the menu: the owner turned that down)
    assert.equal((html.match(/Remove from Relay…/g) ?? []).length, 2);
    assert.match(html, /Add a project…<\/span><\/button><hr\/><div class="rm-menu-sep">Removed · data kept<\/div><div class="k-pswitch-item rm-gone" title="\/w\/calculator"><span class="k-pmark k-pmark-\d k-pmark-sm" aria-hidden="true">CA<\/span><span class="k-pswitch-name">calculator<\/span><button type="button" class="k-btn k-btn-sm">Add it again<\/button><\/div>/);
  });

  test('the drawer says before anything happens what will: never touched, stopped first with the three choices, removed either way, and Relay’s data kept unless the name is typed (B2)', () => {
    const html = renderToStaticMarkup(<RemoveChoices view={view} onClose={noop} onGo={noop} />);
    assert.match(html, /<div class="rm-part"><div class="k-label"><span>Never touched<\/span><\/div><div class="rm-safe"><svg[^>]*>.*?<\/svg><b class="rm-path">\/Users\/someone\/Development\/tiktok<\/b><span>Nothing in the folder’s files changes\. Everything already merged stays: 19 slices, on main\. Relay removes its own build branches from the project’s git\.<\/span><\/div><\/div>/);
    assert.match(html, /<div class="rm-li"><span><span class="rm-n">M1 · 19<\/span>Show recorded presence bursts.*?<\/span><small>Being built\. It stops where it is\. It is not finished, so there is nothing of it to merge\.<\/small><\/div><div class="rm-li"><span><span class="rm-n">M2 · 01<\/span>Worker tables.*?<\/span><small>Built and tested, not merged yet\.<\/small><\/div>/);
    assert.match(html, /<button type="button" role="radio" class="k-choice" aria-checked="true"><span class="k-choice-dot" aria-hidden="true"><\/span><b>Keep it for later<\/b><span>Relay saves the work of both slices with its data\. Add tiktok again and they carry on from where they stopped\.<\/span><\/button>/);
    assert.match(html, /<b>Merge what is finished first<\/b><span>M2 · 01 is merged into the folder, then tiktok is removed\. M1 · 19 goes back to Planned\. If the merge fails, nothing is removed and Relay says why\.<\/span>/);
    assert.match(html, /<b>Discard it<\/b>/);
    assert.match(html, /<div class="rm-li"><span>Build copies<\/span><span class="rm-size">257 MB<\/span><small>The copies of the project that slices are built and merged in\. Relay makes them again when it needs them\.<\/small><\/div>/);
    assert.match(html, /<div class="k-label"><span>Relay’s own data for tiktok<\/span><span><b>241 MB<\/b><\/span><\/div>/);
    assert.match(html, /<small>14 milestones, 72 slices \(19 merged\), 72 chats<\/small>/);
    assert.match(html, /<footer class="k-slide-foot"><span class="k-slide-foot-says">Kept in ~\/\.relay\/projects\/d494e1f757c4\. Nothing in the folder’s files changes\.<\/span><span class="k-grow"><\/span><button type="button" class="k-btn">Cancel<\/button><button type="button" class="k-btn k-btn-primary">Remove from Relay<\/button><\/footer>/);
    assert.doesNotMatch(html, /rm-type/);
    // Deleting: Keep for later goes (merge is what is chosen), the name must be typed, the button is the red outline one
    const deleting = renderToStaticMarkup(<RemoveChoices view={view} onClose={noop} onGo={noop} initial={{ data: 'delete', work: 'merge' }} />);
    assert.doesNotMatch(deleting, /Keep it for later/);
    assert.match(deleting, /aria-checked="true"><span class="k-choice-dot" aria-hidden="true"><\/span><b>Merge what is finished first<\/b>/);
    assert.match(deleting, /<div class="rm-type"><label for="rm-type">Type <b>tiktok<\/b> to delete Relay’s data for it<\/label><input class="k-input" id="rm-type" type="text" autoComplete="off" spellCheck="false" placeholder="tiktok" value=""\/><\/div>/);
    assert.match(deleting, /Deletes 498 MB\. Nothing in the folder’s files changes\..*<button type="button" class="k-btn k-btn-danger" disabled="">Remove and delete Relay’s data<\/button>/);
    assert.match(renderToStaticMarkup(<RemoveChoices view={view} onClose={noop} onGo={noop} initial={{ data: 'delete', work: 'merge', typed: 'tiktok' }} />), /<button type="button" class="k-btn k-btn-danger">Remove and delete Relay’s data<\/button>/);
    // Nothing unfinished: said in a line, and no choices
    assert.match(renderToStaticMarkup(<RemoveChoices view={{ ...view, unfinished: [] }} onClose={noop} onGo={noop} />), /<p class="rm-none">Nothing is being built, and no finished work is waiting to be merged\.<\/p>/);
  });

  test('a link under a reply reads now, from the one rule of each thing: a slice by its tag and number with its word; a milestone with how far it is; gone, none', () => {
    const milestones = [milestone({ tag: 'M1' } as never)];
    const all = entriesOf(plan(milestones[0]));
    assert.deepEqual(replyLinkSaid({ to: 'slice', specPath: '.relay/milestones/v1/07-timeline.md' }, milestones, all), { label: 'M1 · 07', word: 'Building', tone: 'work' });
    assert.deepEqual(replyLinkSaid({ to: 'slice', specPath: '07-timeline.md' }, milestones, all)?.label, 'M1 · 07');
    assert.deepEqual(replyLinkSaid({ to: 'slice', specPath: '.relay/milestones/v1/99-gone.md' }, milestones, all), undefined);
    assert.deepEqual(replyLinkSaid({ to: 'milestone', id: 'M1' }, milestones, all), { label: 'M1 Foundation', word: '1 of 8 in', tone: 'work' });
    assert.deepEqual(replyLinkSaid({ to: 'milestone', id: 'nope' }, milestones, all), undefined);
    assert.deepEqual(replyLinkSaid({ to: 'board' }, milestones, all), { label: 'Board' });
  });

  test('a milestone link says "Done" only by `milestoneStanding`: every slice in but its merge failed reads "Not merged"; merged reads "Merged"', () => {
    const allIn = slices.map((one) => ({ ...one, record: null, checked: true }));
    const failed = milestone({ tag: 'M1', slices: allIn, record: { branch: 'milestone/v1', baseBranch: 'main', state: 'failed', reason: 'conflict', mergeCommit: null, mergedAt: null } } as never);
    assert.deepEqual(replyLinkSaid({ to: 'milestone', id: 'M1' }, [failed], entriesOf(plan(failed))), { label: 'M1 Foundation', word: 'Not merged', tone: 'bad' });
    const merged = milestone({ tag: 'M1', slices: allIn, record: { branch: 'milestone/v1', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc', mergedAt: 1 } } as never);
    assert.deepEqual(replyLinkSaid({ to: 'milestone', id: 'M1' }, [merged], entriesOf(plan(merged))), { label: 'M1 Foundation', word: 'Merged', tone: 'done' });
  });
});
