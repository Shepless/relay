import { expect, test } from 'vitest';
import {
  AUDIT_REASONS,
  HOLD_CODES,
  PROBLEM_REASONS,
  SURFACES,
  SURFACE_ACTION_KINDS,
  SURFACE_CODES,
  SURFACE_TONES,
  encodeSurfaceDetails,
  parseSurfaceDetails,
  problemToSurfaceCode,
  renderSurface,
  renderedSurfaceSchema,
  surfaceRefSchema,
  type RenderedSurface,
  type SurfaceAction,
  type SurfaceActionKind,
  type SurfaceCode,
  type SurfaceRef,
  type SurfaceTone,
} from '../index';

const BANNED_JARGON = new RegExp([
  /\b(worktrees?|reprobe[sd]?|reprobing|baselines?|cut|saved models|committed work|subsystem owners?|relay-docker|human gate|escalations?)\b/.source,
  /\b(lease|leases|dispatch|dispatched|engine)\b/.source,
  /\b(ENOENT|EACCES)\b|\bRELAY_[A-Z0-9_]+|\$\./.source,
  /[a-z]+_[a-z]+|[a-z]\.[a-z]+\(/.source,
  /(?:^|[\s"'`(])\/(?:Users|home|var|tmp|etc|opt|srv|root|usr|bin|proc|dev)(?:\/|$)/.source,
  /(?:^|[\s"'`(])\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+|[A-Za-z]:\\/.source,
  /\b[0-9a-f]{40,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|[0-9a-f]{8}-/.source,
  /\bundefined\b|\bnull\b|\[object|[\r\n]/.source,
].join('|'), 'i');

const SAMPLE_PARAMS = {
  step: 'Build',
  branch: 'main',
  version: 'v1.4.0',
  playbook: 'Release check',
  trigger: 'Nightly audit',
  model: 'Gemini 2.5 Pro',
  fallback: 'Sonnet 4.5',
  time: '3:00 PM',
  checked: 3,
  total: 8,
  attempts: 3,
  workflow: 'Default',
  file: 'notes.md',
  folder: 'docs',
  tool: 'Codex',
  waited: '5 minutes',
  host: 'remote-box',
  service: 'web',
  port: 3000,
  cause: 'Connection refused',
  image: 'app:latest',
  code: 1,
  registry: 'ghcr.io',
  images: 'app, worker',
  stepType: 'review',
  title: 'Fix login',
  cheaper: '$0.05',
  current: '$0.40',
  stopped: 2,
  used: 8,
  allowed: 4,
};

/** Each state whose wording and buttons depend on its cause, with the tone and buttons the signed-off table gives it. */
const VARIANTS: readonly { readonly ref: SurfaceRef; readonly tone: SurfaceTone; readonly kinds: readonly SurfaceActionKind[] }[] = [
  { ref: { code: 'hold.owner_requested' }, tone: 'info', kinds: ['approve', 'run_again'] },
  { ref: { code: 'hold.owner_requested', params: { failed: 0 } }, tone: 'info', kinds: ['approve', 'run_again'] },
  { ref: { code: 'hold.owner_requested', params: { failed: 2 } }, tone: 'info', kinds: ['approve', 'run_again', 'ask_lead'] },
  { ref: { code: 'playbook.failed' }, tone: 'destructive', kinds: ['ask_lead', 'run_again'] },
  { ref: { code: 'playbook.failed', params: { cause: 'auth' } }, tone: 'destructive', kinds: ['open_subscriptions', 'run_again'] },
  { ref: { code: 'playbook.failed', params: { cause: 'routing' } }, tone: 'destructive', kinds: ['open_subscriptions', 'edit_workflow', 'run_again'] },
  { ref: { code: 'chat.turn_failed' }, tone: 'destructive', kinds: ['retry'] },
  { ref: { code: 'chat.turn_failed', params: { cause: 'auth' } }, tone: 'destructive', kinds: ['open_subscriptions'] },
];

function surfaceCopyFields(ref: SurfaceRef): string[] {
  const rendered: RenderedSurface = renderSurface(ref);
  return [
    rendered.badge,
    rendered.title,
    rendered.body,
    ...(rendered.nextStep === undefined ? [] : [rendered.nextStep]),
    ...rendered.actions.map((action) => action.label),
  ];
}

test('every surface code renders a valid closed shape with plain copy and no banned jargon', () => {
  expect(SURFACE_CODES.length).toBeGreaterThanOrEqual(HOLD_CODES.length + PROBLEM_REASONS.length);

  for (const code of SURFACE_CODES) {
    const bare = renderSurface({ code });
    const filled = renderSurface({ code, params: SAMPLE_PARAMS, highlights: ['FAIL a.test.ts'], detail: 'ENOENT /Users/dev/app' });

    expect(renderedSurfaceSchema.safeParse(bare).ok, code).toBe(true);
    expect(renderedSurfaceSchema.safeParse(filled).ok, code).toBe(true);
    expect(surfaceRefSchema.safeParse({ code, params: SAMPLE_PARAMS }).ok, code).toBe(true);
    expect(SURFACE_TONES).toContain(bare.tone);
    expect(bare.highlights).toEqual([]);
    expect(bare.details).toBeNull();
    expect(filled.highlights).toEqual(['FAIL a.test.ts']);
    expect(filled.details).toBe('ENOENT /Users/dev/app');

    for (const action of filled.actions) {
      expect(SURFACE_ACTION_KINDS).toContain(action.kind);
      expect(action.label.trim().length).toBeGreaterThan(0);
    }

    for (const text of [...surfaceCopyFields({ code }), ...surfaceCopyFields({ code, params: SAMPLE_PARAMS })]) {
      expect(text, `${code}: ${text}`).not.toMatch(BANNED_JARGON);
    }
  }
});

test('states that depend on a cause offer the matching recovery in plain copy', () => {
  for (const { ref, tone, kinds } of VARIANTS) {
    const name = JSON.stringify(ref);
    const rendered = renderSurface(ref);
    const primary: readonly SurfaceAction[] = rendered.actions.filter((action) => action.primary);
    expect(surfaceRefSchema.safeParse(ref).ok, name).toBe(true);
    expect(renderedSurfaceSchema.safeParse(rendered).ok, name).toBe(true);
    expect(rendered.tone, name).toBe(tone);
    expect(rendered.actions.map((action) => action.kind), name).toEqual(kinds);
    expect(primary.map((action) => action.kind), name).toEqual([kinds[0]]);
    expect(rendered.nextStep?.includes('Lead') ?? false, name).toBe(kinds.includes('ask_lead'));
    for (const text of surfaceCopyFields(ref)) expect(text, `${name}: ${text}`).not.toMatch(BANNED_JARGON);
  }
});

test('the wording guard rejects every banned internal term, slug, path, hash, UUID, and multiline wall', () => {
  const badSamples = [
    'Delete the worktree',
    'Please reprobe images',
    'Checks failed on baseline',
    'Ready to cut a release',
    'Pick from saved models',
    'Keep committed work safe',
    'Ask the subsystem owner',
    'Check relay-docker logs',
    'Stopped at human gate',
    'Escalation limit reached',
    'step_failed_repeatedly',
    'See /Users/alice/repo/file.ts',
    'See /home/alice/repo',
    'See C:\\repo\\file.ts',
    `Commit ${'a'.repeat(40)}`,
    'ID 0b0f9d5e-2c1a-4f6e-9a7b-1c2d3e4f5a6b',
    'Line one\nLine two',
  ];
  for (const sample of badSamples) {
    expect(sample, sample).toMatch(BANNED_JARGON);
  }
});

test('all hold codes, problem reasons, and audit reasons map canonically into the closed registry', () => {
  for (const hold of HOLD_CODES) {
    expect(Object.hasOwn(SURFACES, `hold.${hold}`), `hold.${hold}`).toBe(true);
  }
  for (const reason of PROBLEM_REASONS) {
    const code: SurfaceCode = problemToSurfaceCode(reason);
    expect(Object.hasOwn(SURFACES, code), `${reason} -> ${code}`).toBe(true);
    if (AUDIT_REASONS.includes(reason as (typeof AUDIT_REASONS)[number])) {
      expect(code).toBe(`audit.${reason}`);
    }
  }
});

test('audit isolation pause names the failing model, explains Claude support, and offers model change', () => {
  const rendered = renderSurface({ code: 'audit.isolation_unavailable', params: { model: 'Gemini 2.5 Pro' } });
  expect(rendered.tone).toBe('warning');
  expect(rendered.badge).toBe('Model not supported');
  expect(rendered.title).toBe('Gemini 2.5 Pro can’t run isolated reviews');
  expect(rendered.nextStep).toContain('Claude');
  expect(rendered.actions).toEqual([
    { kind: 'change_audit_model', label: 'Change model', primary: true },
    { kind: 'resume', label: 'Resume' },
  ]);
});

test('special action policies hold across holds, approvals, previews, and A/B tests', () => {
  expect(renderSurface({ code: 'hold.stopped' }).actions).toEqual([]);
  expect(renderSurface({ code: 'abtest.failed' }).actions.map((a) => a.label)).toEqual(['Dismiss']);
  expect(renderSurface({ code: 'release.probe_failed' }).actions).toEqual([
    { kind: 'retry', label: 'Check images again', primary: true },
    { kind: 'open_project_settings', label: 'Open Connections', target: 'connections' },
  ]);
  expect(renderSurface({ code: 'preview.config_error' }).actions.map((a) => a.kind)).toEqual([
    'configure_preview',
    'ask_lead',
    'open_logs',
  ]);
  expect(renderSurface({ code: 'audit.budget', params: { checked: 2, total: 5 } }).title).toBe('Checked 2 of 5 areas');
  expect(renderSurface({ code: 'audit.schedule_retired' }).actions).toEqual([
    { kind: 'dismiss', label: 'Dismiss', primary: true },
  ]);
});

test('encodeSurfaceDetails and parseSurfaceDetails preserve backward compatibility and highlights', () => {
  expect(encodeSurfaceDetails('Checks failed')).toBe('Checks failed');
  expect(parseSurfaceDetails('Checks failed')).toEqual({ sentence: 'Checks failed', highlights: [], details: null });

  const legacy = encodeSurfaceDetails('It failed', 'exit 1\nboom');
  expect(legacy).toBe('It failed\n\nTechnical details:\nexit 1\nboom');
  expect(parseSurfaceDetails(legacy)).toEqual({ sentence: 'It failed', highlights: [], details: 'exit 1\nboom' });

  const encoded = encodeSurfaceDetails(
    'Checks failed',
    'raw\n\nHighlights:\nnot a highlight',
    ['  FAIL src/a.test.ts  ', '', 'Expected 1\nto be 2'],
  );
  expect(parseSurfaceDetails(encoded)).toEqual({
    sentence: 'Checks failed',
    highlights: ['FAIL src/a.test.ts', 'Expected 1 to be 2'],
    details: 'raw\n\nHighlights:\nnot a highlight',
  });
});

test('surfaceRefSchema rejects unknown codes and unexpected keys', () => {
  expect(surfaceRefSchema.safeParse({ code: 'hold.not_real' }).ok).toBe(false);
  expect(surfaceRefSchema.safeParse({ code: 'hold.stopped', extra: true }).ok).toBe(false);
});
