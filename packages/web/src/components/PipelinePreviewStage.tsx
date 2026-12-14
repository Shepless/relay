// Pipeline stage 3, Preview: how the project's app runs for you to try. Reads the live `preview` view and saves the
// choice as a `PreviewConfig` through `preview.configure`; the running state and its link sit beside the fields.
import type { PreviewConfig, RpcOutput } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { navigate, projectHref } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { PipelineStage } from './PipelineStage';
import { Button } from './relay/Button';
import { ChoiceCards } from './relay/ChoiceCards';
import { Skeleton, TextLink } from './relay/Extras';
import { Field, Input, Switch } from './relay/Form';
import { PanelRow, SettingRow } from './relay/Panel';
import { StatusBadge } from './relay/Status';
import { dockerHint, useHostTools } from './host-tools';
import { filled, useDraft } from './SettingsPanel';

type Preview = RpcOutput<'preview.status'>;
type Kind = 'local' | 'compose' | 'url' | 'off';
type WebService = Extract<PreviewConfig, { kind: 'web-process' }>['services'][number];

interface Draft {
  readonly kind: Kind;
  readonly command: string;
  readonly composeFile: string;
  readonly primaryService: string;
  readonly url: string;
}

const DEFAULT_COMPOSE_FILE = 'docker-compose.yml';
const EXTERNAL_KEY = 'external';
const BLANK: Draft = { kind: 'off', command: '', composeFile: DEFAULT_COMPOSE_FILE, primaryService: '', url: '' };

/** Whether `service` carries nothing beyond what this form saves (`name: 'web'`, auto port, default folder/env). */
const isPlainService = (service: WebService | undefined): service is WebService =>
  service !== undefined && service.name === 'web' && service.cwd === undefined && (service.port === undefined || service.port === 'auto') && service.env === undefined;

/** The form's reading of a saved config; null for a config it must not flatten (a console, several services), which only Lead sets. */
function draftOf(config: PreviewConfig | null): Draft | null {
  if (config === null) return BLANK;
  if (config.kind === 'web-compose') return { ...BLANK, kind: 'compose', composeFile: config.composeFile, primaryService: config.primaryService ?? '' };
  if (config.kind === 'external') return { ...BLANK, kind: 'url', url: config.url ?? '' };
  if (config.kind === 'console' || config.services.length !== 1) return null;
  const [service] = config.services;
  return isPlainService(service) ? { ...BLANK, kind: 'local', command: service.command } : null;
}

/** Whether the saved config carries a Dev Bridge, which a form save must keep. */
const bridgeOf = (saved: PreviewConfig | null): boolean => saved !== null && (saved.kind === 'web-process' || saved.kind === 'web-compose') && saved.devBridge === true;

function externalOf(draft: Draft, saved: PreviewConfig | null): PreviewConfig {
  const kept = saved?.kind === 'external' ? saved : null;
  return { kind: 'external', integrationKey: kept?.integrationKey ?? EXTERNAL_KEY, ...(kept?.connectionId == null ? {} : { connectionId: kept.connectionId }), url: draft.url.trim() };
}

function composeOf(draft: Draft, devBridge: boolean): PreviewConfig {
  return { kind: 'web-compose', composeFile: draft.composeFile.trim(), ...(filled(draft.primaryService) ? { primaryService: draft.primaryService.trim() } : {}), devBridge };
}

/** The config the draft saves as; null while its fields are not filled in or it is Off (there is nothing to save). */
function configOf(draft: Draft, saved: PreviewConfig | null): PreviewConfig | null {
  const devBridge = bridgeOf(saved);
  if (draft.kind === 'local') return filled(draft.command) ? { kind: 'web-process', services: [{ name: 'web', command: draft.command.trim(), port: 'auto', entry: true }], devBridge } : null;
  if (draft.kind === 'compose') return filled(draft.composeFile) ? composeOf(draft, devBridge) : null;
  return draft.kind === 'url' && filled(draft.url) ? externalOf(draft, saved) : null;
}

const FIELDS = ['kind', 'command', 'composeFile', 'primaryService', 'url'] as const;
const sameDraft = (a: Draft, b: Draft): boolean => FIELDS.every((field) => a[field] === b[field]);

/** A saved Compose preview stays selectable so the owner can still see and edit it. */
function composeHintOf(saved: PreviewConfig | null, docker: Parameters<typeof dockerHint>[0]): string | undefined {
  return saved?.kind === 'web-compose' ? undefined : dockerHint(docker, 'Local dev server', true);
}

const HEADER = { step: 3, title: 'Preview', sub: 'How you open and try running changes.' } as const;

export function PipelinePreviewStage({ projectId }: { readonly projectId: string }) {
  const view = useView({ name: 'preview', projectId });
  const preview = useLastReady(view);
  if (preview === null) {
    return (
      <PipelineStage {...HEADER}>
        {view.status === 'error' ? <PanelRow><p role="alert" className="small text-destructive">Could not read the preview.</p></PanelRow> : <PanelRow><span role="status" className="small text-muted-foreground">Reading preview…</span><Skeleton className="h-6 w-32" /></PanelRow>}
      </PipelineStage>
    );
  }
  return <PreviewForm projectId={projectId} preview={preview} />;
}

function PreviewForm({ projectId, preview }: { readonly projectId: string; readonly preview: Preview }) {
  const socket = useTransport();
  const [override, setOverride] = useState<{ readonly of: PreviewConfig | null; readonly config: PreviewConfig | null } | null>(null);
  // what this form saved stands in until the live view catches up to it
  const saved = override !== null && override.of === preview.config ? override.config : preview.config;
  const seed = useMemo(() => draftOf(saved), [saved]);
  const [draft, setDraft] = useDraft(seed ?? BLANK);
  const [startNew, setStartNew] = useState(false);
  const composeNote = composeHintOf(saved, useHostTools().docker);
  const [state, setState] = useState<{ readonly busy: boolean; readonly error: string | null }>({ busy: false, error: null });
  if (seed === null) {
    return <PipelineStage {...HEADER}><PanelRow><small className="caption text-muted-foreground">Set by Lead as a {saved?.kind} preview</small></PanelRow></PipelineStage>;
  }
  const next = configOf(draft, saved);
  const save = () => {
    if (next === null) return;
    setState({ busy: true, error: null });
    socket.call('preview.configure', { config: next, startNew }, projectId).then(
      () => (setOverride({ of: preview.config, config: next }), setState({ busy: false, error: null })),
      (failure: unknown) => setState({ busy: false, error: `Not saved: ${messageOf(failure)}` }),
    );
  };
  return (
    <PipelineStage {...HEADER}>
      <ChoiceCards<Kind>
        label="Preview"
        layout="compact"
        value={draft.kind}
        onChoose={(kind) => setDraft({ ...draft, kind })}
        options={[
          { value: 'local', label: 'Local dev server', icon: 'monitor' },
          { value: 'compose', label: 'Docker Compose', icon: 'layers', disabled: composeNote !== undefined, hint: composeNote },
          { value: 'url', label: 'External URL', icon: 'link-2' },
          // a saved preview cannot be cleared through `preview.configure`, so Off is only a place to stay while none is set up
          { value: 'off', label: 'Off', icon: 'monitor-off', disabled: saved !== null },
        ]}
      />
      <PreviewFields draft={draft} onChange={setDraft} />
      {saved !== null && <Running preview={preview} onOpen={() => navigate(projectHref(projectId, 'preview'))} />}
      {draft.kind !== 'off' && (
        <>
          <SettingRow label="Restart preview on save" control={<Switch aria-label="Restart preview on save" checked={startNew} disabled={state.busy} onCheckedChange={setStartNew} />} />
          <PanelRow className="justify-end">
            <Button size="sm" variant="primary" loading={state.busy} disabled={next === null || sameDraft(draft, seed)} onClick={save}>Save</Button>
          </PanelRow>
        </>
      )}
      {state.error !== null && <PanelRow><p role="alert" className="small text-destructive">{state.error}</p></PanelRow>}
    </PipelineStage>
  );
}

function Running({ preview, onOpen }: { readonly preview: Preview; readonly onOpen: () => void }) {
  const running = preview.state === 'running';
  return (
    <PanelRow className="flex-wrap">
      <StatusBadge tone={running ? 'completed' : preview.state === 'failed' ? 'failed' : preview.state === 'starting' ? 'building' : 'planned'}>{preview.state === 'stopped' ? 'Stopped' : preview.state === 'starting' ? 'Starting' : running ? 'Running' : 'Failed'}</StatusBadge>
      {preview.url !== null && <a href={preview.url} target="_blank" rel="noreferrer" className="small min-w-0 truncate font-mono text-primary underline-offset-4 hover:underline">{preview.url}</a>}
      <span className="flex-1" />
      <TextLink arrow onClick={onOpen}>Open Preview</TextLink>
    </PanelRow>
  );
}

function PreviewFields({ draft, onChange }: { readonly draft: Draft; readonly onChange: (draft: Draft) => void }) {
  const field = (key: 'command' | 'composeFile' | 'primaryService' | 'url', label: string, placeholder: string) => (
    <Field label={label}><Input code aria-label={label} placeholder={placeholder} value={draft[key]} onChange={(event) => onChange({ ...draft, [key]: event.currentTarget.value })} /></Field>
  );
  if (draft.kind === 'local') return <PanelRow top><div className="min-w-0 flex-1">{field('command', 'Run command', 'npm run dev')}</div></PanelRow>;
  if (draft.kind === 'compose') return <PanelRow top><div className="grid min-w-0 flex-1 gap-2 md:grid-cols-2">{field('composeFile', 'Compose file', DEFAULT_COMPOSE_FILE)}{field('primaryService', 'Primary service', 'web')}</div></PanelRow>;
  if (draft.kind === 'url') return <PanelRow top><div className="min-w-0 flex-1">{field('url', 'Preview URL', 'https://staging.example.com')}</div></PanelRow>;
  return <PanelRow><p className="small text-muted-foreground">No preview — the Preview screen stays empty for this project.</p></PanelRow>;
}
