import type { WorkflowDefinition } from '@relay-v3/contract';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select';
import { Button, IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { ActionMenu } from '../relay/Menu';
import { StatusDot, WorkTypeLabel, workTypeFromSlug } from '../relay/Status';
import type { Origin } from './WorkflowNotices';

/**
 * The bar over the canvas. On a desktop it is a single 40px strip holding On failure, workflow/origin metadata (including
 * an override's Reset to global action), and trailing Reset or Delete; on a phone the picker pill shows scope, workflow
 * title, and unsaved dot beside add step and one overflow menu.
 */

type Policy = WorkflowDefinition['onFailure'];
/** What a workflow's destructive button does: a built-in resets, a custom or project-only workflow is deleted. */
export type Removal = 'reset' | 'delete';

const KIND_LABEL: Readonly<Record<WorkflowDefinition['kind'], string>> = { delivery: 'Delivery', thinking: 'Thinking', release: 'Release' };

const POLICIES: readonly { readonly value: Policy; readonly label: string; readonly deliveryOnly: boolean }[] = [
  { value: 'repair_then_replan', label: 'Repair → Replan', deliveryOnly: true },
  { value: 'repair_only', label: 'Repair only', deliveryOnly: true },
  { value: 'pause_owner', label: 'Pause for owner', deliveryOnly: false },
];
/** Repairing and replanning are Delivery's alone. */
const allowed = (policy: (typeof POLICIES)[number], workflow: WorkflowDefinition): boolean => !policy.deliveryOnly || workflow.kind === 'delivery';

const REMOVAL_LABEL: Readonly<Record<Removal, string>> = { reset: 'Reset', delete: 'Delete' };
const stepCount = (count: number): string => `${count} ${count === 1 ? 'step' : 'steps'}`;

interface WorkflowToolbarBaseProps {
  readonly workflow: WorkflowDefinition;
  readonly onPolicy: (policy: Policy) => void;
  /** null for a workflow with no reset or delete of its own (an inherited one, or an override reset from its banner). */
  readonly removal: Removal | null;
  readonly busy: boolean;
  readonly onRemoval: () => void;
}

interface DesktopToolbarProps extends WorkflowToolbarBaseProps {
  readonly origin: Origin;
  readonly custom: boolean;
  readonly onResetOverride: () => void;
}

function DesktopOriginMeta({ workflow, origin, custom, busy, onResetOverride }: Pick<DesktopToolbarProps, 'workflow' | 'origin' | 'custom' | 'busy' | 'onResetOverride'>) {
  const count = stepCount(workflow.steps.length);
  if (origin === 'inherited') {
    return (
      <span role="status" className="inline-flex min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground">
        <Icon name="globe" size={14} className="shrink-0" />
        <span className="truncate">Inherited from global. Saving creates a project override.</span>
      </span>
    );
  }
  if (origin === 'override') {
    return (
      <section aria-label="Project override" className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <Icon name="workflow" size={14} className="shrink-0" />
        <span className="truncate tabular-nums"><span className="font-medium text-foreground">Project override</span> · {count}</span>
        <Button size="sm" variant="ghost" icon="rotate-ccw" disabled={busy} onClick={onResetOverride}>Reset to global</Button>
      </section>
    );
  }
  const source = origin === 'project' ? 'Project-only' : custom ? 'Custom' : 'Built-in';
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground tabular-nums">
      <WorkTypeLabel type={workTypeFromSlug(workflow.slug)} label={KIND_LABEL[workflow.kind]} />
      <span aria-hidden="true">·</span>
      <span className="truncate">{source} · {count}</span>
    </span>
  );
}

/** The desktop's single 40px canvas strip merging On failure, workflow/origin meta, and Reset/Delete. */
export function DesktopToolbar({ workflow, origin, custom, onPolicy, removal, busy, onRemoval, onResetOverride }: DesktopToolbarProps) {
  return (
    <div className="flex h-10 shrink-0 items-center gap-2.5 border-b border-hairline pr-3 pl-4">
      <Select value={workflow.onFailure} onValueChange={(value) => onPolicy(value as Policy)}>
        <SelectTrigger size="sm" aria-label="On failure" className="gap-1.5 rounded-full border-raised-edge bg-edge text-[13px] enabled:hover:bg-glass-edge aria-expanded:bg-glass-edge">
          <span className="text-muted-foreground">On failure</span> <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {POLICIES.map((policy) => <SelectItem key={policy.value} value={policy.value} disabled={!allowed(policy, workflow)}>{policy.label}</SelectItem>)}
        </SelectContent>
      </Select>
      <DesktopOriginMeta workflow={workflow} origin={origin} custom={custom} busy={busy} onResetOverride={onResetOverride} />
      <span className="min-w-0 flex-1" />
      {removal !== null && (
        <Button size="sm" variant={removal === 'delete' ? 'danger' : 'ghost'} icon={removal === 'delete' ? 'trash-2' : 'rotate-ccw'} disabled={busy} onClick={onRemoval}>{REMOVAL_LABEL[removal]}</Button>
      )}
    </div>
  );
}

interface PhoneToolbarProps extends WorkflowToolbarBaseProps {
  readonly origin: Origin;
  readonly scopeLabel: string;
  readonly unsaved: boolean;
  readonly onReplace: () => void;
  readonly onPick: () => void;
  readonly onAddStep: () => void;
}

const checked = (on: boolean) => (on ? <Icon name="check" size={14} className="text-primary" /> : undefined);

/**
 * The phone's 44px row: the `[Scope · Workflow ●]` picker pill, add step, and one overflow menu holding everything else.
 */
export function PhoneToolbar({ workflow, origin, scopeLabel, unsaved, onPolicy, onReplace, removal, busy, onRemoval, onPick, onAddStep }: PhoneToolbarProps) {
  return (
    <div className="flex h-11 shrink-0 items-center gap-1 border-b border-hairline pr-1 pl-4">
      <Button
        variant="toolbar"
        size="md"
        aria-haspopup="dialog"
        aria-label={`Workflow: ${workflow.title}`}
        iconRight="chevrons-up-down"
        className="h-9 min-w-0 flex-1 justify-between px-3 pointer-coarse:h-9"
        onClick={onPick}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Icon name={origin === 'global' ? 'globe' : 'folder'} size={14} className="text-muted-foreground" />
          <span className="shrink-0 font-normal text-muted-foreground">{scopeLabel}</span>
          <span aria-hidden="true" className="text-muted-foreground">·</span>
          <span className="min-w-0 truncate">{workflow.title}</span>
          {unsaved && <StatusDot tone="primary" label="Unsaved changes" />}
        </span>
      </Button>
      <IconButton icon="plus" label="Add step" size="md" onClick={onAddStep} />
      <ActionMenu
        label="Workflow actions" size="md"
        items={[
          { heading: 'On failure' },
          ...POLICIES.map((policy) => ({ id: `policy-${policy.value}`, label: policy.label, disabled: !allowed(policy, workflow), trailing: checked(policy.value === workflow.onFailure), onSelect: () => onPolicy(policy.value) })),
          'separator',
          { id: 'replace', label: 'Replace model', icon: 'arrow-right-left', onSelect: onReplace },
          ...(removal === null ? [] : [{ id: 'removal', label: REMOVAL_LABEL[removal], icon: removal === 'delete' ? 'trash-2' : 'rotate-ccw', destructive: true, disabled: busy, onSelect: onRemoval } as const]),
        ]}
      />
    </div>
  );
}
