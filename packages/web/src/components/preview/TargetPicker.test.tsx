// @vitest-environment jsdom
import { ADAPTER_CAPABILITIES } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import type { FrameScheduler } from '../../transport/raf-batcher';
import { TransportProvider } from '../../transport/react';
import { RelaySocket } from '../../transport/ws';
import type { Status } from './preview-state';
import { TargetPicker } from './TargetPicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => undefined;
Element.prototype.hasPointerCapture = () => false;

const SLICE = '1f5d86d6-0c3a-4b7e-8d2f-9a1b2c3d4e5f';
const OWN = { branch: 'main', path: '/work/p' };
const status = (targets: Status['targets']): Status =>
  ({ state: 'stopped', url: null, pinned: false, services: [], surface: 'web', capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities, config: null, adapter: 'web-process', target: null, targets }) as Status;

afterEach(() => {
  document.body.innerHTML = '';
});

/** The picker's option labels, once the plan view (if any) has answered. */
function optionsFor(targets: Status['targets'], plan: boolean): string[] {
  document.body.innerHTML = '';
  const sent: { type: string; subId?: string; view?: { name: string } }[] = [];
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  const frames: FrameScheduler = { request: (callback) => ((callback(), 1)), cancel: () => undefined };
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as (typeof sent)[number]), close: () => undefined }), { frames, timer: () => () => undefined });
  act(() => events?.opened());
  act(() => createRoot(document.body.appendChild(document.createElement('div'))).render(
    <TransportProvider socket={socket}>
      <TargetPicker projectId="p" status={status(targets)} busy={false} control={() => undefined} size="sm" />
    </TransportProvider>,
  ));
  if (plan) {
    const slice = { sliceId: SLICE, title: 'Gate cards', state: 'planned', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', releaseId: null, deps: [] };
    const value = { milestones: [{ milestoneId: '33333333-3333-4333-8333-333333333333', code: 'M85', title: 'Diff', purpose: '', status: 'active', slices: [slice] }] };
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId: sent.find((message) => message.view?.name === 'plan')?.subId, rev: 1, view: { name: 'plan', value } })));
  }
  act(() => void document.querySelector('[role="combobox"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  return Array.from(document.querySelectorAll('[role="option"]')).map((each) => each.textContent);
}

test('a slice worktree reads as its place and title from the plan, even before a commit, else its commit subject, else its branch', () => {
  const branch = `relay/${SLICE}/run1`;
  expect(optionsFor([OWN, { branch, path: '/w/a', sliceId: SLICE }], true)).toEqual(['main', 'M85 · 01 · Gate cards']);
  expect(optionsFor([OWN, { branch: 'relay/slice-1f5d86d6', path: '/w/a', sliceId: SLICE.slice(0, 8) }], true)).toEqual(['main', 'M85 · 01 · Gate cards']);
  expect(optionsFor([OWN, { branch, path: '/w/a', sliceId: SLICE, label: 'Add gate cards' }], false)).toEqual(['main', 'Add gate cards']);
  expect(optionsFor([OWN, { branch, path: '/w/a', sliceId: SLICE }], false)).toEqual(['main', branch]);
});
