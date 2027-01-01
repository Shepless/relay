// Delivery → Preview: how the project's app runs for you to try. Reads the live `preview` view and saves the
// choice as a `PreviewConfig` through `preview.configure` (typed fields via the tab's Save bar); the running state sits in the header.
import { OwnerSurface } from './relay/OwnerSurface';
import type { PreviewConfig, RpcOutput, RenderedSurface } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { navigate, projectHref } from '../layouts/nav';
import { describeSurface } from '../transport/error';
import { RpcFailure } from '../transport/rpc';
import { useLastReady, useTransport, useView } from '../transport/react';
import { ConnectionStatus } from './McpCard';
import { Button } from './relay/Button';
import { Skeleton, TextLink } from './relay/Extras';
import { Input, Switch } from './relay/Form';
import { EmptyState } from './relay/Panel';
import { dockerHint, useHostTools } from './host-tools';
import { SegmentedControl } from './relay/SegmentedControl';
import { filled, useDraft } from './SettingsPanel';
import { SettingGroup } from './settings/SettingGroup';
import { SettingRow } from './settings/SettingRow';
import { useReportSection, type ReportSection } from './settings/useSaveSections';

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

export function PipelinePreviewStage({ projectId, report }: { readonly projectId: string; readonly report: ReportSection }) {
  const [attempt, setAttempt] = useState(0);
  return <PreviewStageBody key={attempt} projectId={projectId} report={report} onRetry={() => setAttempt((count) => count + 1)} />;
}

function PreviewStageBody({ projectId, report, onRetry }: { readonly projectId: string; readonly report: ReportSection; readonly onRetry: () => void }) {
  const view = useView({ name: 'preview', projectId });
  const preview = useLastReady(view);
  if (preview === null) {
    return (
      <SettingGroup title="Preview">
        {view.status === 'error' ? (
          <EmptyState
            size="panel"
            tone="error"
            icon="circle-alert"
            description="Could not read the preview."
            action={<Button size="sm" icon="rotate-cw" onClick={onRetry}>Try again</Button>}
          />
        ) : (
          <div role="status" aria-busy="true" aria-label="Loading preview" className="flex min-w-0 items-center gap-3 py-2.5">
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <Skeleton className="h-3 w-2/5" />
              <Skeleton className="h-2.5 w-3/5" />
            </div>
            <Skeleton className="h-7 w-20 rounded-sm" />
          </div>
        )}
      </SettingGroup>
    );
  }
  return <PreviewForm projectId={projectId} preview={preview} report={report} />;
}

/** Saves the preview config; resolves to what the Save bar shows on failure. A restart that fails after the settings were stored still counts as saved. */
function usePreviewSave(projectId: string, next: PreviewConfig | null, startNew: boolean, onStored: (config: PreviewConfig) => void) {
  const socket = useTransport();
  const [error, setError] = useState<RenderedSurface | null>(null);
  const save = async (): Promise<RenderedSurface | null> => {
    if (next === null) return null;
    setError(null);
    try {
      await socket.call('preview.configure', { config: next, startNew }, projectId);
      onStored(next);
      return null;
    } catch (failure: unknown) {
      const surface = describeSurface(failure);
      // the settings are saved before the restart, so a failed restart is not a failed save
      const restartOnly = failure instanceof RpcFailure && failure.problem?.reason === 'preview_restart_failed';
      if (restartOnly) onStored(next);
      setError(restartOnly ? surface : null);
      return restartOnly ? null : surface;
    }
  };
  return { error, save };
}

function PreviewForm({ projectId, preview, report }: { readonly projectId: string; readonly preview: Preview; readonly report: ReportSection }) {
  const [override, setOverride] = useState<{ readonly of: PreviewConfig | null; readonly config: PreviewConfig | null } | null>(null);
  // what this form saved stands in until the live view catches up to it
  const saved = override !== null && override.of === preview.config ? override.config : preview.config;
  const seed = useMemo(() => draftOf(saved), [saved]);
  const [draft, setDraft] = useDraft(seed ?? BLANK);
  const [startNew, setStartNew] = useState(false);
  const composeNote = composeHintOf(saved, useHostTools().docker);
  const urlNote = preview.externalAvailable === true ? undefined : 'No integration connected';
  const next = configOf(draft, saved);
  const changed = seed !== null && !sameDraft(draft, seed);
  const { error, save } = usePreviewSave(projectId, next, startNew, (config) => setOverride({ of: preview.config, config }));
  useReportSection(report, 'Preview', changed, next === null, save, () => seed !== null && setDraft(seed));
  if (seed === null) {
    return <SettingGroup title="Preview"><SettingRow label={`Set by Lead as a ${saved?.kind} preview`} /></SettingGroup>;
  }
  return (
    <SettingGroup title="Preview" dirty={changed} actions={saved !== null ? <RunningStatus preview={preview} /> : null}>
      <PreviewTypeRow kind={draft.kind} locked={saved !== null} composeNote={composeNote} urlNote={urlNote} onChange={(kind) => setDraft({ ...draft, kind })} />
      <PreviewFields draft={draft} onChange={setDraft} />
      {draft.kind !== 'off' && (
        <SettingRow label="Restart on save">
          <Switch aria-label="Restart preview on save" checked={startNew} onCheckedChange={setStartNew} />
        </SettingRow>
      )}
      <PreviewLink projectId={projectId} url={saved === null ? null : preview.url} />
      {error !== null && <OwnerSurface variant="inline" className="my-2.5" surface={error} />}
    </SettingGroup>
  );
}

function PreviewTypeRow({ kind, locked, composeNote, urlNote, onChange }: {
  readonly kind: Kind; readonly locked: boolean; readonly composeNote: string | undefined; readonly urlNote: string | undefined; readonly onChange: (kind: Kind) => void;
}) {
  const notes = [composeNote === undefined ? null : `Compose: ${composeNote}`, urlNote === undefined ? null : `URL: ${urlNote}`].filter((each) => each !== null);
  return (
    <SettingRow label="Type" hint={notes.length > 0 ? notes.join(' · ') : undefined}>
      <SegmentedControl size="sm" aria-label="Preview type" value={kind} onValueChange={(next) => isKind(next) && onChange(next)} items={[
        { value: 'local', label: 'Local' },
        { value: 'compose', label: 'Compose', disabled: composeNote !== undefined },
        { value: 'url', label: 'URL', disabled: urlNote !== undefined },
        // a saved preview cannot be cleared through `preview.configure`, so Off is only a place to stay while none is set up
        { value: 'off', label: 'Off', disabled: locked },
      ]} />
    </SettingRow>
  );
}

function PreviewLink({ projectId, url }: { readonly projectId: string; readonly url: string | null }) {
  if (url === null) return null;
  return (
    <SettingRow label={<a href={url} target="_blank" rel="noreferrer" className="font-mono text-[13px] font-normal text-primary underline-offset-4 hover:underline">{url}</a>}>
      <TextLink arrow onClick={() => navigate(projectHref(projectId, 'preview'))}>Open Preview</TextLink>
    </SettingRow>
  );
}

const isKind = (value: string): value is Kind => value === 'local' || value === 'compose' || value === 'url' || value === 'off';

function RunningStatus({ preview }: { readonly preview: Preview }) {
  const tone = preview.state === 'running' ? 'completed' : preview.state === 'failed' ? 'failed' : preview.state === 'starting' ? 'building' : 'planned';
  const label = preview.state === 'stopped' ? 'Stopped' : preview.state === 'starting' ? 'Starting' : preview.state === 'running' ? 'Running' : 'Failed';
  return <ConnectionStatus tone={tone} label={label} />;
}

function PreviewFields({ draft, onChange }: { readonly draft: Draft; readonly onChange: (draft: Draft) => void }) {
  const field = (key: 'command' | 'composeFile' | 'primaryService' | 'url', label: string, placeholder: string) => (
    <SettingRow label={label}><Input code aria-label={label} placeholder={placeholder} className="w-full md:w-72" value={draft[key]} onChange={(event) => onChange({ ...draft, [key]: event.currentTarget.value })} /></SettingRow>
  );
  if (draft.kind === 'local') return field('command', 'Run command', 'npm run dev');
  if (draft.kind === 'compose') return <>{field('composeFile', 'Compose file', DEFAULT_COMPOSE_FILE)}{field('primaryService', 'Primary service', 'web')}</>;
  if (draft.kind === 'url') return field('url', 'Preview URL', 'https://staging.example.com');
  return <SettingRow label="No preview" hint="The Preview screen stays empty for this project" />;
}
