import { readinessLabel, toolLabel, WORKER_RUNNABLE_AI_TOOLS } from '@relay-v3/contract';
import { useState } from 'react';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Chip } from '../relay/Extras';
import { Input } from '../relay/Form';
import { StatusIcon } from '../relay/Status';
import type { Worker } from './model';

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

const AI_TOOL_NAMES: ReadonlySet<string> = new Set(WORKER_RUNNABLE_AI_TOOLS);
/** Languages a machine may simply not need: shown only once installed, so a healthy machine carries no noisy failures. */
const OPTIONAL_TOOLS: ReadonlySet<string> = new Set(['python3', 'cargo', 'openscad']);
/** The main host cannot draw a page, so its WebGL probe reports this instead of a result (see NOT_DRAWN in the server's local-host). */
const isUnchecked = (probe: { readonly ready: boolean; readonly problem?: string | undefined }): boolean => !probe.ready && probe.problem?.startsWith('not checked') === true;

/** The machine's own tools (Claude, Codex and Gemini have rows in AI accounts; Copilot has none, so the main host's strip keeps it); hovering one that is not ready says why. */
export function BaseTools({ capabilities, hideCopilot = false }: { readonly capabilities: Worker['capabilities']; readonly hideCopilot?: boolean }) {
  if (capabilities === null) return <span className="small text-muted-foreground">Tools appear once the machine connects.</span>;
  const { tools, browser, webgl } = capabilities;
  const probes = [
    ...tools.filter((tool) => !AI_TOOL_NAMES.has(tool.name) && !(hideCopilot && tool.name === 'copilot') && (tool.ready || !OPTIONAL_TOOLS.has(tool.name))),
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
