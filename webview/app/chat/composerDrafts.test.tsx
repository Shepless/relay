import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { ChatView, chatCacheOf } from './ChatView';
import { Composer } from './Composer';
import { FakeNode, installFakeDom } from './composerDomTestKit';
import { INSIDE, createBridgeHarness, flushMicrotasks, setTextareaValue } from './composerTestKit';

suite('Preserving unsent chat drafts across navigation', () => {
  let dom: ReturnType<typeof installFakeDom>;
  let container: FakeNode;
  let root: Root;

  setup(() => {
    dom = installFakeDom();
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    // Load react-dom/client after FakeDocument is on globalThis so canUseDOM & oninput detection succeed
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    root = createRoot(container as unknown as Element);
  });

  teardown(async () => {
    await act(async () => {
      root.unmount();
    });
    dom.restore();
  });

  test('typing in Lead chat, navigating away before 350 ms debounce, and returning restores draft immediately', async () => {
    const harness = createBridgeHarness();
    await act(async () => {
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
      await flushMicrotasks();
    });

    const box1 = container.querySelector('[aria-label="Message"]');
    assert.ok(box1, 'Lead composer mounted');
    assert.equal(box1.value, '');

    // Type within the 350 ms debounce window — server has NOT received session.setDraft yet
    await act(async () => {
      setTextareaValue(box1, 'Draft before navigating to Roadmap');
    });
    assert.equal(harness.setDraftCalls.length, 0, 'debounced RPC has not fired yet');
    assert.equal(chatCacheOf(harness.bridge).drafts.get('s1'), 'Draft before navigating to Roadmap');

    // Navigate away to Roadmap (unmounts ChatView & Composer before 350 ms)
    await act(async () => {
      root.render(<div className="roadmap">Roadmap</div>);
    });
    assert.deepEqual(harness.setDraftCalls, [{ sessionId: 's1', text: 'Draft before navigating to Roadmap' }], 'unmount flushes pending draft');

    // Simulate returning while transcript fetch is still in flight or returns stale ''
    harness.holdTranscripts.current = true;
    await act(async () => {
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
    });

    const box2 = container.querySelector('[aria-label="Message"]');
    assert.ok(box2, 'Lead composer restored immediately from cached transcript');
    assert.equal(box2.value, 'Draft before navigating to Roadmap', 'unsent text appears immediately on return');

    // Even if a stale transcript response returns draft: '', it must not clobber the cached draft
    harness.serverDrafts.set('s1', '');
    await act(async () => {
      harness.flushTranscripts('s1');
      await flushMicrotasks();
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Draft before navigating to Roadmap');

    // Clearing the draft back to empty and immediately navigating away keeps it empty on return
    await act(async () => {
      setTextareaValue(container.querySelector('[aria-label="Message"]')!, '');
    });
    assert.equal(chatCacheOf(harness.bridge).drafts.get('s1'), '');
    await act(async () => {
      root.render(<div className="roadmap">Roadmap</div>);
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
      await flushMicrotasks();
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, '');
    harness.bridge.close?.();
  });

  test('delayed transcript hydration populates an untouched composer, but never overwrites newer typed text', async () => {
    const none = createBridgeHarness().bridge;
    const drafts: string[] = [];

    // Case 1: Untouched composer hydrates when delayed initialDraft arrives
    await act(async () => {
      root.render(
        <Composer
          bridge={none}
          cwd="/work"
          draftKey="s1"
          status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
          options={[]}
          initialDraft=""
          onDraft={(text) => drafts.push(text)}
          onSend={() => undefined}
          onStop={() => undefined}
          onContinue={() => undefined}
          onResume={() => undefined}
          onOption={() => undefined}
        />,
      );
      await flushMicrotasks();
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, '');

    await act(async () => {
      root.render(
        <Composer
          bridge={none}
          cwd="/work"
          draftKey="s1"
          status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
          options={[]}
          initialDraft="Persisted server draft"
          onDraft={(text) => drafts.push(text)}
          onSend={() => undefined}
          onStop={() => undefined}
          onContinue={() => undefined}
          onResume={() => undefined}
          onOption={() => undefined}
        />,
      );
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Persisted server draft');
    assert.equal(drafts.length, 0, 'hydrating initialDraft does not re-emit onDraft');

    // Case 2: User types newer text before delayed hydration arrives -> newer text wins
    await act(async () => {
      root.render(
        <Composer
          bridge={none}
          cwd="/work"
          draftKey="s2"
          status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
          options={[]}
          initialDraft=""
          onDraft={(text) => drafts.push(text)}
          onSend={() => undefined}
          onStop={() => undefined}
          onContinue={() => undefined}
          onResume={() => undefined}
          onOption={() => undefined}
        />,
      );
      await flushMicrotasks();
    });
    const box = container.querySelector('[aria-label="Message"]')!;
    await act(async () => {
      setTextareaValue(box, 'Newer typed text');
    });
    await act(async () => {
      root.render(
        <Composer
          bridge={none}
          cwd="/work"
          draftKey="s2"
          status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
          options={[]}
          initialDraft="Stale server draft"
          onDraft={(text) => drafts.push(text)}
          onSend={() => undefined}
          onStop={() => undefined}
          onContinue={() => undefined}
          onResume={() => undefined}
          onOption={() => undefined}
        />,
      );
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Newer typed text');

    // Case 3: In ChatView, typing while a transcript refresh is in flight is not overwritten when the transcript arrives
    const harness = createBridgeHarness({ drafts: { s1: 'Older server draft' } });
    await act(async () => {
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
      await flushMicrotasks();
    });
    const chatBox = container.querySelector('[aria-label="Message"]')!;
    assert.equal(chatBox.value, 'Older server draft');
    await act(async () => {
      setTextareaValue(chatBox, 'Edited before refresh completes');
    });
    // Trigger an external transcript load that still carries 'Older server draft'
    await act(async () => {
      root.render(<div />);
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
      await flushMicrotasks();
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Edited before refresh completes');
  });

  test('switching sessions flushes the old session draft to the old session and restores each session cleanly', async () => {
    const harness = createBridgeHarness({ drafts: { s2: 'Existing Coder draft' } });
    // Preload s1 and s2 transcripts so switching stays synchronous in the UI
    await act(async () => {
      root.render(<ChatView bridge={harness.bridge} sessionId="s1" inside={INSIDE} />);
      await flushMicrotasks();
    });
    await act(async () => {
      root.render(<ChatView bridge={harness.bridge} sessionId="s2" inside={INSIDE} />);
      await flushMicrotasks();
    });
    await act(async () => {
      root.render(<ChatView bridge={harness.bridge} sessionId="s1" inside={INSIDE} />);
      await flushMicrotasks();
    });

    const box1 = container.querySelector('[aria-label="Message"]')!;
    await act(async () => {
      setTextareaValue(box1, 'Lead wip draft');
    });

    // Switch sessionId prop on the same ChatView instance before debounce fires
    await act(async () => {
      root.render(<ChatView bridge={harness.bridge} sessionId="s2" inside={INSIDE} />);
      await flushMicrotasks();
    });

    assert.ok(
      harness.setDraftCalls.some((call) => call.sessionId === 's1' && call.text === 'Lead wip draft'),
      's1 pending draft flushed to s1 before switching',
    );
    assert.ok(
      !harness.setDraftCalls.some((call) => call.sessionId === 's2' && call.text === 'Lead wip draft'),
      's1 draft never leaked into s2',
    );
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Existing Coder draft');

    // Switch back to s1 -> Lead wip draft is still there
    await act(async () => {
      root.render(<ChatView bridge={harness.bridge} sessionId="s1" inside={INSIDE} />);
      await flushMicrotasks();
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Lead wip draft');

    // Also test direct Composer draftKey switching without remounting
    const s1Drafts: string[] = [];
    const s2Drafts: string[] = [];
    await act(async () => {
      root.render(
        <Composer
          bridge={harness.bridge}
          cwd="/work"
          draftKey="a"
          status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
          options={[]}
          initialDraft=""
          onDraft={(text) => s1Drafts.push(text)}
          onSend={() => undefined}
          onStop={() => undefined}
          onContinue={() => undefined}
          onResume={() => undefined}
          onOption={() => undefined}
        />,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      setTextareaValue(container.querySelector('[aria-label="Message"]')!, 'Alpha pending');
    });
    await act(async () => {
      root.render(
        <Composer
          bridge={harness.bridge}
          cwd="/work"
          draftKey="b"
          status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
          options={[]}
          initialDraft="Beta initial"
          onDraft={(text) => s2Drafts.push(text)}
          onSend={() => undefined}
          onStop={() => undefined}
          onContinue={() => undefined}
          onResume={() => undefined}
          onOption={() => undefined}
        />,
      );
    });
    assert.deepEqual(s1Drafts, ['Alpha pending']);
    assert.deepEqual(s2Drafts, []);
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Beta initial');
  });

  test('sending clears the draft cleanly so sent text does not reappear after navigation', async () => {
    const harness = createBridgeHarness({ drafts: { s1: 'Persisted before send' } });
    await act(async () => {
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
      await flushMicrotasks();
    });

    const box = container.querySelector('[aria-label="Message"]')!;
    assert.equal(box.value, 'Persisted before send');

    await act(async () => {
      setTextareaValue(box, 'Message to send');
    });
    const sendBtn = container.querySelector('[aria-label="Send"]');
    assert.ok(sendBtn, 'Send button rendered');

    await act(async () => {
      sendBtn.dispatchEvent({ type: 'click', bubbles: true });
      await flushMicrotasks();
    });

    assert.equal(container.querySelector('[aria-label="Message"]')?.value, '');
    assert.equal(chatCacheOf(harness.bridge).drafts.get('s1'), '');
    assert.equal(harness.setDraftCalls.at(-1)?.text, '');

    // Navigate away and return even if transcript momentarily returns stale draft text
    harness.holdTranscripts.current = true;
    await act(async () => {
      root.render(<div className="board">Board</div>);
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, '', 'sent draft stays cleared on immediate return');

    harness.serverDrafts.set('s1', 'Message to send');
    await act(async () => {
      harness.flushTranscripts('s1');
      await flushMicrotasks();
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, '', 'stale transcript cannot resurrect sent draft');
  });

  test('refused send restores the draft in both the composer and cache, and bridge.reset clears cached drafts', async () => {
    const harness = createBridgeHarness({ sendOk: false });
    await act(async () => {
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
      await flushMicrotasks();
    });

    await act(async () => {
      setTextareaValue(container.querySelector('[aria-label="Message"]')!, 'Keep me on failure');
    });
    const sendBtn = container.querySelector('[aria-label="Send"]')!;
    await act(async () => {
      sendBtn.dispatchEvent({ type: 'click', bubbles: true });
      await flushMicrotasks(8);
    });

    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Keep me on failure');
    assert.equal(chatCacheOf(harness.bridge).drafts.get('s1'), 'Keep me on failure');

    harness.bridge.reset?.();
    assert.equal(chatCacheOf(harness.bridge).drafts.size, 0, 'switching projects resets in-memory draft cache');
  });
});
