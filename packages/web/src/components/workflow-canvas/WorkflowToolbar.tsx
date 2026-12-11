import type { WorkflowDefinition } from '@relay-v3/contract';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select';
import { Button, IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { ActionMenu } from '../relay/Menu';
import { SegmentedControl } from '../relay/SegmentedControl';
import { Toolbar } from '../relay/Shell';

/**
 * The bar over the canvas. On a desktop it is the 44px `Toolbar` holding the scope, On failure, Replace model and Reset
 * or Delete; on a phone those four fold into one overflow menu beside the workflow picker and the add-step button.
 */

export type Scope = 'global' | 'project';
type Policy = WorkflowDefinition['onFailure'];
/** What a workflow's destructive button does: a built-in resets, a custom or project-only workflow is deleted. */
export type Removal = 'reset' | 'delete';

const SCOPES = [{ value: 'global', label: 'Global' }, { value: 'project', label: 'This project' }] as const;
const POLICIES: readonly { readonly value: Policy; readonly label: string; readonly deliveryOnly: boolean }[] = [
  { value: 'repair_then_replan', label: 'Repair → Replan', deliveryOnly: true },
  { value: 'repair_only', label: 'Repair only', deliveryOnly: true },
  { value: 'pause_owner', label: 'Pause for owner', deliveryOnly: false },
];
/** Repairing and replanning are Delivery's alone. */
const allowed = (policy: (typeof POLICIES)[number], workflow: WorkflowDefinition): boolean => !policy.deliveryOnly || workflow.kind === 'delivery';

interface WorkflowToolbarProps {
  readonly workflow: WorkflowDefinition;
  /** The scope on screen; null when no project is chosen, so there is nothing to switch to. */
  readonly scope: Scope | null;
  readonly onScope: (scope: Scope) => void;
  readonly onPolicy: (policy: Policy) => void;
  readonly onReplace: () => void;
  /** null for a workflow with no reset or delete of its own (an inherited one, or an override reset from its banner). */
  readonly removal: Removal | null;
  readonly busy: boolean;
  readonly onRemoval: () => void;
}

const REMOVAL_LABEL: Readonly<Record<Removal, string>> = { reset: 'Reset', delete: 'Delete' };

/** The desktop's toolbar. */
export function DesktopToolbar({ workflow, scope, onScope, onPolicy, onReplace, removal, busy, onRemoval }: WorkflowToolbarProps) {
  return (
    <Toolbar
      result={removal !== null && (
        <Button size="sm" variant={removal === 'delete' ? 'danger' : 'ghost'} icon={removal === 'delete' ? 'trash-2' : 'rotate-ccw'} disabled={busy} onClick={onRemoval}>{REMOVAL_LABEL[removal]}</Button>
      )}
    >
      {scope !== null && <SegmentedControl size="sm" aria-label="Workflow scope" items={SCOPES} value={scope} onValueChange={(next) => onScope(next === 'project' ? 'project' : 'global')} />}
      <Select value={workflow.onFailure} onValueChange={(value) => onPolicy(value as Policy)}>
        <SelectTrigger size="sm" aria-label="On failure" className="gap-1.5 text-[13px]">
          <span className="text-muted-foreground">On failure</span> <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {POLICIES.map((policy) => <SelectItem key={policy.value} value={policy.value} disabled={!allowed(policy, workflow)}>{policy.label}</SelectItem>)}
        </SelectContent>
      </Select>
      <Button size="sm" icon="arrow-right-left" onClick={onReplace}>Replace model</Button>
    </Toolbar>
  );
}

interface PhoneToolbarProps extends WorkflowToolbarProps {
  readonly onPick: () => void;
  readonly onAddStep: () => void;
}

const checked = (on: boolean) => (on ? <Icon name="check" size={14} className="text-primary" /> : undefined);

/**
 * The phone's toolbar: the workflow picker, add step, and one overflow menu holding everything else. Its own row, not
 * `Toolbar`: that one is 44px for `sm` controls and ends in a spacer, where this holds 44px touch targets and the picker
 * takes all the width the two buttons leave.
 */
export function PhoneToolbar({ workflow, scope, onScope, onPolicy, onReplace, removal, busy, onRemoval, onPick, onAddStep }: PhoneToolbarProps) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-1">
      <Button size="touch" iconRight="chevrons-up-down" aria-label={`Workflow: ${workflow.title}`} className="min-w-0 flex-1 justify-between" onClick={onPick}>
        <span className="truncate">{workflow.title}</span>
      </Button>
      <IconButton icon="plus" label="Add step" size="touch" onClick={onAddStep} />
      <ActionMenu
        label="Workflow actions" size="touch"
        items={[
          ...(scope === null ? [] : [
            { heading: 'Scope' },
            ...SCOPES.map((each) => ({ id: `scope-${each.value}`, label: each.label, trailing: checked(each.value === scope), onSelect: () => onScope(each.value) })),
          ]),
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
