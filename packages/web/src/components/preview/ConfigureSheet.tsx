import { OwnerSurface } from '../relay/OwnerSurface';
import type { PreviewAdapterKind } from '@relay-v3/contract';
import { useEffect, useRef, useState } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import type { ViewValue } from '../../transport/ws';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Switch } from '../relay/Form';
import { Icon, type IconName } from '../relay/Icon';
import { Sheet } from '../relay/Templates';
import { ComposeEditor, ConsoleEditor, ExternalEditor, ProcessEditor } from './ConfigureEditors';
import { configOf, draftOf, portProblems, type Draft } from './config-form';

const SURFACES: readonly { readonly kind: PreviewAdapterKind; readonly title: string; readonly note: string; readonly icon: IconName }[] = [
  { kind: 'web-process', title: 'Web · Local Processes', note: 'Run commands in the worktree', icon: 'globe' },
  { kind: 'web-compose', title: 'Web · Docker Compose', note: 'Via relay-docker', icon: 'package' },
  { kind: 'console', title: 'Console / CLI', note: 'Worker, script or API', icon: 'terminal' },
  { kind: 'external', title: 'External Integration', note: 'An integration’s hosted page', icon: 'external-link' },
];

interface ConfigureSheetProps {
  readonly projectId: string;
  readonly status: ViewValue<'preview'>;
  readonly onClose: () => void;
}

/** How the preview runs: one of four surfaces, its own editor, and Save or Save & Restart. Mount it while open: it starts from the saved config. */
function SurfaceGrid({ kind, externalAvailable, onPick }: { readonly kind: PreviewAdapterKind; readonly externalAvailable: boolean; readonly onPick: (kind: PreviewAdapterKind) => void }) {
  return (
    <section aria-label="Surface" className="flex flex-col gap-2">
      <span className="relay-overline text-muted-foreground">Surface</span>
      <div role="radiogroup" aria-label="Surface" className="grid grid-cols-1 gap-2 md:grid-cols-2">
        {SURFACES.map((surface) => {
          const disabled = surface.kind === 'external' && !externalAvailable;
          return (
            <button
              key={surface.kind}
              type="button"
              role="radio"
              aria-checked={kind === surface.kind}
              disabled={disabled}
              title={disabled ? 'Connect an integration first' : undefined}
              onClick={() => onPick(surface.kind)}
              className={cn('flex min-w-0 items-center gap-3 rounded-lg border p-3 text-left focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50', kind === surface.kind ? 'border-primary bg-primary/10' : 'border-border')}
            >
              <Icon name={surface.icon} className="text-muted-foreground" />
              <span className="flex min-w-0 flex-col"><span className="label truncate">{surface.title}</span><span className="caption truncate text-muted-foreground">{disabled ? 'No integration connected' : surface.note}</span></span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

const EDITORS = { 'web-process': ProcessEditor, 'web-compose': ComposeEditor, console: ConsoleEditor, external: ExternalEditor } as const;

/** The chosen surface's own editor, and for the web surfaces the Dev Bridge switch under it. */
function Editor({ draft, onPatch }: { readonly draft: Draft; readonly onPatch: (patch: Partial<Draft>) => void }) {
  const Surface = EDITORS[draft.kind];
  const web = draft.kind === 'web-process' || draft.kind === 'web-compose';
  return (
    <>
      <Surface draft={draft} onPatch={onPatch} />
      {web ? (
        <div className="flex items-start gap-3">
          <Switch checked={draft.devBridge} onCheckedChange={(devBridge) => onPatch({ devBridge })} aria-label="Proxy Dev Bridge" />
          <div className="flex min-w-0 flex-col">
            <span className="label">Proxy Dev Bridge</span>
            <span className="small text-muted-foreground">Serves the preview through Relay’s proxy and injects a small dev script so Annotate can pick elements and capture route and console errors. Preview only — never in your build.</span>
          </div>
        </div>
      ) : null}
    </>
  );
}

export function ConfigureSheet({ projectId, status, onClose }: ConfigureSheetProps) {
  const socket = useTransport();
  const [draft, setDraft] = useState<Draft>(() => draftOf(status.config));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ surface: ReturnType<typeof describeSurface>; startNew: boolean } | null>(null);
  // a Save & Restart can resolve after the sheet closed; its onClose must not then close whichever sheet opened since
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const patch = (next: Partial<Draft>) => setDraft((now) => ({ ...now, ...next }));
  const built = configOf(draft);
  // the port's own message sits under its field, so the form-level line stays quiet for it
  const portBlocked = draft.kind === 'web-process' && portProblems(draft.services).some((problem) => problem !== null);
  const invalid = 'problem' in built || portBlocked;
  const save = (startNew: boolean) => {
    if (!('config' in built)) return;
    setSaving(true);
    setError(null);
    socket
      .call('preview.configure', { config: built.config, startNew }, projectId)
      .then(() => {
        if (alive.current) onClose();
      })
      .catch((failure: unknown) => {
        if (!alive.current) return;
        setError({ surface: describeSurface(failure), startNew });
        setSaving(false);
      });
  };
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      kind="form"
      title="Configure preview"
      footer={
        <>
          <Button variant="ghost" className="max-md:hidden" onClick={onClose}>Cancel</Button>
          <span className="flex-1" />
          <Button disabled={invalid || saving} onClick={() => save(false)}>Save</Button>
          <Button variant="primary" disabled={invalid || saving} onClick={() => save(true)}>Save &amp; Restart</Button>
        </>
      }
    >
      <div className="flex flex-col gap-5 p-4 md:px-6">
        <SurfaceGrid kind={draft.kind} externalAvailable={status.externalAvailable === true} onPick={(kind) => patch({ kind })} />
        <Editor draft={draft} onPatch={patch} />
        {'problem' in built && !portBlocked ? <p className="small text-muted-foreground">{built.problem}</p> : null}
        {error !== null && <OwnerSurface variant="inline" projectId={projectId} surface={error.surface} onDismiss={() => setError(null)} onRetry={invalid || saving ? undefined : () => save(error.startNew)} />}
      </div>
    </Sheet>
  );
}
