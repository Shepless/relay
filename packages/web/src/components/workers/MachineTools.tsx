import { AI_TOOL_LABELS, readinessLabel, toolLabel } from '@relay-v3/contract';
import { useState } from 'react';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Chip } from '../relay/Extras';
import { Input } from '../relay/Form';
import { StatusIcon } from '../relay/Status';
import type { Worker } from './model';
import { SectionLabel } from './SectionLabel';

/** The owner's own labels for a machine, which a project's `requires` is matched against; each add or remove saves the whole list. */
export function MachineLabels({ labels, onSave }: { readonly labels: readonly string[]; readonly onSave: (labels: string[]) => void }) {
  const [draft, setDraft] = useState('');
  const add = (): void => {
    const label = draft.trim().toLowerCase();
    if (label === '') return;
    setDraft('');
    if (!labels.includes(label)) onSave([...labels, label]);
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="small text-muted-foreground">Machine labels</span>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {labels.map((label) => <Chip key={label} onRemove={() => onSave(labels.filter((each) => each !== label))} removeLabel={`Remove label ${label}`}>{label}</Chip>)}
        <form className="flex min-w-0 items-center gap-1.5" onSubmit={(event) => { event.preventDefault(); add(); }}>
          <Input aria-label="New machine label" maxLength={64} placeholder="e.g. xcode-16" className="w-40 max-md:text-base" value={draft} onChange={(event) => setDraft(event.target.value)} />
          <Button size="sm" variant="ghost" icon="plus" type="submit" disabled={draft.trim() === ''}>Add label</Button>
        </form>
      </div>
    </div>
  );
}

/** Every AI tool: each has its own place under AI accounts, so none is repeated in the base tools. */
const AI_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(AI_TOOL_LABELS));
/** Languages a machine may simply not need: shown only once installed, so a healthy machine carries no noisy failures. */
const OPTIONAL_TOOLS: ReadonlySet<string> = new Set(['python3', 'cargo', 'openscad']);
/** The main host cannot draw a page, so its WebGL probe reports this instead of a result (see NOT_DRAWN in the server's local-host). */
const isUnchecked = (probe: { readonly ready: boolean; readonly problem?: string | undefined }): boolean => !probe.ready && probe.problem?.startsWith('not checked') === true;

/** The machine's own tools, without the AI tools (those have their own section); hovering one that is not ready says why. */
export function BaseTools({ capabilities }: { readonly capabilities: Worker['capabilities'] }) {
  if (capabilities === null) return <span className="small text-muted-foreground">Tools appear once the machine connects.</span>;
  const { tools, browser, webgl } = capabilities;
  const probes = [
    ...tools.filter((tool) => !AI_TOOL_NAMES.has(tool.name) && (tool.ready || !OPTIONAL_TOOLS.has(tool.name))),
    { name: 'browser', version: undefined, ...browser },
    ...(isUnchecked(webgl) ? [] : [{ name: 'webgl', version: undefined, ...webgl }]),
  ];
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="small text-muted-foreground">Tools</span>
      <div className="flex min-w-0 flex-wrap gap-1.5">
        {probes.map((probe) => {
          const wrong = readinessLabel(probe);
          return (
            <span key={probe.name} title={probe.ready ? undefined : probe.problem} className={cn('inline-flex h-6 max-w-full items-center gap-1.5 rounded-sm border px-2 text-xs', probe.ready ? 'border-hairline bg-secondary' : 'border-destructive/30 bg-destructive/5')}>
              <StatusIcon tone={probe.ready ? 'completed' : 'failed'} size={14} />
              <span className="truncate font-medium">{toolLabel(probe.name)}{wrong === null ? '' : ` · ${wrong}`}</span>
              {probe.version !== undefined && <span className="text-muted-foreground tabular-nums">{probe.version}</span>}
            </span>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The safety box row's word, tone and plain reason. A machine with no capabilities yet (Main during its first scan, a
 * worker that has not connected) has not checked; a worker too old to report it says so rather than leaving the owner guessing.
 */
function safetyBoxState(capabilities: Worker['capabilities']) {
  if (capabilities === null) return { word: 'Not checked yet', tone: 'planned', why: 'Shown once the machine connects and finishes checking its tools.' } as const;
  const { sandbox } = capabilities;
  if (sandbox === undefined) return { word: 'Not reported', tone: 'planned', why: 'This worker has not reported its safety box status. Updating it to the latest Relay will.' } as const;
  if (sandbox.level === 'available') return { word: 'Ready', tone: 'completed', why: sandbox.note } as const;
  return { word: 'Unavailable', tone: 'failed', why: sandbox.problem } as const;
}

/** Whether this machine can enforce the safety box for jobs, with the plain reason when it only partly can, cannot, or has not said. */
export function SafetyBox({ capabilities }: { readonly capabilities: Worker['capabilities'] }) {
  const { word, tone, why } = safetyBoxState(capabilities);
  return (
    <section aria-label="Safety box" className="flex min-w-0 flex-col gap-1.5">
      <SectionLabel>Safety box</SectionLabel>
      <div className="flex min-w-0 items-center gap-1.5 small">
        <StatusIcon tone={tone} size={14} />
        <span className="font-medium">{word}</span>
      </div>
      {why !== undefined && <p className="small wrap-anywhere text-muted-foreground">{why}</p>}
    </section>
  );
}
