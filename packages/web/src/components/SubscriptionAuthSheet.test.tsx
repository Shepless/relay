// @vitest-environment jsdom
import { DEFAULT_VERSION, EMPTY_CAPABILITIES, type Subscription, type SubscriptionAuthFlow } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { SubscriptionAuthSheet, type AuthSheetTab } from './SubscriptionAuthSheet';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Sent = { readonly type: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };
function makeSubscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    id: 'claude',
    label: 'Claude Code',
    providerKey: 'claude',
    launch: { command: 'claude-acp', args: [], env: {} },
    status: 'auth_required',
    lastError: null,
    lastProbedAt: null,
    auth: { signedIn: false, account: null, signInCommand: 'claude auth login', authMethods: [], secretHints: [], authFlow: null },
    capabilities: EMPTY_CAPABILITIES,
    options: [],
    models: [],
    version: DEFAULT_VERSION,
    quotaWindows: [],
    ...overrides,
  };
}
function renderSheet(subscription: Subscription, initialTab?: AuthSheetTab) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket(
    (handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }),
    { frames: { request: () => 1, cancel: () => undefined }, timer: () => () => undefined },
  );
  act(() => events?.opened());
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const onClose = vi.fn();
  const render = (next: Subscription, tab = initialTab) =>
    act(() =>
      root.render(
        <TransportProvider socket={socket}>
          <SubscriptionAuthSheet subscription={next} initialTab={tab} onClose={onClose} />
        </TransportProvider>,
      ),
    );
  render(subscription);
  const calls = (name: string) => sent.filter((m) => m.call?.name === name).map((m) => m.call?.input);
  const answer = async (name: string, output: object) => {
    const call = sent.findLast((m) => m.call?.name === name);
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: call?.callId, answer: { name, output } })));
  };
  return { root, render, calls, answer, onClose };
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]') ?? (() => { throw new Error('no dialog'); })();
const buttonByText = (text: string) => {
  const found = Array.from(dialog().querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.trim().includes(text));
  if (!found) throw new Error(`no button containing "${text}"`);
  return found;
};
const clickButton = (text: string) => act(() => buttonByText(text).click());
const fillInput = (labelText: string, value: string) => {
  const label = Array.from(dialog().querySelectorAll('label')).find((el) => el.querySelector('input') !== null && el.textContent?.includes(labelText));
  const input = label?.querySelector('input') as HTMLInputElement | null;
  if (!input) throw new Error(`no input for "${labelText}"`);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => { setter?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
  return input;
};
afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks(); });
test('method picker starts selected provider method and browser_code flow handles open, copy, masked paste, verifying, and cancel', async () => {
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const sub = makeSubscription();
  const sheet = renderSheet(sub);
  // Method picker renders Claude methods and starts on click
  clickButton('Claude.ai account');
  expect(sheet.calls('global.subscriptions.signIn')).toEqual([{ op: 'start', id: 'claude', methodId: 'claudeai' }]);
  const browserFlow: SubscriptionAuthFlow = {
    phase: 'waiting',
    methodId: 'claudeai',
    interaction: {
      kind: 'browser_code',
      url: 'https://claude.ai/oauth/authorize?client_id=abc',
      prompt: 'Open the sign-in page, finish signing in, then paste the one-time code below.',
      inputLabel: 'One-time code',
      secretInput: true,
    },
    message: null,
    startedAt: 1000,
    expiresAt: 301_000,
  };
  await sheet.answer('global.subscriptions.signIn', { status: 'waiting', flow: browserFlow, command: null, message: 'Waiting' });
  sheet.render({ ...sub, auth: { ...sub.auth, authFlow: browserFlow } });
  // Allowlisted URL opens with noopener,noreferrer and copies cleanly
  clickButton('Open sign-in page');
  expect(openSpy).toHaveBeenCalledWith('https://claude.ai/oauth/authorize?client_id=abc', '_blank', 'noopener,noreferrer');
  await act(async () => buttonByText('Copy link').click());
  expect(writeText).toHaveBeenCalledWith('https://claude.ai/oauth/authorize?client_id=abc');
  expect(dialog().textContent).toContain('Copied');
  // Masked code input submits and immediately clears local React state
  const codeInput = fillInput('One-time code', 'my-secret-code-123');
  expect(codeInput.type).toBe('password');
  clickButton('Complete sign-in');
  expect(codeInput.value).toBe('');
  expect(sheet.calls('global.subscriptions.signIn').at(-1)).toEqual({ op: 'submit', id: 'claude', code: 'my-secret-code-123' });
  // Verifying phase disables input & submit and shows verifying status
  const verifyingFlow: SubscriptionAuthFlow = { ...browserFlow, phase: 'verifying' };
  await sheet.answer('global.subscriptions.signIn', { status: 'verifying', flow: verifyingFlow, command: null, message: 'Verifying' });
  sheet.render({ ...sub, auth: { ...sub.auth, authFlow: verifyingFlow } });
  expect(dialog().textContent).toContain('Verifying sign-in…');
  expect(codeInput.disabled).toBe(true);
  expect(buttonByText('Verifying…').disabled).toBe(true);
  // Cancel calls op: 'cancel'
  clickButton('Cancel');
  expect(sheet.calls('global.subscriptions.signIn').at(-1)).toEqual({ op: 'cancel', id: 'claude' });
  // Active verifying flow without an interaction shows verifying spinner + Cancel footer (not MethodPicker / Close)
  const directVerifyingFlow: SubscriptionAuthFlow = { ...browserFlow, phase: 'verifying', interaction: null };
  sheet.render({ ...sub, auth: { ...sub.auth, authFlow: directVerifyingFlow } });
  expect(dialog().textContent).toContain('Verifying sign-in…');
  expect(dialog().textContent).not.toContain('Choose how Relay authenticates');
  expect(() => buttonByText('Close')).toThrow();
  clickButton('Cancel');
  expect(sheet.calls('global.subscriptions.signIn').at(-1)).toEqual({ op: 'cancel', id: 'claude' });
  // Disallowed URL blocks the Open button
  const badUrlFlow: SubscriptionAuthFlow = {
    ...browserFlow,
    phase: 'waiting',
    interaction: { ...browserFlow.interaction!, kind: 'browser_code', url: 'https://evil.example/phish', prompt: 'Open', inputLabel: 'Code', secretInput: true },
  };
  sheet.render({ ...sub, auth: { ...sub.auth, authFlow: badUrlFlow } });
  expect(dialog().querySelector('[data-slot="owner-surface"]')?.textContent).toContain('Blocked sign-in link');
  expect(dialog().innerHTML).not.toContain('evil.example');
  expect(() => buttonByText('Open sign-in page')).toThrow();
  act(() => sheet.root.unmount());
});
test('device_code flow renders select-all code, copy, polling, and 403 switch-to-API-key action', async () => {
  const writeText = vi.fn().mockRejectedValueOnce(new Error('Permission denied')).mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const deviceFlow: SubscriptionAuthFlow = {
    phase: 'waiting',
    methodId: 'device',
    interaction: {
      kind: 'device_code',
      url: 'https://auth.openai.com/codex/device',
      code: 'ZDT6-0MOOX',
      prompt: 'Open the verification link and enter this one-time code.',
      expiresAt: 900_000,
    },
    message: null,
    startedAt: 1000,
    expiresAt: 901_000,
  };
  const codex = makeSubscription({
    id: 'codex',
    label: 'Codex',
    providerKey: 'codex',
    auth: { signedIn: false, account: null, signInCommand: 'codex login --device-auth', authMethods: [], secretHints: [], authFlow: deviceFlow },
  });
  const sheet = renderSheet(codex);
  const codeEl = dialog().querySelector('code.select-all');
  expect(codeEl?.textContent).toBe('ZDT6-0MOOX');
  expect(dialog().textContent).toContain('Waiting for approval in your browser…');
  // Rejected clipboard write does not reject unhandled or falsely flip to Copied
  await act(async () => buttonByText('Copy code').click());
  expect(dialog().textContent).not.toContain('Copied');
  await act(async () => buttonByText('Copy code').click());
  expect(writeText).toHaveBeenCalledWith('ZDT6-0MOOX');
  expect(dialog().textContent).toContain('Copied');
  if (deviceFlow.interaction?.kind !== 'device_code') throw new Error('Expected device code');
  const blocked = { ...deviceFlow, interaction: { ...deviceFlow.interaction, url: 'https://evil.example/device' } };
  sheet.render({ ...codex, auth: { ...codex.auth, authFlow: blocked } });
  expect(dialog().querySelector('[data-slot="owner-surface"]')?.textContent).toContain('Blocked verification link');
  expect(dialog().innerHTML).not.toContain('evil.example');
  // 403 device-code-disabled failure offers one-click switch to OpenAI API Key
  const failedFlow: SubscriptionAuthFlow = {
    ...deviceFlow,
    phase: 'failed',
    interaction: null,
    message: 'Device code login is disabled for this ChatGPT account (403). Enable it or use an OpenAI API Key.',
  };
  sheet.render({ ...codex, auth: { ...codex.auth, authFlow: failedFlow } });
  clickButton('Switch to OpenAI API Key');
  expect(dialog().textContent).toContain('OpenAI API Key (OPENAI_API_KEY)');
  act(() => sheet.root.unmount());
});
test('SecretBox tab lists masked hints, clears secrets, clears local input on submit, and validates custom ACP env keys', async () => {
  const claude = makeSubscription({
    auth: {
      signedIn: true,
      account: { label: null, email: 'owner@example.test', plan: 'Pro' },
      signInCommand: 'claude auth login',
      authMethods: [],
      secretHints: [{ envKey: 'CLAUDE_CODE_OAUTH_TOKEN', hint: '••••1234', updatedAt: Date.UTC(2026, 11, 1) }],
      authFlow: null,
    },
  });
  const sheet = renderSheet(claude, 'secret');
  expect(dialog().textContent).toContain('CLAUDE_CODE_OAUTH_TOKEN');
  expect(dialog().textContent).toContain('••••1234');
  // Clear existing secret
  const clearBtn = dialog().querySelector<HTMLButtonElement>('button[aria-label="Clear CLAUDE_CODE_OAUTH_TOKEN"]');
  expect(clearBtn).not.toBeNull();
  act(() => clearBtn!.click());
  expect(sheet.calls('global.subscriptions.signIn')).toEqual([{ op: 'clearSecret', id: 'claude', envKey: 'CLAUDE_CODE_OAUTH_TOKEN' }]);
  await sheet.answer('global.subscriptions.signIn', { status: 'signed_in', flow: null, command: null, message: 'Cleared CLAUDE_CODE_OAUTH_TOKEN.' });
  // Rejected/unverified secret (status: 'failed', flow: null) renders error alert instead of "Credentials updated"
  fillInput('1-Year Setup Token', 'sk-ant-oat01-bad');
  clickButton('Save & verify');
  await sheet.answer('global.subscriptions.signIn', { status: 'failed', flow: null, command: null, message: 'Saved CLAUDE_CODE_OAUTH_TOKEN, but Claude Code is still not signed in.' });
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('Sign-in failed');
  const refusal = 'Saved CLAUDE_CODE_OAUTH_TOKEN, but Claude Code is still not signed in.';
  expect(dialog().textContent).not.toContain(refusal);
  clickButton('Technical details');
  expect(dialog().querySelector('[data-slot="surface-details"] pre')?.textContent).toBe(refusal);
  expect(dialog().textContent).not.toContain('Credentials updated');
  // Submit new secret and verify local input is cleared immediately
  const secretInput = fillInput('1-Year Setup Token', 'sk-ant-oat01-supersecret');
  expect(secretInput.type).toBe('password');
  clickButton('Save & verify');
  expect(secretInput.value).toBe('');
  expect(sheet.calls('global.subscriptions.signIn').at(-1)).toEqual({ op: 'setSecret', id: 'claude', envKey: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'sk-ant-oat01-supersecret' });
  await sheet.answer('global.subscriptions.signIn', { status: 'signed_in', flow: null, command: null, message: 'Saved credential.' });
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  expect(dialog().textContent).toContain('Credentials updated');
  expect(dialog().textContent).toContain('Saved credential.');
  act(() => sheet.root.unmount());
  // Custom ACP tool with no interactive methods hides SegmentedControl, validates blocked env keys, and shows command fallback
  const customAcp = makeSubscription({
    id: 'opencode',
    label: 'OpenCode',
    providerKey: 'acp',
    auth: { signedIn: false, account: null, signInCommand: 'opencode auth login', authMethods: [], secretHints: [], authFlow: null },
  });
  const acpSheet = renderSheet(customAcp);
  expect(dialog().querySelector('[aria-label="Authentication mode"]')).toBeNull();
  expect(dialog().textContent).toContain('opencode auth login');
  fillInput('Environment variable', 'LD_PRELOAD');
  fillInput('Secret value', 'some-token');
  expect(dialog().textContent).toContain('may not be set');
  expect(buttonByText('Save & verify').disabled).toBe(true);
  act(() => acpSheet.root.unmount());
});
