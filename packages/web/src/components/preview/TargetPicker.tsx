import type { PreviewTarget } from '@relay-v3/contract';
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

const targetLabel = (target: PreviewTarget): string => target.branch ?? `Detached · ${target.path.split('/').at(-1) ?? target.path}`;

interface TargetPickerProps {
  readonly status: Status;
  readonly busy: boolean;
  readonly control: (input: Control) => void;
  readonly size: 'sm' | 'touch';
}

/** Which branch/worktree the preview runs: picking one (re)starts the preview on it. */
export function TargetPicker({ status, busy, control, size }: TargetPickerProps) {
  const own = status.targets[0];
  const worktrees = worktreesOf(status.target, status.targets);
  const onChange = (value: string) => {
    const target = value === OWN_CHECKOUT ? null : (worktrees.find((each) => each.path === value) ?? null);
    control({ action: isLive(status.state) ? 'restart' : 'start', target });
  };
  return (
    <Select
      aria-label="Branch or worktree"
      size={size}
      disabled={busy}
      className={size === 'touch' ? 'w-full' : 'w-48'}
      value={targetKey(status)}
      onValueChange={onChange}
      options={[{ value: OWN_CHECKOUT, label: own === undefined ? 'Project checkout' : targetLabel(own) }, ...worktrees.map((each) => ({ value: each.path, label: targetLabel(each) }))]}
    />
  );
}
