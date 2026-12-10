// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../ui/tooltip';
import type { ChatItem, TurnMeta } from './chat-exchanges';
import { ChatFeed, type ChatActions } from './ChatFeed';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom lays nothing out: the list gets a 2000 px viewport and rows 100 px, so every exchange is drawn
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(2000);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
HTMLElement.prototype.scrollTo = () => undefined;
// the tooltip measures its arrow; jsdom has no ResizeObserver
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

afterEach(() => {
  document.body.innerHTML = '';
});

const base = (id: number, turnId: number | null, streaming = false) => ({ id, ordinal: id, turnId, at: 0, streaming });
const owner = (id: number, turnId: number): ChatItem => ({ kind: 'user_message', ...base(id, turnId), text: `Ask ${id}`, source: 'owner', attachments: [] });
const answer = (id: number, turnId: number, streaming = false): ChatItem => ({ kind: 'assistant_message', ...base(id, turnId, streaming), text: `Answer ${id}` });
const moved = (id: number, change: Partial<Extract<ChatItem, { kind: 'model_switch' }>>): ChatItem => ({
  kind: 'model_switch', ...base(id, null), fromRunner: 'claude', fromModel: 'opus', toRunner: 'codex', toModel: 'gpt-5.5', reason: 'you_chose', status: 'switched', ...change,
});
const meta = (turnId: number, change: Partial<TurnMeta>): TurnMeta => ({
  turnId, runner: 'claude', model: 'opus', effort: 'high', state: 'done', startedAt: 0, endedAt: 0, activeMs: 12_400, waitMs: 0,
  inputTokens: 1_000, outputTokens: 250, cacheReadTokens: 3_000, cacheWriteTokens: 0, thoughtTokens: 40, contextUsed: null, contextSize: null,
  telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null, ...change,
});

const actions: ChatActions = {
  answer: () => Promise.resolve(),
  loadSlicePlan: () => Promise.resolve(''),
  release: () => Promise.resolve(),
  move: () => Promise.resolve(),
  upload: () => Promise.resolve(''),
  fileUrl: (path) => `/api/file/p-a/${path}`,
  filesExist: () => Promise.resolve([]),
  loadItemBlob: () => Promise.resolve(''),
};

function draw(items: readonly ChatItem[], turns: readonly TurnMeta[]) {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() =>
    root.render(
      <TooltipProvider>
        <ChatFeed items={items} turns={new Map(turns.map((each) => [each.turnId, each]))} running={false} openNeeds={null} actions={actions} />
      </TooltipProvider>,
    ),
  );
}

const footers = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[data-reply-footer]'));

test("each finished reply's footer shows the turn it actually ran on, approx. on partial telemetry, and every exact number on a tap", () => {
  // the first turn ran on Claude, the second on Codex with partial telemetry; the third is still running
  draw(
    [owner(1, 1), answer(2, 1), owner(3, 2), answer(4, 2), owner(5, 3), answer(6, 3, true)],
    [
      meta(1, {}),
      meta(2, { runner: 'codex', model: 'gpt-5.5', effort: 'medium', activeMs: 75_000, waitMs: 2_000, inputTokens: 12_345, cacheReadTokens: 0, telemetryQuality: 'partial' }),
      meta(3, { state: 'running' }),
    ],
  );
  const [claude, codex, ...rest] = footers();
  expect(rest).toEqual([]); // a running turn has no footer yet
  expect(claude?.textContent).toBe('opus · high· 12s· 1k in / 250 out· 75% cache');
  expect(claude?.querySelector('[data-provider-logo]')?.getAttribute('data-provider-logo')).toBe('claude');
  // partial telemetry that reported no cache use says nothing about the cache, and says it is approximate
  expect(codex?.textContent).toBe('gpt-5.5 · medium· 1m 15s + 2.0s wait· 12.3k in / 250 out· approx.');
  expect(codex?.querySelector('[data-provider-logo]')?.getAttribute('data-provider-logo')).toBe('codex');

  act(() => codex?.click());
  const breakdown = document.querySelector('[data-reply-breakdown]');
  expect(breakdown?.textContent).toContain('Input tokens12,345');
  expect(breakdown?.textContent).toContain('Telemetrypartial (approx.)');
  expect(codex?.getAttribute('aria-expanded')).toBe('true');
  act(() => codex?.click());
  expect(codex?.getAttribute('aria-expanded')).toBe('false');
});

test('a model switch or compaction is a centred divider naming old → new in each brand, pending until the context is handed over', () => {
  draw(
    [
      owner(1, 1), answer(2, 1),
      moved(3, { status: 'pending', reason: 'rate_limit' }),
      moved(4, {}),
      moved(5, { fromRunner: 'codex', fromModel: 'gpt-5.5', reason: 'compacted' }),
      // a turn stopped before it replied leaves only its switch
      owner(6, 2), moved(7, {}),
    ],
    [meta(1, {})],
  );
  const dividers = Array.from(document.querySelectorAll('[data-model-switch]'));
  expect(dividers.map((each) => each.textContent)).toEqual([
    'opus→gpt-5.5· Context handoff pending· rate limit',
    'opus→gpt-5.5· Switched to gpt-5.5· you chose',
    'gpt-5.5→gpt-5.5· Compacted',
    'opus→gpt-5.5· Switched to gpt-5.5· you chose',
  ]);
  // with no reply to head, the switch-only exchange draws no empty Lead header above its divider
  expect(document.querySelectorAll('article')[1]?.textContent).toBe('Ask 6opus→gpt-5.5· Switched to gpt-5.5· you chose');
  expect(Array.from(dividers[0]!.querySelectorAll('[data-provider]'), (each) => each.getAttribute('data-provider'))).toEqual(['claude', 'codex']);
  expect(dividers[0]!.querySelector('[data-provider="claude"]')?.className).toContain('text-provider-claude');
  // the switches came after the reply, so they are drawn below its footer, where they happened
  expect(footers()[0]!.compareDocumentPosition(dividers[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
