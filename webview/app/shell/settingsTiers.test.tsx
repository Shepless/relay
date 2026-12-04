// Global Settings › General: the Model tiers editor and its helpers.
import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import type { Team } from '../../../src/shared/contracts/team';
import type { Bridge } from '../bridge';
import { registerHostAdapter } from '../hostAdapter';
import { ClockProvider } from '../ui';
import {
  GlobalSettingsSection,
  movedInPool,
  poolHas,
  tierEntryOf,
} from './Sections';
import {
  noop,
  createBridge,
  flushMicrotasks,
  setElectronAdapter,
  type FakeNode,
  type FakeDom,
  mountFakeRoot,
  click,
  sampleHealth,
} from './settingsTestKit';

suite('Split Settings: interactive scoping & controlled tab callbacks', () => {
  let dom: FakeDom;
  let container: FakeNode;
  let root: Root;

  setup(() => {
    ({ dom, container, root } = mountFakeRoot());
  });

  teardown(async () => {
    await act(async () => {
      root.unmount();
    });
    registerHostAdapter(null);
    dom.restore();
  });

  test('Global Settings › General edits the three model tiers live: add, reorder, remove, each saved, a problem said', async () => {
    setElectronAdapter();
    const team: Team = {
      agents: [],
      runners: ['Claude Code', 'Antigravity'],
      problems: [],
      catalog: {
        'Claude Code': { models: [{ id: 'haiku', label: 'Haiku 5.5' }, { id: 'opus', label: 'Opus 5.5' }], efforts: [], modes: [] },
        Antigravity: { models: [{ id: 'gemini-4-argon', label: 'Gemini 4 Argon' }], efforts: [], modes: [] },
      },
      topics: [],
    };
    const stored = { fast: ['Claude Code/haiku', 'Antigravity/gemini-4-argon'], standard: [] as string[], deep: [] as string[], effort: { fast: 'low', standard: 'medium', deep: 'high' } };
    const saved: unknown[] = [];
    let refuse: string | null = null;
    const bridge = {
      ...createBridge({
        'host.theme.get': () => ({ theme: 'original' }),
        'host.app.get': () => ({ startAtLogin: false, notify: false }),
        'host.tiers.get': () => structuredClone(stored),
        'host.tiers.set': (params: Record<string, string[]>) => {
          saved.push(params);
          if (refuse) {
            return { problem: refuse };
          }
          Object.assign(stored, params);
          return { problem: null };
        },
      }),
      peekView: (view: string) => (view === 'team' ? team : undefined),
    } as unknown as Bridge;
    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection bridge={bridge} health={sampleHealth} activeTab="general" onCopyHealth={noop} onClearHealth={noop} />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    const text = () => container.textContent;
    assert.ok(text().includes('Model tiers'));
    for (const label of ['Fast / Low', 'Standard / Medium', 'Deep / High']) {
      assert.ok(text().includes(label), `${label} is shown`);
    }
    assert.ok(text().includes('Claude Code · Haiku 5.5'));
    assert.ok(text().includes('Antigravity · Gemini 4 Argon'));
    assert.ok(text().includes('Not set: agents on this tier run on their own model.'));
    // Approach B: one hairline field row a tier, in view at once (no disclosure to open), its pool numbered in order
    const tiersBlock = container.findAll((node) => (node.getAttribute('class') ?? '').split(' ').includes('gs-tiers'))[0];
    assert.ok(tiersBlock, 'the tiers have a block of their own');
    assert.equal(tiersBlock.findAll((node) => (node.getAttribute('class') ?? '').split(' ').includes('k-disc')).length, 0, 'the tiers are not behind a disclosure');
    const tierRows = tiersBlock.findAll((node) => (node.getAttribute('class') ?? '').split(' ').includes('ps-field'));
    assert.deepEqual(
      tierRows.map((row) => row.findAll((node) => node.tagName === 'B')[0].textContent),
      ['Fast / Low', 'Standard / Medium', 'Deep / High'],
    );
    assert.ok(tierRows[0].textContent.includes('2 in order, first tried first'));
    assert.equal(tierRows[0].findAll((node) => (node.getAttribute('class') ?? '').split(' ').includes('gs-entry')).length, 2);
    assert.ok(tierRows.every((row) => row.findAll((node) => node.tagName === 'SECTION' && node.getAttribute('aria-label') !== null).length === 1), 'each tier is a labelled section');
    const byLabel = (label: string) => {
      const found = container.findAll((node) => node.getAttribute('aria-label') === label)[0];
      assert.ok(found, `Expected "${label}"`);
      return found;
    };
    const pickOption = async (listLabel: string, optionText: string) => {
      const list = container.findAll((node) => node.getAttribute('role') === 'listbox' && node.getAttribute('aria-label') === listLabel)[0];
      assert.ok(list, `Expected list "${listLabel}"`);
      const option = list.findAll((node) => node.getAttribute('role') === 'option' && node.textContent.includes(optionText))[0];
      assert.ok(option, `Expected option "${optionText}"`);
      await act(async () => {
        option.dispatchEvent({ type: 'mousedown', bubbles: true, cancelable: true, button: 0 });
        await flushMicrotasks();
      });
    };

    // Reorder: the second entry moves up, and the whole pool is saved in its new order
    assert.equal(byLabel('Move Claude Code/haiku up').disabled, true, 'the first cannot move up');
    await act(async () => {
      click(byLabel('Move Antigravity/gemini-4-argon up'));
      await flushMicrotasks();
    });
    assert.deepEqual(saved.at(-1), { fast: ['Antigravity/gemini-4-argon', 'Claude Code/haiku'] });
    assert.ok(text().indexOf('Antigravity · Gemini 4 Argon') < text().indexOf('Claude Code · Haiku 5.5'));

    // Add: a tool and a model picked from those set up, added to the end of the Deep tier
    const deepAdd = container.findAll((node) => node.getAttribute('aria-label') === 'Deep / High: add')[0].findAll((node) => node.tagName === 'BUTTON')[0];
    assert.equal(deepAdd.disabled, true, 'nothing to add before a model is chosen');
    await pickOption('Deep / High: model to add', 'Opus 5.5');
    await act(async () => {
      click(deepAdd);
      await flushMicrotasks();
    });
    assert.deepEqual(saved.at(-1), { deep: ['Claude Code/opus'] });
    assert.ok(text().includes('Claude Code · Opus 5.5'));

    // Remove: the entry leaves its pool, which is saved without it
    await act(async () => {
      click(byLabel('Remove Claude Code/haiku'));
      await flushMicrotasks();
    });
    assert.deepEqual(saved.at(-1), { fast: ['Antigravity/gemini-4-argon'] });

    // A refused change: its problem is said inline and the tiers are read again as they are
    refuse = 'Codex is not set up';
    await act(async () => {
      click(byLabel('Remove Antigravity/gemini-4-argon'));
      await flushMicrotasks();
      await flushMicrotasks();
    });
    assert.deepEqual(saved.at(-1), { fast: [] });
    assert.ok(container.findAll((node) => node.getAttribute('role') === 'alert' && node.textContent === 'Codex is not set up').length === 1);
    assert.ok(text().includes('Antigravity · Gemini 4 Argon'), 'the refused removal is undone');

    // Pure helpers
    assert.deepEqual(movedInPool(['a/1', 'b/2', 'c/3'], 2, 1), ['a/1', 'b/2', 'c/3']);
    assert.deepEqual(movedInPool(['a/1', 'b/2', 'c/3'], 1, 1), ['a/1', 'c/3', 'b/2']);
    assert.deepEqual(tierEntryOf('Claude Code/haiku', team.runners), { runner: 'Claude Code', model: 'haiku' });
    assert.deepEqual(tierEntryOf('Codex/gpt-6', team.runners), { runner: 'Codex', model: 'gpt-6' });
    assert.deepEqual(tierEntryOf('haiku', team.runners), { runner: '', model: 'haiku' }, 'an entry written by hand with no AI tool keeps its whole name');
    assert.equal(poolHas(['Claude Code/haiku'], 'Claude Code/Haiku'), true, 'the same entry in another case is already there');
    assert.equal(poolHas(['Claude Code/haiku'], 'Claude Code/opus'), false);
  });

  test('the model tiers stay out of General when they cannot be read', async () => {
    setElectronAdapter();
    const bridge = createBridge({
      'host.theme.get': () => ({ theme: 'original' }),
      'host.app.get': () => ({ startAtLogin: false, notify: false }),
    });
    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection bridge={bridge} health={sampleHealth} activeTab="general" onCopyHealth={noop} onClearHealth={noop} />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.ok(container.textContent.includes('Theme'));
    assert.ok(!container.textContent.includes('Model tiers'));
  });
});
