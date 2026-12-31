// @vitest-environment jsdom
import { type SubsystemOwner } from '@relay-v3/contract';
import { act, type ComponentProps } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { RpcFailure } from '../transport/rpc';
import { OwnerList } from './OwnerList';

afterEach(unmountPages);

const owner = { id: 'io', job: 'Storage', paths: ['src/'], protectedPatterns: ['open('], pureRoots: [] };
const counted = (row: SubsystemOwner) => ({ ...row, counts: [{ current: 2 }] });
const site = { path: 'app', line: 4, column: 2, pattern: 'open(' };
const page = { sites: [site], total: 2, snapshot: 'target', nextCursor: 'next' };
const saved = { rev: 2, base: 'main-tip', configured: true, rows: [counted(owner)], missing: [] };
type Props = ComponentProps<typeof OwnerList>;

function setup(overrides: Partial<Props> = {}) {
  const root = pageRoot();
  const onSave = vi.fn<Props['onSave']>().mockResolvedValue(undefined);
  const onLookup = vi.fn<Props['onLookup']>(async (_, cursor) => cursor
    ? { ...page, sites: [{ ...site, line: 9 }], nextCursor: null } : page);
  const onPreview = vi.fn<Props['onPreview']>(async ({ rows }) => ({ rows: rows.map(counted), missing: [], impacted: page }));
  const render = (snapshot: Props['saved']) => act(() => root.render(<OwnerList saved={snapshot}
    onDraft={async () => ({ hasCode: true, rows: [owner] })} onSave={onSave} onLookup={onLookup} onPreview={onPreview} {...overrides} />));
  render(saved);
  return { render, onSave, onLookup, onPreview };
}

const button = (label: string) => [...document.querySelectorAll('button')].find(b =>
  b.getAttribute('aria-label') === label || b.textContent === label || b.textContent?.startsWith(label + ' '))!;
const click = (label: string) => act(async () => button(label).click());
const input = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
function edit(label: string, value: string) {
  const field = input(label);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  if (label.startsWith('Add to')) act(() => void field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
}

test('a cancelled scan cannot replace the edited draft, which stays inert until approval', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const { onSave } = setup({ saved: { ...saved, configured: false, rows: [] },
    onDraft: vi.fn<Props['onDraft']>().mockReturnValueOnce(pending.then(() => ({ hasCode: true, rows: [owner] }))).mockResolvedValue({ hasCode: true, rows: [owner] }) });
  await click('Draft from repo');
  await click('Cancel');
  await click('Draft from repo');
  await click('Storage');
  edit('Job title', 'Database');
  await click('Update draft');
  await act(async () => finish());
  await click('Review draft');
  await click('Check impacted uses');
  expect(onSave).not.toHaveBeenCalled();
  await click('Approve Owner List');
  expect(onSave).toHaveBeenCalledWith({ expectedRev: 2, base: saved.base, rows: [{ ...owner, job: 'Database' }] });
});

test('validates paths and pure restrictions and saves the exact preview without observations', async () => {
  const { onSave, onPreview } = setup();
  await click('Add owner');
  edit('Job title', 'Logic');
  edit('Add to Canonical paths', '../bad');
  edit('Add to Protected patterns', 'compute(');
  expect(button('Review changes').disabled).toBe(true);
  await click('Remove ../bad');
  edit('Add to Canonical paths', 'logic/');
  await click('Pure folder');
  expect(button('Review changes').disabled).toBe(true);
  edit('Add to Forbidden patterns 1', 'fetch(');
  await click('Review changes');
  await click('Next page');
  expect(onPreview.mock.calls[1]?.[1]).toBe('next');
  await click('Save owner');
  const proposal = onPreview.mock.calls[0]![0];
  expect(proposal.rows).toEqual([owner, { id: expect.any(String), job: 'Logic', paths: ['logic/'],
    protectedPatterns: ['compute('], pureRoots: [{ path: 'logic/', forbiddenPatterns: ['fetch('] }] }]);
  expect(onSave).toHaveBeenCalledWith(proposal);
});

test('pages outside uses and preserves edits across a conflict without overwriting another owner', async () => {
  const { onSave, onLookup, render } = setup();
  onSave.mockRejectedValueOnce(new RpcFailure('conflict', 'Changed'));
  await click('Storage');
  await click('Show outside uses');
  await click('Next page');
  expect(onLookup).toHaveBeenLastCalledWith('io', 'next');
  expect(document.body.textContent).toContain('app:9:2');
  edit('Job title', 'Local');
  await click('Review changes');
  await click('Save changes');
  expect(button('Review changes').disabled).toBe(true);
  const other = { ...owner, id: 'other', job: 'Remote' };
  render({ ...saved, rev: 3, base: 'new-tip', rows: [counted(other), counted(owner)] });
  expect(input('Job title').value).toBe('Local');
  await click('Use latest list with my edits');
  await click('Review changes');
  await click('Save changes');
  expect(onSave).toHaveBeenLastCalledWith({ expectedRev: 3, base: 'new-tip', rows: [other, { ...owner, job: 'Local' }] });
});

test('a missing path blocks saving but the last owner can be removed after confirmation', async () => {
  const { onSave } = setup({ saved: { ...saved, missing: [{ job: owner.job, path: 'src/' }] } });
  await click('Storage');
  expect(button('Review changes').disabled).toBe(true);
  await click('Remove');
  expect(document.querySelector('[role=alertdialog]')).not.toBeNull();
  expect(onSave).not.toHaveBeenCalled();
  await click('Remove owner');
  expect(onSave).toHaveBeenCalledWith({ expectedRev: 2, base: saved.base, rows: [] });
});
