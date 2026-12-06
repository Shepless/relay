import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { Composer } from './Composer';
import { ProjectPage } from '../shell/Project';
import { homeActions, type HomeAction } from '../shell/Home';
import { entriesOf } from '../shell/model';
import { ChatCard, SlideOver } from '../kit';
import { hasOverlay } from './Deck';
import { createInteractiveDom } from './chatDomTestKit';

suite('Approach B Spatial Focus: Lead page, context strip, 390px Composer, and chat parity', () => {
  const root = path.resolve(__dirname, '..', '..', '..', '..', '..');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const kitCss = (require(path.join(root, 'scripts', 'app-styles.cjs')) as { styleFiles(root: string): { kit: string[] } }).styleFiles(root).kit.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const appCss = (require(path.join(root, 'scripts', 'app-styles.cjs')) as { styleFiles(root: string): { screens: string[] } }).styleFiles(root).screens.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  const noop = () => undefined;

  const rec = (state: 'building' | 'done' | 'failed', extra: Record<string, unknown> = {}) => ({
    id: `rec-${state}`,
    project: '/tmp/relay',
    specPath: 'x',
    state,
    reason: state === 'failed' ? 'timed out' : null,
    runId: `run-${state}`,
    mergeCommit: null,
    mergedInto: null,
    mergedAt: state === 'done' ? 1000 : null,
    createdAt: 1000,
    updatedAt: 2000,
    detail: '',
    tries: null,
    retry: null,
    ...extra,
  });
  const mkSlice = (specFile: string, title: string, line: string, record: unknown = null) => ({
    specPath: `.relay/milestones/M7/${specFile}`,
    specFile,
    title,
    hasSpec: true,
    status: 'agreed' as const,
    checked: false,
    step: 1,
    needs: [],
    unlocks: [],
    blockedOn: [],
    acceptance: { total: 2 },
    report: null,
    noTests: false,
    runId: null,
    queued: false,
    sessionId: null,
    line,
    record,
    checkSize: 'small' as const,
    follows: null,
    reverts: null,
  });
  const m7Slices = [
    mkSlice('01-shell.md', 'App shell', 'Merged', rec('done', { delivered: { doesNow: 'Slim rail and header', seen: true } })),
    mkSlice('02-lead.md', 'Lead context strip', 'Building · try 1', rec('building')),
    mkSlice('03-board.md', 'Backup schedule', 'Failed · timed out', rec('failed')),
  ];
  const samplePlan = {
    title: 'Roadmap',
    hasRoadmap: true,
    hasProject: true,
    planning: null,
    total: 3,
    done: 1,
    parallel: true,
    limit: 3,
    check: 'npm test',
    problems: [],
    milestones: [
      {
        id: 'M7',
        title: 'Spatial Focus',
        status: 'In progress',
        tone: 'working' as const,
        hint: '',
        summary: [],
        roadmapPath: 'M7.md',
        total: 3,
        done: 1,
        canPlan: false,
        serial: false,
        next: null,
        planning: null,
        ready: ['.relay/milestones/M7/03-board.md'],
        slices: m7Slices,
      },
    ],
  } as unknown as NonNullable<Parameters<typeof entriesOf>[0]>;

  test('desktop Lead page centers a 720px chat column beside a toggleable 296px right context strip with Needs you, Building now, and Open more…', () => {
    const entries = entriesOf(samplePlan);
    const acts = homeActions(entries, [], { retry: noop, open: noop });
    const html = renderToStaticMarkup(
      <ProjectPage
        project={{ id: 'p1', name: 'relay', root: '/tmp/relay' }}
        milestones={samplePlan.milestones}
        entries={entries}
        actions={acts}
        chats={[]}
        lead="Lead"
        conversation={<div className="rl-chat">chat</div>}
        now={3000}
        onEarlier={noop}
        onSlice={noop}
        onChat={noop}
        onMilestone={noop}
        onRoadmap={noop}
        onBoard={noop}
        onRun={noop}
      />,
    );
    assert.match(html, /class="k-side" aria-label="Where the project is"/);
    assert.match(html, /Needs you<span class="k-st-n k-st-needs">1<\/span>/);
    assert.match(html, /Building now<span class="k-st-n">1<\/span>/);
    assert.match(html, /<span class="k-st-pl" aria-hidden="true"><i style="width:50%"><\/i><\/span>/);
    assert.match(html, /<button type="button" class="k-disc" aria-expanded="false">.*<span>Open more…<\/span><\/button>/);
    assert.doesNotMatch(html, /Done this week|Open earlier chats/);
    assert.match(kitCss, /\.k-chat-col\s*\{[\s\S]*?max-width:\s*720px;/);
    assert.match(kitCss, /\.k-cbox\s*\{[\s\S]*?max-width:\s*720px;/);
    assert.match(kitCss, /\.k-side\s*\{[\s\S]*?width:\s*296px;/);
    assert.match(appCss, /\.sf-strip-hidden \.k-side\s*\{\s*display:\s*none;\s*\}/);
  });

  test('mobile Lead page uses a single vertical scroller with 40px status bar trigger and keeps the strip hidden', () => {
    const entries = entriesOf(samplePlan);
    const acts = homeActions(entries, [], { retry: noop, open: noop });
    const html = renderToStaticMarkup(
      <ProjectPage
        project={{ id: 'p1', name: 'relay', root: '/tmp/relay' }}
        milestones={samplePlan.milestones}
        entries={entries}
        actions={acts}
        chats={[]}
        lead="Lead"
        conversation={<div className="rl-chat">chat</div>}
        now={3000}
        narrow
        onEarlier={noop}
        onSlice={noop}
        onChat={noop}
        onMilestone={noop}
        onRoadmap={noop}
        onBoard={noop}
        onRun={noop}
      />,
    );
    assert.match(html, /^<div class="k-proj k-proj-narrow">/);
    assert.match(html, /<button type="button" class="k-ctx-line"[^>]*><b>1 need you<\/b><span class="k-ctx-sep" aria-hidden="true">·<\/span><span class="k-spin" aria-hidden="true"><\/span><span>1 being built<\/span>/);
    assert.match(kitCss, /\.k-ctx-line\s*\{[\s\S]*?height:\s*40px;/);
    assert.match(kitCss, /\.k-proj-narrow\s*\{\s*overflow:\s*hidden;\s*\}/);
    assert.match(kitCss, /\.k-proj-narrow \.k-side\s*\{\s*display:\s*none;\s*\}/);
    assert.match(appCss, /\.sf-mobile \.k-proj-narrow \.k-conv\s*\{[\s\S]*?flex:\s*1;[\s\S]*?min-height:\s*0;/);
  });

  test('Composer mobile styles prevent 390px overflow and hide desktop-only memory percentages, while chat slice cards and question rows match Approach B', () => {
    assert.match(kitCss, /\.k-cp-ic\s*\{[\s\S]*?width:\s*30px;[\s\S]*?height:\s*30px;/);
    assert.match(kitCss, /\.k-ghost\.k-cp-ic\s*\{[\s\S]*?height:\s*30px;[\s\S]*?padding:\s*0;/);
    assert.ok(kitCss.indexOf('.k-ghost {') < kitCss.indexOf('.k-cp-ic {'), '.k-cp-ic appears after .k-ghost');
    assert.match(kitCss, /\.k-cp-model\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?flex:\s*0 1 auto;[\s\S]*?overflow:\s*hidden;/);
    assert.match(kitCss, /\.k-cpm-n\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?overflow:\s*hidden;[\s\S]*?text-overflow:\s*ellipsis;/);
    assert.match(kitCss, /\.k-cpm-e\s*\{[\s\S]*?flex:\s*none;/);
    assert.match(kitCss, /\.k-cp-send\s*\{[\s\S]*?width:\s*32px;[\s\S]*?height:\s*32px;/);
    assert.match(kitCss, /\.k-stop\s*\{[\s\S]*?flex:\s*none;/);
    assert.match(kitCss, /\.k-cbox-row > \.k-split[\s\S]*?flex:\s*none;/);
    assert.match(kitCss, /\.k-cbox \.composer-images\s*\{[\s\S]*?flex-wrap:\s*wrap;[\s\S]*?min-width:\s*0;/);
    assert.match(kitCss, /\.k-cbox-held\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
    assert.match(kitCss, /\.k-bar-work > i\s*\{\s*background:\s*var\(--k-work\);\s*\}/);
    assert.match(kitCss, /\.k-bar-quiet > i\s*\{\s*background:\s*var\(--k-faint\);\s*\}/);
    assert.match(kitCss, /\.k-mp-mem \.k-bar:not\(\.k-bar-needs\):not\(\.k-bar-bad\) > i\s*\{\s*background:\s*var\(--accent\);\s*\}/);
    assert.match(kitCss, /\.sf-mobile \.k-cp-mem-l\s*\{\s*display:\s*none;\s*\}/);
    assert.match(kitCss, /\.sf-mobile \.k-ccard-strip\s*\{\s*display:\s*none;\s*\}/);
    assert.match(kitCss, /\.k-conv-head\s*\{[\s\S]*?position:\s*relative;/);
    assert.match(kitCss, /\.sf-mobile \.k-conv-head \.k-hpill-wrap\s*\{\s*position:\s*static;\s*\}/);
    assert.match(kitCss, /\.sf-mobile \.k-conv-head \.k-hpill-list\s*\{[\s\S]*?left:\s*var\(--k-s-3\);[\s\S]*?right:\s*var\(--k-s-3\);[\s\S]*?width:\s*auto;/);
    assert.match(kitCss, /\.sf-mobile \.k-mp \.k-mrow\s*\{\s*min-height:\s*44px;\s*\}/);
    assert.match(kitCss, /\.rl \.chat:has\(>\s*\.k-chat\),\s*\.k-conv \.chat\s*\{\s*max-width:\s*none;\s*\}/);
    assert.match(kitCss, /\.k-ask-opt\s*\{[\s\S]*?width:\s*100%;[\s\S]*?min-height:\s*44px;/);
    const strippedKitCss = kitCss.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(strippedKitCss, /(^|[,}\s])\.k-steps\s*\{/m, 'chat ol.k-steps and timeline div.k-steps stay separate');
    assert.match(strippedKitCss, /ol\.k-steps\s*\{[\s\S]*?border:\s*0;[\s\S]*?border-left:\s*1px solid var\(--k-line\);[\s\S]*?background:\s*none;/);
    assert.match(strippedKitCss, /div\.k-steps\s*\{[\s\S]*?border:\s*1px solid var\(--k-line\);[\s\S]*?background:\s*var\(--k-raised\);/);
    const cardHtml = renderToStaticMarkup(
      <ChatCard label="Lead context strip" chip={<span className="k-chip k-chip-work">Build</span>} where="M7 · 02" title="Lead context strip" strip={<span>pips</span>} onOpen={noop} />,
    );
    assert.match(cardHtml, /^<section class="k-ccard" aria-label="Lead context strip">.*<div class="k-ccard-strip"><span>pips<\/span><\/div>/);
  });



  test('interactive Lead strip opens milestone failure drawers cleanly, expands Open more… to unfinished milestones only, and drives the mobile bottom sheet', async () => {
    const dom = createInteractiveDom();
    const { createRoot } = (await import('react-dom/client')) as { createRoot: typeof CreateRootFn };
    const container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    const root: Root = createRoot(container as unknown as HTMLElement);
    try {
      const doneMs = {
        ...samplePlan.milestones[0],
        id: 'M6',
        title: 'Foundation',
        status: 'Merged',
        tone: 'done' as const,
        total: 1,
        done: 1,
        ready: [],
        slices: [{ ...m7Slices[0], specPath: '.relay/milestones/M6/01-init.md', specFile: '01-init.md', title: 'Init' }],
      };
      const plannedMs = {
        ...samplePlan.milestones[0],
        id: 'M8',
        title: 'Later polish',
        status: 'Planned',
        tone: 'quiet' as const,
        total: 2,
        done: 0,
        ready: [],
        slices: [
          { ...m7Slices[1], specPath: '.relay/milestones/M8/01-p.md', specFile: '01-p.md', title: 'Polish A', line: 'Planned', record: null },
          { ...m7Slices[1], specPath: '.relay/milestones/M8/02-p.md', specFile: '02-p.md', title: 'Polish B', line: 'Planned', record: null },
        ],
      };
      const fullPlan = { ...samplePlan, milestones: [doneMs, samplePlan.milestones[0], plannedMs] } as unknown as NonNullable<Parameters<typeof entriesOf>[0]>;
      const entries = entriesOf(fullPlan);
      let mutatingCalls = 0;
      const openedNeeds: string[] = [];
      let earlierCalls = 0;
      const pickedMilestones: string[] = [];
      const failNeed: HomeAction = {
        key: 'milestone:M7',
        kind: 'failed',
        where: 'M7',
        title: 'Tests failed on M7',
        why: 'M7 failed',
        buttons: [{ label: 'Fix M7', run: () => { mutatingCalls += 1; } }],
      };

      await act(async () => {
        root.render(
          <ProjectPage
            project={{ id: 'p1', name: 'relay', root: '/tmp/relay' }}
            milestones={fullPlan.milestones}
            entries={entries}
            actions={[failNeed]}
            chats={[]}
            lead="Lead"
            conversation={<div className="rl-chat">chat</div>}
            now={3000}
            onOpenNeed={(key) => {
              if (key) {
                openedNeeds.push(key);
              }
            }}
            onEarlier={() => { earlierCalls += 1; }}
            onSlice={noop}
            onChat={noop}
            onMilestone={(id) => pickedMilestones.push(id)}
            onRoadmap={noop}
            onBoard={noop}
            onRun={noop}
          />,
        );
      });

      // Clicking a non-question milestone failure row opens its Need drawer without running mutating actions
      const needBtn = container.querySelectorAll('button').find((n) => n.className.includes('k-st-row') && n.textContent.includes('Tests failed on M7'));
      assert.ok(needBtn, 'milestone failure row rendered');
      await act(async () => {
        needBtn.dispatchEvent({ type: 'click', bubbles: true });
      });
      assert.deepEqual(openedNeeds, ['milestone:M7']);
      assert.equal(mutatingCalls, 0);

      // Expanding Open more… reveals Done this week, ONLY unfinished Milestones with status-toned bars, and Earlier chats
      const disc = container.querySelector('.k-disc')!;
      assert.equal(disc.getAttribute('aria-expanded'), 'false');
      await act(async () => {
        disc.dispatchEvent({ type: 'click', bubbles: true });
      });
      assert.equal(disc.getAttribute('aria-expanded'), 'true');
      assert.ok(container.textContent.includes('Done this week'));
      assert.ok(container.textContent.includes('Spatial Focus'));
      assert.ok(container.textContent.includes('Later polish'));
      assert.ok(!container.textContent.includes('Foundation'), 'finished milestone filtered out of strip');
      assert.ok(container.querySelector('.k-bar-work'), 'active milestone bar has k-bar-work');
      assert.ok(container.querySelector('.k-bar-quiet'), 'planned milestone bar has k-bar-quiet');
      const m7Btn = container.querySelectorAll('.k-st-ms').find((n) => n.textContent.includes('Spatial Focus'))!;
      await act(async () => { m7Btn.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.deepEqual(pickedMilestones, ['M7']);
      const earlierBtn = container.querySelectorAll('button').find((n) => n.textContent.includes('Open earlier chats'))!;
      await act(async () => { earlierBtn.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.equal(earlierCalls, 1);

      // Mobile narrow=true: clicking .k-ctx-line opens bottom sheet and picking an item closes it
      await act(async () => {
        root.render(
          <ProjectPage
            key="mobile"
            project={{ id: 'p1', name: 'relay', root: '/tmp/relay' }}
            milestones={[]}
            entries={[]}
            actions={[failNeed]}
            chats={[]}
            lead="Lead"
            conversation={<div className="rl-chat">chat</div>}
            now={3000}
            narrow
            onOpenNeed={(key) => {
              if (key) {
                openedNeeds.push(key);
              }
            }}
            onEarlier={() => { earlierCalls += 1; }}
            onSlice={noop}
            onChat={noop}
            onMilestone={noop}
            onRoadmap={noop}
            onBoard={noop}
            onRun={noop}
          />,
        );
      });
      assert.equal(container.querySelector('.k-sheet'), null);
      const ctxBar = container.querySelector('.k-ctx-line')!;
      await act(async () => { ctxBar.dispatchEvent({ type: 'click', bubbles: true }); });
      const sheet = container.querySelector('.k-sheet')!;
      assert.ok(sheet, 'mobile status sheet opened');
      // Even with no milestones, Open more… and Earlier chats are available inside the sheet
      const sheetDisc = sheet.querySelector('.k-disc')!;
      await act(async () => { sheetDisc.dispatchEvent({ type: 'click', bubbles: true }); });
      const sheetEarlier = sheet.querySelectorAll('button').find((n) => n.textContent.includes('Open earlier chats'))!;
      await act(async () => { sheetEarlier.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.equal(earlierCalls, 2);
      assert.equal(container.querySelector('.k-sheet'), null, 'picking an item closes mobile sheet');

      // Widening back to desktop clears sheetOpen so narrowing again does not reopen stale sheet, and switching project.id resets transient state
      const renderMob = (id: string, narrow: boolean) =>
        root.render(
          <ProjectPage
            key="mobile"
            project={{ id, name: id, root: `/tmp/${id}` }}
            milestones={[]}
            entries={[]}
            actions={[failNeed]}
            chats={[]}
            lead="Lead"
            conversation={<div className="rl-chat">chat</div>}
            now={3000}
            narrow={narrow}
            onEarlier={noop}
            onSlice={noop}
            onChat={noop}
            onMilestone={noop}
            onRoadmap={noop}
            onBoard={noop}
            onRun={noop}
          />,
        );
      await act(async () => { renderMob('p1', true); });
      await act(async () => { container.querySelector('.k-ctx-line')!.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.ok(container.querySelector('.k-sheet'), 'mobile sheet opened before resize');
      await act(async () => { renderMob('p1', false); });
      await act(async () => { renderMob('p1', true); });
      assert.equal(container.querySelector('.k-sheet'), null, 'sheet stays closed after desktop transition');

      await act(async () => { container.querySelector('.k-ctx-line')!.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.ok(container.querySelector('.k-sheet'), 'sheet opened on p1');
      assert.equal(container.querySelector('.k-sheet')!.querySelector('.k-disc')!.getAttribute('aria-expanded'), 'true');
      await act(async () => { renderMob('p2', true); });
      assert.equal(container.querySelector('.k-sheet'), null, 'switching project closes sheet');
      await act(async () => { container.querySelector('.k-ctx-line')!.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.equal(container.querySelector('.k-sheet')!.querySelector('.k-disc')!.getAttribute('aria-expanded'), 'false', 'switching project resets Open more…');
    } finally {
      await act(async () => root.unmount());
      dom.restore();
    }
  });

  test('interactive Composer unified options popover & mobile sheet respect Escape layer order, busy stop guard, onOption/onFresh, and draftKey reset', async () => {
    const dom = createInteractiveDom();
    const { createRoot } = (await import('react-dom/client')) as { createRoot: typeof CreateRootFn };
    const container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    const root: Root = createRoot(container as unknown as HTMLElement);
    try {
      const bridge = {
        request: async () => ({ ok: false, error: { code: 'mock', issues: [] } }),
        host: async () => ({ ok: false, error: { code: 'mock', issues: [] } }),
        wantModels: () => undefined,
      } as unknown as Parameters<typeof Composer>[0]['bridge'];
      const options = [
        { id: 'effort', category: 'effort', label: 'Effort', current: 'medium', values: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }] },
        { id: 'thinking', category: 'thought_level', label: 'Thinking', current: 'on', values: [{ id: 'on', label: 'On' }, { id: 'off', label: 'Off' }] },
        { id: 'model', category: 'model', label: 'Model', current: 'fable', values: [{ id: 'fable', label: 'Fable 5.2' }, { id: 'opus', label: 'Opus 5.5' }] },
      ] as Parameters<typeof Composer>[0]['options'];
      const optionCalls: [string, string][] = [];
      let freshCalls = 0;
      let stopCalls = 0;
      let drawerClosed = 0;

      const renderDesk = (extra: Partial<Parameters<typeof Composer>[0]> & { withDrawer?: boolean } = {}) =>
        root.render(
          <div>
            {extra.withDrawer ? (
              <SlideOver label="Slice details" onClose={() => { drawerClosed += 1; }}>
                {() => <div>drawer body</div>}
              </SlideOver>
            ) : null}
            <Composer
              bridge={bridge}
              cwd="/work"
              draftKey={extra.draftKey ?? 's1'}
              agent="Lead"
              tool="Claude Code"
              status={extra.status ?? { busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
              options={extra.options ?? options}
              memory={extra.memory ?? 40}
              narrow={extra.narrow}
              initialDraft=""
              onDraft={noop}
              onSend={noop}
              onInterrupt={extra.onInterrupt}
              onStop={() => { stopCalls += 1; }}
              onContinue={noop}
              onResume={noop}
              onOption={(id, val) => optionCalls.push([id, val])}
              onFresh={() => { freshCalls += 1; }}
            />
          </div>,
        );

      await act(async () => { renderDesk(); });
      assert.equal(container.querySelector('.k-mpop'), null);
      assert.equal(hasOverlay(), false);

      // Click model pill -> opens .k-mpop, sets hasOverlay() true, drives model radio, Effort SegControl, Thinking switch, and onFresh
      await act(async () => { container.querySelector('.k-cp-model')!.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.ok(container.querySelector('.k-mpop'));
      assert.equal(hasOverlay(), true);
      const opusRow = container.querySelectorAll('.k-mrow').find((n) => n.textContent.includes('Opus 5.5'))!;
      await act(async () => { opusRow.dispatchEvent({ type: 'click', bubbles: true }); });
      const highEffort = container.querySelector('.k-seg')!.querySelectorAll('button').find((n) => n.textContent === 'High')!;
      await act(async () => { highEffort.dispatchEvent({ type: 'click', bubbles: true }); });
      const thinkSwitch = container.querySelector('[role="switch"]')!;
      assert.equal(thinkSwitch.getAttribute('aria-checked'), 'true');
      await act(async () => { thinkSwitch.dispatchEvent({ type: 'click', bubbles: true }); });
      const freshBtn = container.querySelectorAll('button').find((n) => n.textContent === 'Start fresh')!;
      await act(async () => { freshBtn.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.deepEqual(optionCalls, [['model', 'opus'], ['effort', 'high'], ['thinking', 'off']]);
      assert.equal(freshCalls, 1);

      // Switching draftKey closes whoOpen cleanly
      await act(async () => { renderDesk({ draftKey: 's2' }); });
      assert.equal(container.querySelector('.k-mpop'), null);

      // While busy + underlying SlideOver open: opening via memory ring and pressing Escape on focused textarea closes ONLY .k-mpop
      await act(async () => { renderDesk({ withDrawer: true, status: { busy: true, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false } }); });
      await act(async () => { container.querySelector('.k-cp-mem')!.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.ok(container.querySelector('.k-mpop'));
      const box = container.querySelector('[aria-label="Message"]')!;
      box.focus();
      await act(async () => { box.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true }); });
      assert.equal(container.querySelector('.k-mpop'), null, 'Escape closed .k-mpop');
      assert.equal(drawerClosed, 0, 'underlying SlideOver stayed open');
      assert.equal(stopCalls, 0, 'Escape did not abort busy turn while .k-mpop was open');

      // Pressing Escape when only SlideOver drawer is open closes the drawer, still without aborting busy turn from textarea when overlay exists
      await act(async () => { box.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true }); });
      assert.equal(drawerClosed, 1);
      assert.equal(stopCalls, 0);

      // Pressing Escape with no overlay open while busy calls onStop
      await act(async () => { renderDesk({ withDrawer: false, status: { busy: true, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false } }); });
      const box2 = container.querySelector('[aria-label="Message"]')!;
      box2.focus();
      await act(async () => { box2.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true }); });
      assert.equal(stopCalls, 1);

      // Busy + onInterrupt renders Stop + Queue|Steer split button cleanly
      await act(async () => { renderDesk({ onInterrupt: noop, status: { busy: true, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false } }); });
      assert.ok(container.querySelector('.k-stop'));
      const splitArrow = container.querySelector('.k-split-arrow')!;
      assert.ok(splitArrow);
      await act(async () => { splitArrow.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.ok(container.querySelector('.k-ways')!.querySelector('[role="menuitem"]'));

      // Mobile sheet: Escape leaves sheet open while an open .k-select-list exists, then closes sheet once listbox closes
      await act(async () => { renderDesk({ narrow: true }); });
      await act(async () => { container.querySelector('.k-cp-model')!.dispatchEvent({ type: 'click', bubbles: true }); });
      assert.ok(container.querySelector('.k-sheet'));
      const list = dom.doc.createElement('ul');
      list.className = 'k-select-list';
      dom.doc.body.appendChild(list);
      await act(async () => { dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true }); });
      assert.ok(container.querySelector('.k-sheet'), 'Escape did not close sheet while select list open');
      list.setAttribute('hidden', '');
      await act(async () => { dom.win.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true }); });
      assert.equal(container.querySelector('.k-sheet'), null, 'Escape closed mobile options sheet');
    } finally {
      await act(async () => root.unmount());
      dom.restore();
    }
  });
});
