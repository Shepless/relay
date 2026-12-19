import type { PreviewTarget } from '@relay-v3/contract';
import { useMemo } from 'react';
import { useLastReady, useView } from '../../transport/react';
import { indexOf, type PlanIndex } from '../work-index';
import { Select } from '../relay/Form';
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
  /** Fill the width (the phone controls sheet) instead of the toolbar's 12rem. */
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
    <Select
      aria-label="Branch or worktree"
      size="sm"
      disabled={busy}
      className={block ? 'w-full' : 'w-48'}
      value={targetKey(status)}
      onValueChange={onChange}
      options={[{ value: OWN_CHECKOUT, label: own === undefined ? 'Project checkout' : targetLabel(own, entries) }, ...worktrees.map((each) => ({ value: each.path, label: targetLabel(each, entries) }))]}
    />
  );
}
