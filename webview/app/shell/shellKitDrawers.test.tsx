import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { KEPT } from '../chat/Deck';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import { AllHome } from './AllHome';
import { AddProjectModal } from './AddProjectModal';
import { CommandBar } from '../next/CommandBar';
import { QuestionDrawer } from './Questions';
import { RemoveChoices } from './Remove';
import { FileModal, MilestonePage } from './Sections';
import { RelayRoot } from './Shell';
import { SlicePage } from './Slices';
import { entriesOf } from './model';
import { noop, MIN, NOW, record, slice, slices, milestone, plan, createSpatialDom, makeShellTestBridge } from './shellTestKit';

suite('Spatial Focus kit primitives, responsive desktop/mobile frame, and Esc layer ordering', () => {
  const flush = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
  };
  const click = (n: any) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

  test('Needs page (needs-page-spatial): hairline left-accent cards, keptSentNeeds filtering decrements header count, and clean empty state', async () => {
    const dom = createSpatialDom(1440, 900);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const reqs: string[] = [];
    const oneQuestionBridge = makeShellTestBridge({
      plan: plan(milestone({ slices: [slices[0], slices[3]] })),
      requests: reqs,
    });
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/p/p1/needs']}>
            <RelayRoot bridge={oneQuestionBridge} projectId="p1" />
          </MemoryRouter>,
        );
        await flush();
      });
      assert.ok(dom.container.querySelector('.k-acards'), 'renders vertical stack .k-acards');
      assert.equal(dom.container.findAll((n) => n.matches('.k-acard')).length, 1, 'one left-accent card before answering');
      assert.ok(dom.container.textContent.includes('1 thing only you can decide'), 'header count matches unfiltered cards');
      const qCard = dom.container.querySelector('.k-acard');
      assert.ok(qCard, 'question card present');
      await act(async () => {
        click(qCard);
        await flush();
      });
      const answerBtn = dom.container.findAll((n) => n.matches('[role="radio"]') && n.textContent.includes('Yes'))[0];
      assert.ok(answerBtn, 'plain-English answer radio option present inside QuestionDrawer');
      await act(async () => {
        click(answerBtn);
        await flush();
      });
      assert.ok(reqs.includes('session.answer'), 'answer dispatched');
      assert.equal(dom.container.findAll((n) => n.matches('.k-acard')).length, 0, 'answered card removed via keptSentNeeds');
      assert.ok(dom.container.textContent.includes('Nothing needs you right now'), 'empty state shown when zero cards remain');
    } finally {
      await act(async () => {
        root.unmount();
      });
      registerHostAdapter(null);
      dom.restore();
    }
  });

  test('Slice and Milestone drawers (slice-and-milestone-drawers): SlicePage header hierarchy, More details toggle, MilestonePage Release box and More details (no Dependency graph), and mobile footer portal', async () => {
    const dom = createSpatialDom(1440, 900);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const richSlice = entriesOf(
      plan(
        milestone({
          slices: [
            slice('01-core.md', 'Core backend', 'Done · merged into milestone/v1 as 3f2a91c', {
              needs: ['.relay/milestones/v1/00-init.md'],
              record: record('done', {
                mergeCommit: '3f2a91c',
                mergedInto: 'milestone/v1',
                mergedAt: NOW - 10 * MIN,
                pullRequest: { number: 7, url: 'https://github.com/owner/project/pull/7', state: 'merged' },
                tokens: { input: 900_000, cacheRead: 600_000, output: 50_000, total: 950_000, byRole: { build: { input: 700_000, cacheRead: 500_000, output: 40_000, total: 740_000 }, review: { input: 200_000, cacheRead: 100_000, output: 10_000, total: 210_000 } } },
              }) as never,
            }),
          ],
        }),
      ),
    )[0];
    try {
      await act(async () => {
        root.render(
          <SlicePage
            bridge={makeShellTestBridge()}
            entry={richSlice}
            tab="overview"
            onTab={noop}
            act={{ openChat: noop, build: noop, retry: noop, stop: noop, replan: noop, seen: noop } as never}
            history={[]}
            now={NOW}
          />,
        );
        await flush();
      });
      const disc = dom.container.findAll((n: any) => n.className === 'k-disc' && n.textContent.includes('More details'))[0];
      assert.ok(disc, 'More details disclosure rendered');
      assert.equal(disc.getAttribute('aria-expanded'), 'false', 'starts closed so technical facts do not clutter header');
      assert.ok(!dom.container.textContent.includes('github.com/owner/project/pull/7'), 'PR URL hidden before opening More details');
      assert.ok(!dom.container.textContent.includes('Build tokens'), 'token breakdown hidden before opening More details');
      await act(async () => {
        click(disc);
        await flush();
      });
      assert.equal(disc.getAttribute('aria-expanded'), 'true', 'disclosure opens on click');
      assert.ok(dom.container.querySelector('.k-kv'), 'KeyValue table rendered inside More details');
      assert.ok(dom.container.textContent.includes('github.com/owner/project/pull/7'), 'PR URL visible inside More details');
      assert.ok(dom.container.textContent.includes('3f2a91c'), 'merge commit visible inside More details');
      assert.ok(dom.container.textContent.includes('.relay/milestones/v1/01-core.md'), 'plan path visible inside More details');
      assert.ok(!dom.container.textContent.includes('Build tokens'), 'tokens are on the Usage tab now, not in More details');

      const depsDisc = dom.container.findAll((n) => n.className === 'k-disc' && n.textContent.includes('Dependency graph'))[0];
      assert.equal(depsDisc, undefined, 'no Dependency graph on SlicePage');

      // MilestonePage (the Roadmap's pane): ReleaseBox teal card + a closed More details disclosure that opens on click; no Dependency graph
      const relMilestone = milestone({
        slices: slices.map((one, idx) => ({ ...one, ...(idx === 1 ? { needs: [slices[0].specPath] } : {}), record: record('done') as never })),
        record: { branch: 'milestone/v1', baseBranch: 'main', state: 'done', reason: null, mergeCommit: 'abc1234', mergedAt: NOW - 5 * MIN },
        release: { command: 'npm run release', notes: '## New\n- Release v1', version: null, state: 'ready', releasedAt: null, output: null, found: null, safe: null, already: null, canRetry: false, canFix: false, canReset: false, why: null, notYet: false } as never,
      });
      await act(async () => {
        root.render(
          <MilestonePage
            milestone={relMilestone}
            entries={entriesOf(plan(relMilestone))}
            actions={{ planMilestone: noop, openChat: noop, build: noop } as never}
            more={{ retry: noop, retryMilestone: noop, commitFirst: noop, release: noop, notYetRelease: noop } as never}
            now={NOW}
          />,
        );
        await flush();
      });
      assert.ok(dom.container.querySelector('.k-box-release'), 'Milestone ReleaseBox uses .k-box-release');
      assert.ok(dom.container.querySelector('.k-chip-release'), 'Milestone standing uses .k-chip-release');
      const mDepsDisc = dom.container.findAll((n) => n.className === 'k-disc' && n.textContent.includes('Dependency graph'))[0];
      const mMoreDisc = dom.container.findAll((n) => n.className === 'k-disc' && n.textContent.includes('More details'))[0];
      assert.equal(mDepsDisc, undefined, 'no Dependency graph on MilestonePage: the Roadmap shows its items');
      assert.ok(mMoreDisc, 'MilestonePage renders a More details disclosure');
      assert.equal(mMoreDisc.getAttribute('aria-expanded'), 'false', 'Milestone More details starts closed');
      await act(async () => {
        click(mMoreDisc);
        await flush();
      });
      assert.equal(mMoreDisc.getAttribute('aria-expanded'), 'true', 'Milestone More details opens on click');
      assert.ok(dom.container.textContent.includes('milestone/v1'), 'Milestone branch revealed inside More details');

      // Mobile SlideOver footer portal check at 390px
      const mobileDom = createSpatialDom(390, 844);
      const mobileRoot: Root = createRoot(mobileDom.container as unknown as Element);
      try {
        await act(async () => {
          mobileRoot.render(
            <MemoryRouter initialEntries={['/p/p1/roadmap?slice=.relay%2Fmilestones%2Fv1%2F04-prompts.md']}>
              <RelayRoot bridge={makeShellTestBridge()} projectId="p1" />
            </MemoryRouter>,
          );
          await flush();
        });
        const foot = mobileDom.container.querySelector('.k-slide-foot');
        assert.ok(foot, 'mobile SlideOver renders .k-slide-foot');
        assert.ok(foot!.textContent.includes('Build'), 'mobile footer receives primary Build action');
      } finally {
        await act(async () => {
          mobileRoot.unmount();
        });
        mobileDom.restore();
      }
    } finally {
      await act(async () => {
        root.unmount();
      });
      registerHostAdapter(null);
      dom.restore();
    }
  });

  test('Question deck drawer (question-deck-drawer): deck dots, radio rows, preserving custom answer across dot jumps, and mobile thumb footer', async () => {
    const dom = createSpatialDom(390, 844);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const sent: Record<string, unknown>[] = [];
    const deckQuestion = {
      key: 'deck-test',
      who: 'Lead',
      where: 'v1 · 03',
      title: 'Two questions',
      at: NOW - 5 * MIN,
      kind: 'question',
      deck: {
        key: 'deck-test',
        who: 'Lead',
        questions: [
          { id: 'q1', text: 'First question?', options: [{ id: 'o1', label: 'Option A' }] },
          { id: 'q2', text: 'Second question?', options: [{ id: 'o2', label: 'Option B' }] },
        ],
        send: async (answers: any) => {
          sent.push(answers);
          return true;
        },
      },
    };
    try {
      await act(async () => {
        root.render(<QuestionDrawer question={deckQuestion as never} now={NOW} onClose={noop} onSent={noop} />);
        await flush();
      });
      const dotsBox = dom.container.querySelector('.deck-dots');
      const dots = dotsBox ? dotsBox.findAll((n) => n.tagName === 'BUTTON') : [];
      assert.equal(dots.length, 2, '2 question dots rendered');
      assert.equal(dots[0].getAttribute('aria-current'), 'step', 'first dot active');
      assert.equal(dom.container.findAll((n) => n.matches('[role="radio"]')).filter((n) => Boolean(n.querySelector('.k-ask-rad'))).length, 1, 'radio ring rendered inside role=radio button');
      const foot = dom.container.querySelector('.k-slide-foot');
      assert.ok(foot?.textContent.includes('Not now'), 'mobile footer has Not now');
      assert.ok(foot?.textContent.includes('Skip'), 'mobile footer has Skip when unanswered');

      // Type custom text into q1 textarea, then click dot 2 directly -> custom text must be saved on review screen
      const input = dom.container.querySelector('[id="q-own"]') as any;
      assert.ok(input, 'deck custom input present');
      await act(async () => {
        input.attachEvent = noop;
        input.detachEvent = noop;
        input.focus();
        input.dispatchEvent({ type: 'focusin', bubbles: true });
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
        if (setter) {
          setter.call(input, 'Keep drafts locally');
        } else {
          input.value = 'Keep drafts locally';
        }
        input.dispatchEvent({ type: 'input', bubbles: true });
        input.dispatchEvent({ type: 'keyup', bubbles: true });
        input.dispatchEvent({ type: 'change', bubbles: true });
        await flush();
      });
      await act(async () => {
        click(dots[1]);
        await flush();
      });
      assert.equal(dots[1].getAttribute('aria-current'), 'step', 'dot jump moves to second question');
      const skipBtn = foot!.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Skip')[0];
      assert.ok(skipBtn, 'Skip button present in mobile footer on second question');
      await act(async () => {
        click(skipBtn);
        await flush();
      });
      assert.ok(dom.container.textContent.includes('Keep drafts locally'), 'typed answer preserved across dot jump onto review step');
    } finally {
      await act(async () => {
        root.unmount();
      });
      KEPT.clear();
      dom.restore();
    }
  });

  test('Viewer, Modals and AllHome parity (viewer-modals-allhome-parity): FileModal grabber, AddProjectModal tab order, Remove drawer auto sheet, and AllHome hairline list', () => {
    const fileHtml = renderToStaticMarkup(<FileModal bridge={makeShellTestBridge()} path="README.md" onFile={noop} onClose={noop} />);
    assert.match(fileHtml, /class="k-fmodal".*class="k-slide-grab"/);

    const addHtml = renderToStaticMarkup(<AddProjectModal onClose={noop} onSelectFolder={noop} onCloned={noop} />);
    assert.match(addHtml, /class="k-dialog rl-addm"[^>]*>.*?class="k-slide-grab"/);
    assert.match(addHtml, /A folder on the server.*Clone from git/, 'server folder option precedes clone option in SegControl');
    assert.doesNotMatch(addHtml, /style="/, 'no inline styles in AddProjectModal');

    const removeHtml = renderToStaticMarkup(
      <RemoveChoices
        view={{
          name: 'relay',
          folder: '/w/relay',
          branch: 'main',
          kept: '~/.relay/projects/p1',
          milestones: 1,
          slices: 2,
          merged: 1,
          chats: 1,
          knowledge: 0,
          backups: 0,
          unfinished: [],
          sizes: { store: 0, records: 0, backups: 0, logs: 0, copies: 0, data: 0, total: 0 },
        }}
        onClose={noop}
        onGo={noop}
      />,
    );
    assert.match(removeHtml, /class="k-slide k-slide-auto" role="dialog" aria-label="Remove relay from Relay"/);

    const allHtml = renderToStaticMarkup(
      <AllHome
        rows={[
          { id: 'p1', name: 'active-proj', root: '/w/active', up: true, needs: 1, working: 1, problem: null },
          { id: 'p2', name: 'idle-proj', root: '/w/idle', up: true, needs: 0, working: 0, problem: null },
          { id: 'p3', name: 'broken-proj', root: '/w/broken', up: false, needs: 0, working: 0, problem: 'crash' },
        ]}
        feedback={{ ask: noop, say: noop, fail: noop, confirm: async () => false } as never}
        now={NOW}
        onOpen={noop}
        onAdd={noop}
      />,
    );
    assert.match(allHtml, /<h1 class="k-page-title">Home<\/h1>.*Add project<\/button>/);
    assert.equal((allHtml.match(/class="k-row"/g) ?? []).length, 3, 'single-column hairline .k-row per project');
    assert.doesNotMatch(allHtml, /k-pcards|k-pcard/, 'no dense card grid on AllHome');
    assert.doesNotMatch(allHtml, /k-mark-done/, 'active/idle/problem projects do not render done checkmark on AllHome');
  });

  test('CommandBar keyboard flow: ArrowDown updates aria-activedescendant, Enter invokes selected command, Escape closes and stops propagation', async () => {
    const dom = createSpatialDom(1440, 900);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root: Root = createRoot(dom.container as unknown as Element);
    const ran: string[] = [];
    let closed = 0;
    let bubbledEsc = 0;
    dom.container.addEventListener('keydown', (e: any) => {
      if (e.key === 'Escape') {
        bubbledEsc += 1;
      }
    });
    const cmds = [
      { label: 'First', hint: 'Go to', icon: 'map', run: () => void ran.push('first') },
      { label: 'Second', hint: 'Go to', icon: 'bell', run: () => void ran.push('second') },
    ];
    try {
      await act(async () => {
        root.render(<CommandBar open commands={cmds} onClose={() => void (closed += 1)} />);
        await flush();
      });
      const input = dom.container.querySelector('[id="relay-command"]');
      assert.ok(input, 'command input mounted');
      assert.equal(input!.getAttribute('aria-activedescendant'), 'relay-cmd-0');
      await act(async () => {
        input!.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true });
        await flush();
      });
      assert.equal(input!.getAttribute('aria-activedescendant'), 'relay-cmd-1');
      await act(async () => {
        input!.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
        await flush();
      });
      assert.equal(closed, 1, 'Escape calls onClose');
      assert.equal(bubbledEsc, 0, 'Escape stops propagation');
      await act(async () => {
        input!.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true });
        await flush();
      });
      assert.deepEqual(ran, ['second'], 'Enter runs active second command');
      assert.equal(closed, 2, 'Enter closes command bar');
    } finally {
      await act(async () => {
        root.unmount();
      });
      KEPT.clear();
      dom.restore();
    }
  });

  test('shared Approach B styles (shared-styles-complete): step line, timeline row, file row, Needs card, command bar foot, wrapped code, sheet-on-phone Add project, and the file viewer on --r-bg with quiet icons', () => {
    const root = path.resolve(__dirname, '..', '..', '..', '..', '..');
    const rule = (css: string, selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1].split(',').map((one) => one.trim()).includes(selector))?.[2] ?? '';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const kit = (require(path.join(root, 'scripts', 'app-styles.cjs')) as { styleFiles(root: string): { kit: string[] } }).styleFiles(root).kit.map((file) => fs.readFileSync(file, 'utf8')).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const app = (require(path.join(root, 'scripts', 'app-styles.cjs')) as { styleFiles(root: string): { screens: string[] } }).styleFiles(root).screens.map((file) => fs.readFileSync(file, 'utf8')).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(rule(kit, '.deck-dots'), /display: flex;/);
    assert.match(rule(kit, '.stepline'), /display: flex;[\s\S]*flex-wrap: wrap;/);
    assert.match(rule(kit, '.tl-i'), /grid-template-columns: 22px minmax\(0, 1fr\);[\s\S]*border-bottom: 1px solid var\(--k-line\);/);
    assert.match(rule(kit, '.frow'), /min-width: 0;[\s\S]*min-height: 42px;[\s\S]*border-bottom: 1px solid var\(--k-line\);/);
    assert.match(rule(kit, '.frow .p'), /min-width: 0;[\s\S]*text-overflow: ellipsis;[\s\S]*direction: rtl;/);
    assert.match(rule(kit, '.ncard'), /border-left: 2px solid var\(--ac, var\(--accent\)\);/);
    assert.match(rule(kit, '.cmdk-f'), /border-top: 1px solid var\(--k-line\);/);
    assert.match(rule(kit, '.sf-mobile .cmdk-f'), /display: none;/);
    assert.match(rule(app, '.viewer-code'), /white-space: pre-wrap;[\s\S]*overflow-wrap: anywhere;/);
    assert.match(rule(app, '.sf-mobile .rl-addm'), /max-height: 92%;[\s\S]*border-radius: var\(--k-r-sheet\);/, 'Add project is a bottom sheet on a phone');
    assert.match(rule(app, '.sf-mobile .rl-addm > .k-slide-grab'), /display: block;/);
    // (the deferred views: the file viewer, the earlier chats and the milestone page)
    assert.match(rule(kit, '.k-fbox'), /background: var\(--r-bg\);/);
    assert.match(rule(kit, '.k-ficon'), /border: 0;[\s\S]*background: none;/);
    assert.match(rule(kit, '.k-fbody'), /overflow-x: hidden;/);
    assert.doesNotMatch(rule(kit, '.k-chatlist'), /overflow-y/, 'the drawer is the one scroller');
    assert.match(rule(kit, '.k-ci > b'), /text-overflow: ellipsis;/);
    assert.match(rule(app, '.ms-slices > .rl-item'), /border: 0;[\s\S]*border-bottom: 1px solid var\(--r-line\);[\s\S]*border-radius: 0;/);
    assert.equal(rule(app, '.rl-bar'), '', 'the old progress bar is gone: the page uses the kit\'s Bar');
  });
});
