import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import { Board, type BoardActions } from './Board';
import { entriesOf } from './model';

const noop = () => undefined;
const act: BoardActions = { build: async () => 'moved', stop: async () => 'moved', retry: async () => 'moved', refuse: noop, open: noop };

const slice = (file: string, title: string, extra: Partial<PlanSlice> = {}): PlanSlice => ({
  specPath: `.relay/milestones/M1/${file}`,
  specFile: file,
  title,
  hasSpec: true,
  step: 1,
  needs: [],
  unlocks: [],
  status: 'agreed',
  checked: false,
  blockedOn: [],
  acceptance: { total: 3 },
  report: null,
  landing: null,
  noTests: false,
  runId: null,
  sessionId: null,
  line: 'Plan · ready to build',
  ...extra,
});

const milestone = (slices: PlanSlice[]): PlanMilestone => ({
  id: 'M1',
  tag: 'M1',
  title: 'Kinds',
  status: 'In progress',
  tone: 'working',
  hint: '',
  summary: [],
  roadmapPath: '.relay/milestones/M1/roadmap.md',
  total: slices.length,
  done: 0,
  canPlan: false,
  ready: slices.map((s) => s.specPath),
  serial: false,
  next: null,
  planning: null,
  slices,
  record: { branch: 'milestone/M1', baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null },
});

/** Each card's markup, by its title. */
function cards(slices: PlanSlice[], mobile = false): Map<string, string> {
  const milestones = [milestone(slices)];
  const html = renderToStaticMarkup(<Board milestones={milestones} entries={entriesOf({ milestones } as never)} act={act} mobile={mobile} />);
  const found = new Map<string, string>();
  for (const part of html.split('<div class="k-bcard').slice(1)) {
    const title = part.match(/<span class="k-bcard-title">([^<]*)<\/span>/)?.[1];
    if (title) {
      found.set(title, part);
    }
  }
  return found;
}

suite('Board cards: the kind mark', () => {
  test('mark-board: a card of a slice with a kind ends its top line with the mark; one without has none', () => {
    const shown = cards([slice('01-a.md', 'Add a thing', { kind: 'feature' }), slice('02-b.md', 'Fix a thing', { kind: 'bug' }), slice('03-c.md', 'Old one', { kind: null })]);
    const topLine = (title: string) => shown.get(title)?.match(/<span class="k-bcard-meta">([\s\S]*?)<\/span><span class="k-bcard-title">/)?.[1] ?? '';
    assert.match(topLine('Add a thing'), /<span class="k-kd k-kd-feature" role="img" aria-label="feature"[\s\S]*<\/span><\/span>$/);
    assert.match(topLine('Fix a thing'), /aria-label="bug"[\s\S]*<\/span><\/span>$/);
    assert.match(topLine('Old one'), /k-bcard-num/);
    assert.doesNotMatch(shown.get('Old one') ?? '', /k-kd/);
  });

  test('mark-board: the card keeps its fixed height, on a phone too', () => {
    for (const mobile of [false, true]) {
      const card = cards([slice('01-a.md', 'Add a thing', { kind: 'chore' })], mobile).get('Add a thing') ?? '';
      assert.match(card, /height:84px/);
      assert.match(card, /aria-label="chore"/);
    }
  });

  test('no-effort: a card shows no effort or size for the work', () => {
    const card = cards([slice('01-a.md', 'Add a thing', { kind: 'tidy' })]).get('Add a thing') ?? '';
    assert.doesNotMatch(card.replace(/style="[^"]*"/g, ''), /effort|points|\bsize\b/i);
  });

  test('board-smaller: the narrow-screen rule lives in useIsMobile.ts, not in Board.tsx', () => {
    const board = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', '..', 'webview', 'app', 'shell', 'Board.tsx'), 'utf8');
    assert.doesNotMatch(board, /function useIsMobile|MOBILE_BREAKPOINT/);
    assert.match(board, /import \{ useIsMobile \} from '\.\/useIsMobile';/);
  });
});
