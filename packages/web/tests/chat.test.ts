import type { SessionId } from '@relay-v3/contract';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type ChatItem, groupExchanges, mergeItems } from '../src/components/chat-exchanges';
import { draftChannel } from '../src/components/draft-transfer';
import { readSlash } from '../src/components/slash-commands';
import type { RelaySocket } from '../src/transport/ws';

describe('chat-exchanges', () => {
  const answer = (text: string, streaming = true): ChatItem => ({ kind: 'assistant_message', id: 7, ordinal: 3, turnId: 1, at: 1, streaming, text });
  const asked: ChatItem = { kind: 'user_message', id: 6, ordinal: 2, turnId: 1, at: 1, streaming: true, text: 'Plan it', source: 'owner', attachments: [] };

  test('stream appends extend the text of the item they name, in order, and the last one says whether it still streams', () => {
    const shown = mergeItems([], [{ items: [asked, answer('Here ')] }]);

    const merged = mergeItems(shown, [{ appends: [
      { id: 7, from: 5, append: 'is the ', at: 2, streaming: true },
      { id: 7, from: 12, append: 'plan.', at: 3, streaming: false },
    ] }]);

    expect(merged).toEqual([asked, { ...answer('Here is the plan.', false), at: 3 }]);
    expect(merged[0]).toBe(shown[0]); // an item no append names is kept as it was, so its exchange is not drawn again
  });

  test('questions of one title never share a card, with or without a turn, so each title on a card names one question', () => {
    const cards = (turnId: number | null) => {
      const question = (id: number, title: string): ChatItem => ({
        kind: 'question', id, ordinal: id, turnId, at: 1, streaming: false, title, questionKind: 'approval', state: 'open', answer: null, options: [{ id: '1', label: 'Remove' }],
      });
      const items = [asked, question(7, 'Remove?'), question(8, 'Remove?'), question(9, 'Other?'), question(10, 'Remove?')];
      return groupExchanges(items).flatMap((exchange) => exchange.entries.map((entry) => (entry.type === 'questions' ? entry.items.map((item) => item.id) : entry.type)));
    };

    expect(cards(1)).toEqual([[7], [8, 9], [10]]);
    expect(cards(null)).toEqual([[7], [8, 9], [10]]);
  });

  // Each note verbatim as the engine writes it (coordinator `outcomeNote`, coord-tools `finishWorker` and `reportOf`), joined as wakes.ts `compose` joins them.
});

describe('draft-transfer', () => {
  const CHAT = 'chat-a' as SessionId;

  /** The server's one draft, counting saves and refusing a stale one, as `chat.update` `draft` does. */
  function server(text = '') {
    const draft = { text, revision: 1 };
    const writes: string[] = [];
    const gate = { offline: false, held: null as Promise<void> | null };
    const call = async (name: string, input: { readonly text: string; readonly expectedRevision?: number }) => {
      if (gate.offline) throw new Error('offline');
      if (name === 'chat.item') return { draftText: draft.text, draftRevision: draft.revision };
      await gate.held;
      if (input.expectedRevision !== undefined && input.expectedRevision !== draft.revision) throw new Error('stale draft');
      writes.push(input.text);
      draft.text = input.text;
      return { ok: true, draftRevision: ++draft.revision };
    };
    /** A tab of its own on this server, its box filled from the draft as it is now. */
    const tab = () => {
      const channel = draftChannel({ call } as unknown as RelaySocket, 'p');
      channel.observe(CHAT, draft.revision, draft.text);
      return channel;
    };
    return { draft, writes, gate, tab };
  }
  const fail = vi.fn();
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test('a flush waits for the save in flight, the returned text behind it and the debounced typing, in order, and answers the confirmed revision', async () => {
    const { draft, writes, gate, tab } = server();
    const channel = tab();
    let release = () => {};
    gate.held = new Promise<void>((resolve) => (release = resolve));
    channel.change(CHAT, 'one', fail);
    await vi.advanceTimersByTimeAsync(400);
    const returned = channel.append(CHAT, (saved) => `${saved}\nreturned`);
    channel.change(CHAT, 'one\nreturned, two', fail);
    const flushed = channel.flush(CHAT);
    expect(writes).toEqual([]);
    release();
    await returned;
    expect(await flushed).toEqual({ ok: true, revision: 4 });
    expect(writes).toEqual(['one', 'one\nreturned', 'one\nreturned, two']);
    expect(draft.text).toBe('one\nreturned, two');
  });

  test('a flush is refused while a handover would lose something: an unready box, an upload or text still on its way back', async () => {
    {
      const { writes, tab } = server();
      const channel = tab();
      channel.change(CHAT, 'with a file', fail);
      channel.block(CHAT, 'uploading');
      expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'uploading' });
      expect(writes).toEqual([]);
      channel.block(CHAT, null);
      expect(await channel.flush(CHAT)).toMatchObject({ ok: true });
    }
    {
      const { draft, tab } = server('saved');
      const channel = tab();
      channel.leave(CHAT);
      expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'not_ready' });
      channel.observe(CHAT, draft.revision, draft.text);
      let returning = true;
      channel.watchReturning(() => returning);
      expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'changed' });
      returning = false;
      expect(await channel.flush(CHAT)).toEqual({ ok: true, revision: 1 });
    }
  });

  test('a failed save blocks the flush and keeps the text, which the next flush saves', async () => {
    const { draft, gate, tab } = server('before');
    const channel = tab();
    gate.offline = true;
    channel.change(CHAT, 'typed offline', fail);
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'save_failed' });
    expect(fail).toHaveBeenCalled();
    expect(channel.recovery(CHAT)).toEqual({ text: 'typed offline', theirs: null });
    gate.offline = false;
    expect(await channel.flush(CHAT)).toMatchObject({ ok: true });
    expect(draft.text).toBe('typed offline');
    expect(channel.recovery(CHAT)).toBeNull();
  });

  test('sending forgets unsent saves and ends the conflict of the sent text, keeping what was typed since', async () => {
    {
      const { draft, writes, gate, tab } = server();
      const channel = tab();
      let release = () => {};
      gate.held = new Promise<void>((resolve) => (release = resolve));
      channel.change(CHAT, 'first', fail);
      channel.flushPending();
      channel.change(CHAT, 'first, queued', fail);
      channel.flushPending();
      channel.drop(CHAT);
      release();
      await channel.flush(CHAT);
      expect(writes).toEqual(['first']);
      Object.assign(draft, { text: '', revision: draft.revision + 1 }); // the send cleared it
      channel.change(CHAT, 'next message', fail);
      expect(await channel.flush(CHAT)).toMatchObject({ ok: true });
      expect(draft.text).toBe('next message');
    }
    {
      const { draft, channel } = await conflicted();
      channel.drop(CHAT);
      expect(channel.recovery(CHAT)).toEqual({ text: 'mine', theirs: 'newer' });
      expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });
      channel.change(CHAT, 'next', fail);
      await channel.flush(CHAT);
      Object.assign(draft, { text: '', revision: 3 }); // the send cleared it
      await channel.sent(CHAT, 'mine');
      expect(channel.recovery(CHAT)).toBeNull();
      expect(await channel.flush(CHAT)).toEqual({ ok: true, revision: 4 });
      expect(draft.text).toBe('next');
    }
  });

  test("a second tab's stale text never overwrites the newer draft: it is kept to restore or discard, across a reload", async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) });
    const { draft, tab } = server('shared');
    const [first, second] = [tab(), tab()];
    first.change(CHAT, 'from the first tab', fail);
    await first.flush(CHAT);
    second.change(CHAT, 'from the second', fail);
    expect(await second.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });
    second.change(CHAT, 'from the second tab', fail);
    await second.flush(CHAT);
    expect(draft.text).toBe('from the first tab');
    expect(second.recovery(CHAT)).toEqual({ text: 'from the second tab', theirs: 'from the first tab' });
    expect([...kept.values()]).toHaveLength(1);

    // discarding shows the newer draft in place of the refused text
    expect(second.discard(CHAT)).toBe('from the first tab');
    expect(second.recovery(CHAT)).toBeNull();
    expect(kept.size).toBe(0);
    expect(await second.flush(CHAT)).toMatchObject({ ok: true });

    first.change(CHAT, 'stale again', fail);
    draft.revision += 1;
    draft.text = 'newer';
    await first.flush(CHAT);
    const reloaded = tab(); // the same tab's storage, read afresh
    expect(reloaded.recovery(CHAT)).toEqual({ text: 'stale again', theirs: 'newer' });
    expect(await reloaded.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });
    await reloaded.restore(CHAT, 'stale again\nnewer');
    expect(draft.text).toBe('stale again\nnewer');
    expect(reloaded.recovery(CHAT)).toBeNull();
    expect(await reloaded.flush(CHAT)).toEqual({ ok: true, revision: draft.revision });
  });

  /** A tab whose text 'mine' was refused against the draft 'newer', saved elsewhere. */
  async function conflicted() {
    const at = server('shared');
    const channel = at.tab();
    Object.assign(at.draft, { text: 'newer', revision: 2 });
    channel.change(CHAT, 'mine', fail);
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });
    return { ...at, channel };
  }

  test('returned text added to a closed chat keeps the text whose save had failed, merged in or set aside from a newer draft', async () => {
    const { draft, gate, tab } = server('before');
    const channel = tab();
    const leaveUnsaved = async (text: string) => {
      gate.offline = true;
      channel.change(CHAT, text, fail);
      channel.leave(CHAT);
      await expect(channel.append(CHAT, (saved) => `M\n${saved}`)).rejects.toThrow('offline');
      gate.offline = false;
    };
    await leaveUnsaved('typed X');
    await channel.append(CHAT, (saved) => `M\n${saved}`);
    expect(draft.text).toBe('M\ntyped X');
    expect(channel.recovery(CHAT)).toBeNull();

    channel.observe(CHAT, draft.revision, draft.text);
    await leaveUnsaved('typed Y');
    Object.assign(draft, { text: 'newer', revision: draft.revision + 1 });
    await channel.append(CHAT, (saved) => `M\n${saved}`);
    expect(draft.text).toBe('M\nnewer');
    expect(channel.recovery(CHAT)).toEqual({ text: 'typed Y', theirs: 'M\nnewer' });
  });

  test('text that fails to save while an older recovery draft waits joins it, and leaves it again once saved', async () => {
    const { draft, gate, channel } = await conflicted();
    const revisit = () => channel.observe(CHAT, draft.revision, draft.text);
    const typeOffline = async (text: string) => {
      gate.offline = true;
      channel.change(CHAT, text, fail);
      await channel.flush(CHAT);
      gate.offline = false;
    };
    revisit();
    await typeOffline('newer plus Y');
    await typeOffline('newer plus Y, Z'); // the same box typed on, so not kept twice
    expect(channel.recovery(CHAT)).toEqual({ text: 'mine\nnewer plus Y, Z', theirs: 'newer' });
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });
    expect(draft.text).toBe('newer plus Y, Z');
    expect(channel.recovery(CHAT)).toEqual({ text: 'mine', theirs: 'newer plus Y, Z' });

    await typeOffline('lost?');
    revisit();
    expect(channel.recovery(CHAT)).toEqual({ text: 'mine\nlost?', theirs: 'newer plus Y, Z' });
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });

    // discarding what was recovered does not discard what the box still shows unsaved
    await typeOffline('in the box');
    expect(channel.discard(CHAT)).toBeNull();
    expect(await channel.flush(CHAT)).toMatchObject({ ok: true });
    expect(draft.text).toBe('in the box');
  });
});

describe('slash-commands', () => {
  test('a message reads as a command, a path or plain text, and says why a command cannot run', () => {
    expect(readSlash('Plan the release', false)).toBeNull();
    expect(readSlash('/home/me/notes.md is broken', false)).toBeNull();
    expect(readSlash('/deploy now', false)).toEqual({ ok: false, error: 'No command /deploy. Type / to see the commands.' });
    expect(readSlash('/workflow research  Design @M36 cleanly ', false)).toEqual({ ok: true, command: { name: 'workflow', slug: 'research', objective: 'Design @M36 cleanly' } });
    expect(readSlash('/workflow research', false)).toEqual({ ok: false, error: 'Add a brief for research: what should it work on?' });
    expect(readSlash('/workflow', false)).toEqual({ ok: false, error: 'Pick a playbook after /workflow.' });
    expect(readSlash('/btw why\nso slow?', true)).toEqual({ ok: true, command: { name: 'btw', question: 'why\nso slow?' } });
    expect(readSlash('/btw', false)).toEqual({ ok: false, error: 'Ask your question after /btw.' });
    expect(readSlash('/compact', true)).toEqual({ ok: false, error: 'Lead is replying — compact once it finishes' });
    expect(readSlash('/compact', false)).toEqual({ ok: true, command: { name: 'compact' } });
    // what follows /abtest is the slices @-mentioned, read from the mentions picked, so any of it is accepted
    expect(readSlash('/abtest @M48/01 @M48/02', true)).toEqual({ ok: true, command: { name: 'abtest' } });
    expect(readSlash('/status please', false)).toEqual({ ok: false, error: '/status takes nothing after it.' });
    expect(readSlash('/usage', true)).toEqual({ ok: true, command: { name: 'usage' } });
    expect(readSlash('/usage now', false)).toEqual({ ok: false, error: '/usage takes nothing after it.' });
  });
});
