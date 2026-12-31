// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { AttachmentStore } from './attachments';
import { CardDraftStore } from './card-draft-store';
import { ApprovalCard, wizardQuestion } from './ApprovalCard';

const approval = { key: 'remove', title: 'Remove slice?', questionKind: 'approval', options: [{ label: 'Remove slice', description: '' }] } as const;
const commandApproval = (command: string) => ({
  key: 'run', title: 'Run it', questionKind: 'approval', options: [{ label: 'Run command', description: '' }],
  detail: [{ kind: 'code', location: 'Run in the repository', text: command }],
} as const);
const skippedQuestion = wizardQuestion({
  kind: 'question', id: 1, ordinal: 1, turnId: 1, at: 0, streaming: false,
  title: 'Which scope?', questionKind: 'text', state: 'skipped', answer: null, options: [],
});

test.each([
  { questions: [skippedQuestion], resolved: '', label: 'Skipped', success: false },
  { questions: [approval], skipped: true, resolved: 'Dismissed', label: 'Skipped', success: false },
  { questions: [approval], skipped: true, settledExternally: true, resolved: 'Removed elsewhere', label: 'Settled', success: false },
  { questions: [approval], resolved: 'Remove slice — failed: Slice is queued', label: 'Failed', success: false },
  { questions: [approval], resolved: 'Remove slice — not run: Relay no longer has this action, so ask for it again', label: 'Failed', success: false },
  // Relay stopped after taking the click and before writing the result: neither a success nor a failure.
  { questions: [approval], resolved: 'Action unconfirmed. Check the current state before trying again.', label: 'Unconfirmed', success: false },
  { questions: [approval], resolved: 'Save unconfirmed. Check the current modules and ask Lead for a fresh proposal if needed.', label: 'Unconfirmed', success: false },
  { questions: [approval], resolved: 'Remove slice — removed', label: 'Approved', success: true },
  { questions: [commandApproval('echo bad >&2; exit 3')], resolved: 'Run command — `echo bad >&2; exit 3` exited 3:\nbad', label: 'Failed', success: false },
  { questions: [commandApproval('exit 2')], resolved: 'Run command — `exit 2` exited 2', label: 'Failed', success: false },
  { questions: [commandApproval('sleep 30')], resolved: 'Run command — `sleep 30` exited 1:\nTimed out after 0.2 s', label: 'Failed', success: false },
  {
    questions: [commandApproval("echo '`test` exited 3'")],
    resolved: "Run command — `echo '`test` exited 3'` exited 0:\n`test` exited 3", label: 'Approved', success: true,
  },
  { questions: [{ key: 'why', title: 'Why?', options: [] }], resolved: 'Remove slice — failed: Slice is queued', label: 'Answered', success: true },
  {
    questions: [skippedQuestion, approval], resolved: 'Remove slice — failed: Slice is queued',
    answers: { remove: 'Remove slice — failed: Slice is queued' }, label: 'Failed', success: false,
  },
])('settled card $#: shows $label for "$resolved"', ({ label, success, ...props }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(<ApprovalCard {...props} open={false} onResolved={vi.fn()} answer={vi.fn()} upload={vi.fn()} />));
    const summary = host.querySelector('summary')!;
    expect(summary.querySelector('strong')?.textContent).toBe(label);
    expect(Boolean(summary.querySelector('svg.lucide-check'))).toBe(success);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

test('a wizard tracks answers and skips across Back and pauses for uploads without a spinner', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  let finishUpload!: (path: string) => void;
  const upload = new Promise<string>((resolve) => { finishUpload = resolve; });
  const questions = ['Where?', 'When?', 'Why?'].map((title) => ({
    key: title, title, options: [{ label: 'Here', description: '' }],
  }));
  const render = (count: number) => act(() => root.render(
    <ApprovalCard questions={questions.slice(0, count)} open resolved={undefined} onResolved={vi.fn()} answer={vi.fn()} upload={() => upload} />,
  ));
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find(button => button.textContent?.trim() === label)!;
  const click = (label: string) => act(() => button(label).click());
  const progress = () => host.querySelector('[data-slot="card-head"] [role="status"]')?.textContent;
  try {
    render(1);
    expect(progress()).toBeUndefined();
    render(3);
    expect(progress()).toContain('1 / 3');
    expect(host.querySelector('[role="img"]')).toBeNull();
    expect(host.textContent).not.toContain('When?');
    click('Here');
    click('Next');
    expect(progress()).toContain('2 / 3');
    expect(progress()).toContain('Step 1 answered');
    click('Skip');
    expect(progress()).toContain('3 / 3');
    expect(progress()).toContain('Step 2 skipped');
    click('Back');
    expect(progress()).toContain('2 / 3');
    expect(progress()).not.toContain('skipped');

    click('Other…');
    const picker = host.querySelector('input[type="file"]')!;
    Object.defineProperty(picker, 'files', { value: [new File(['notes'], 'notes.md')] });
    act(() => { picker.dispatchEvent(new Event('change', { bubbles: true })); });
    const navigation = () => ['Back', 'Skip', 'Next'].map(label => button(label).disabled);
    expect(navigation()).toEqual([true, true, true]);
    expect(host.querySelector('[role="img"]')).toBeNull();
    expect(host.querySelector('[role="status"][aria-label="Uploading notes.md"]')).not.toBeNull();
    await act(async () => finishUpload('uploads/notes.md'));
    expect(host.textContent).not.toContain('Uploading');
    expect(navigation()).toEqual([false, false, false]);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

test('multi-step ApprovalCard shows warning header, clickable Question pills without leaking titles, footer remaining count, and persists drafts and per-step attachments until submit or settle', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const store = new CardDraftStore();
  const attachments = new AttachmentStore();
  const draftScope = { store, attachments, key: 'p-a:c1:q:1' };
  const answer = vi.fn(() => Promise.resolve());
  const onResolved = vi.fn();
  const upload = vi.fn((file: File) => Promise.resolve(`uploads/${file.name}`));
  const questions = [
    { key: 'scope', title: 'Which scope?', options: [{ label: 'API', description: '' }, { label: 'Web', description: '' }] },
    { key: 'checks', title: 'Which checks?', options: [{ label: 'Lint', description: '' }, { label: 'Tests', description: '' }], questionKind: 'multi' as const },
    { key: 'why', title: 'Any context?', options: [] },
  ];
  let host = document.createElement('div');
  let root = createRoot(host);
  const render = (extra: { open?: boolean; settledExternally?: boolean; resolved?: string } = {}) => {
    act(() => root.render(
      <ApprovalCard
        questions={questions}
        open={extra.open ?? true}
        settledExternally={extra.settledExternally ?? false}
        resolved={extra.resolved}
        onResolved={onResolved}
        answer={answer}
        upload={upload}
        draftScope={draftScope}
      />,
    ));
  };
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find((each) => each.textContent?.trim() === label)!;
  const pill = (num: number) => Array.from(host.querySelectorAll<HTMLButtonElement>('nav[aria-label="Questions progress"] button'))[num - 1]!;
  const type = (value: string) => {
    const area = host.querySelector('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(area, value);
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const attach = async (name: string) => {
    const picker = host.querySelector('input[type="file"]')!;
    Object.defineProperty(picker, 'files', { value: [new File(['data'], name)], configurable: true });
    await act(async () => { picker.dispatchEvent(new Event('change', { bubbles: true })); });
  };
  try {
    render();
    const head = host.querySelector('[data-slot="card-head"]')!;
    expect(head.getAttribute('data-tone')).toBe('warning');
    expect(head.querySelector('[data-tone="needs_user"]')).not.toBeNull();
    expect(head.textContent).toContain('Question 1 of 3');
    expect(head.querySelector('[role="status"]')?.textContent).toContain('1 / 3');
    expect(host.querySelector('[role="img"]')).toBeNull();

    const pillsNav = host.querySelector('nav[aria-label="Questions progress"]')!;
    expect(pillsNav.textContent).toContain('Question 1');
    expect(pillsNav.textContent).toContain('Question 2');
    expect(pillsNav.textContent).toContain('Question 3');
    expect(pillsNav.textContent).not.toContain('Which checks?');
    expect(pillsNav.textContent).not.toContain('Any context?');
    expect(host.textContent).toContain('0 of 3 answered · 3 remaining');
    expect(button('Back').textContent?.trim()).toBe('Back');
    expect(button('Skip').textContent?.trim()).toBe('Skip');
    expect(button('Next').textContent?.trim()).toBe('Next');

    // Step 1: pick Other…, write draft, upload step-1 file, jump directly to Step 2 pill
    act(() => button('Other…').click());
    type('Shared contract');
    await attach('step1.md');
    act(() => pill(2).click());
    expect(head.textContent).toContain('Question 2 of 3');
    expect(pill(1).textContent).toContain('answered');
    expect(pill(2).getAttribute('aria-pressed')).toBe('true');
    expect(host.textContent).toContain('1 of 3 answered · 2 remaining');

    // Step 2: tick Lint, open Other…, attach step-2 file (isolated from step 1)
    act(() => Array.from(host.querySelectorAll('label')).find((el) => el.textContent?.includes('Lint'))!.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    act(() => button('Other…').click());
    type('Knip');
    await attach('step2.md');
    expect(host.textContent).toContain('step2.md');
    expect(host.textContent).not.toContain('step1.md');

    // Unmount and remount on the same draftScope: exact step, answers, drafts, and per-step files restore
    act(() => root.unmount());
    host = document.createElement('div');
    root = createRoot(host);
    render();
    expect(host.querySelector('[data-slot="card-head"]')?.textContent).toContain('Question 2 of 3');
    expect(host.querySelector('textarea')?.value).toBe('Knip');
    expect(host.textContent).toContain('step2.md');
    expect(pill(1).textContent).toContain('answered');

    // Jump back to Step 1 pill: its draft and uploaded file are still intact
    act(() => pill(1).click());
    expect(host.querySelector('textarea')?.value).toBe('Shared contract');
    expect(host.textContent).toContain('step1.md');
    expect(host.textContent).not.toContain('step2.md');

    // Jump to Step 3 pill, write final answer, verify exact 'Answer' label and submit clears drafts & attachments
    act(() => pill(3).click());
    expect(button('Answer').textContent?.trim()).toBe('Answer');
    expect(host.textContent).toContain('2 of 3 answered · 1 remaining');
    type('Done');
    await act(async () => button('Answer').click());
    expect(answer).toHaveBeenCalledWith({
      scope: 'Shared contract',
      'scope.files': 'uploads/step1.md',
      checks: '- Lint\n- Knip',
      'checks.files': 'uploads/step2.md',
      why: 'Done',
    });
    expect(store.getApproval(draftScope.key)).toBeUndefined();
    expect(attachments.get(`${draftScope.key}:step:scope`)).toEqual([]);
    expect(attachments.get(`${draftScope.key}:step:checks`)).toEqual([]);
    expect(onResolved).toHaveBeenCalledOnce();

    // External settle also clears stored draft and attachments
    act(() => store.setApproval(draftScope.key, { step: 1, picks: { scope: 'API' }, drafts: {}, skipped: [] }));
    render({ settledExternally: true, resolved: 'Cancelled' });
    expect(store.getApproval(draftScope.key)).toBeUndefined();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

test('the last file removed from a revisited step stays removed, even when the step is left with Back', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const answer = vi.fn(() => Promise.resolve());
  const questions = ['first', 'second'].map((key) => ({ key, title: key, options: [] }));
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find((each) => each.textContent?.trim() === label || each.getAttribute('aria-label') === label)!;
  const click = (label: string) => act(() => button(label).click());
  const type = (value: string) => {
    const area = host.querySelector('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(area, value);
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  try {
    act(() => root.render(<ApprovalCard questions={questions} open resolved={undefined} onResolved={vi.fn()} answer={answer} upload={async (file) => `uploads/${file.name}`} />));
    type('one');
    click('Next');
    type('two');
    const picker = host.querySelector('input[type="file"]')!;
    Object.defineProperty(picker, 'files', { value: [new File(['x'], 'x.md')] });
    await act(async () => void picker.dispatchEvent(new Event('change', { bubbles: true })));
    click('Back');
    click('Next');
    click('Remove x.md');
    click('Back');
    click('Next');
    await act(async () => button('Answer').click());
    expect(answer).toHaveBeenCalledWith({ first: 'one', second: 'two' });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

test('approval details stay with their question when the answer is expanded alone or in a group', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const command = 'git status\n  git diff';
  const question = {
    key: 'review', title: 'Review changes?', questionKind: 'approval', options: [{ label: 'Approve', description: '' }],
    detail: [
      { kind: 'note', text: 'Check the proposed owners.' },
      { kind: 'code', location: '/workspace', text: command },
      { kind: 'list', items: [
        { label: 'Web', tag: 'added', lines: ['src/web', 'src/ui'] },
        { label: 'Storage', tag: 'updated' },
        { label: 'Legacy', tag: 'removed' },
        { label: 'Engine', tag: 'unchanged' },
      ] },
    ],
  } as const;
  const checkDetails = (scope: Element) => {
    expect(scope.textContent).toContain('Check the proposed owners.');
    expect(scope.querySelector('figcaption')?.textContent).toBe('/workspace');
    expect(scope.querySelector('pre code')?.textContent).toBe(command);
    const rows = scope.querySelectorAll('li');
    expect(rows).toHaveLength(4);
    expect(rows[0]?.textContent).toMatch(/Web.*Added/);
    expect(Array.from(rows[0]!.querySelectorAll('p'), (line) => line.textContent)).toEqual(['src/web', 'src/ui']);
    expect(rows[1]?.textContent).toMatch(/Storage.*Updated/);
    expect(rows[2]?.textContent).toMatch(/Legacy.*Removed/);
    expect(rows[3]?.textContent).toBe('Engine');
  };
  try {
    const props = { onResolved: vi.fn(), answer: vi.fn(), upload: vi.fn() };
    act(() => root.render(<ApprovalCard {...props} questions={[question]} open resolved={undefined} />));
    checkDetails(host);
    for (const questions of [[question], [question, { key: 'other', title: 'When?', options: [] }]]) {
      act(() => root.render(<ApprovalCard key={questions.length} {...props} questions={questions} open={false} resolved="Approve" answers={{ review: 'Approve' }} />));
      const outcome = host.querySelector('details')!;
      expect(outcome.querySelector('summary')?.textContent).not.toContain(command);
      outcome.querySelector('summary')!.click();
      expect(outcome.open).toBe(true);
      checkDetails(questions.length === 1 ? outcome : outcome.querySelector('dt')!.parentElement!);
    }
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
