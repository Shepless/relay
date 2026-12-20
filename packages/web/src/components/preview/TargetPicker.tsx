import type { PreviewTarget } from '@relay-v3/contract';
import { useMemo } from 'react';
import { cn } from '../../ui/cn';
import { useLastReady, useView } from '../../transport/react';
import { indexOf, type PlanIndex } from '../work-index';
import { Select } from '../relay/Form';
import { Icon } from '../relay/Icon';
import { isLive, type Control, type Status } from './preview-state';

/** The Select's value for the project's own checkout; a branch/worktree is keyed by its folder. */
const OWN_CHECKOUT = 'own-checkout';

/** The key of the project's own checkout, for keying a page on what it shows. */
export const targetKey = (status: Status): string => status.target?.path ?? OWN_CHECKOUT;

/**
 * The project's other branches/worktrees: `targets` lists its own checkout first, which is the null target, so it is
 * left out; the running target stays listed even after its worktree is gone, so the picker never shows blank.
 */
function worktreesOf(target: PreviewTarget | null, targets: readonly PreviewTarget[]): readonly PreviewTarget[] {
  const rest = targets.slice(1);
  return target === null || rest.some((each) => each.path === target.path) ? rest : [...rest, target];
}

/** A slice's worktree reads `<milestone · number> · <title>` from the live plan, so it is named before its first commit; the branch's id may be only a prefix. */
function sliceLabel(target: PreviewTarget, entries: PlanIndex['entries']): string | null {
  const id = target.sliceId;
  if (id === undefined) return null;
  const entry = [...entries.values()].find((each) => each.slice.sliceId.startsWith(id));
  return entry === undefined ? null : `${entry.place} · ${entry.slice.title}`;
}

const targetLabel = (target: PreviewTarget, entries: PlanIndex['entries']): string =>
  sliceLabel(target, entries) ?? target.label ?? target.branch ?? `Detached · ${target.path.split('/').at(-1) ?? target.path}`;

interface TargetPickerProps {
  readonly projectId: string;
  readonly status: Status;
  readonly busy: boolean;
  readonly control: (input: Control) => void;
  /** Fill the width as a hairline row (the phone controls sheet) instead of the header pill. */
  readonly block?: boolean;
}

/** Which branch/worktree the preview runs: picking one (re)starts the preview on it. */
export function TargetPicker({ projectId, status, busy, control, block }: TargetPickerProps) {
  const plan = useLastReady(useView({ name: 'plan', projectId }));
  const { entries } = useMemo(() => indexOf(plan), [plan]);
  const own = status.targets[0];
  const worktrees = worktreesOf(status.target, status.targets);
  const onChange = (value: string) => {
    const target = value === OWN_CHECKOUT ? null : (worktrees.find((each) => each.path === value) ?? null);
    control({ action: isLive(status.state) ? 'restart' : 'start', target });
  };
  return (
    <span className={cn('relative inline-flex min-w-0 items-center', block ? 'w-full' : 'max-w-[190px] shrink-0')}>
      <Icon name="git-branch" size={14} className={cn('pointer-events-none absolute text-muted-foreground', block ? 'left-0' : 'left-2.5')} />
      <Select
        aria-label="Branch or worktree"
        size="sm"
        variant={block ? 'ghost' : 'toolbar'}
        disabled={busy}
        className={block ? 'touch-row w-full rounded-none border-b border-hairline pr-0 pl-6' : 'w-full pr-2 pl-7 text-[12.5px]'}
        value={targetKey(status)}
        onValueChange={onChange}
        options={[{ value: OWN_CHECKOUT, label: own === undefined ? 'Project checkout' : targetLabel(own, entries) }, ...worktrees.map((each) => ({ value: each.path, label: targetLabel(each, entries) }))]}
      />
    </span>
  );
}
