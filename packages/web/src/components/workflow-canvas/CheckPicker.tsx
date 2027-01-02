import { formatCheckLabel, normalizeCheckName, type ProjectCheck } from '@relay-v3/contract';
import { useState } from 'react';
import { useTransport } from '../../transport/react';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Skeleton } from '../relay/Extras';
import { Checkbox } from '../relay/Form';
import { SegmentedControl } from '../relay/SegmentedControl';
import { useRemote } from '../SettingsPanel';
import { TagInput } from '../settings/TagInput';

interface NamesProps {
  readonly picked: readonly string[];
  readonly onChange: (names: readonly string[]) => void;
}

const MODES = [{ value: 'all', label: 'All checks' }, { value: 'pick', label: 'Pick checks' }] as const;
const HINT = 'text-xs text-muted-foreground';

/** A typed name as it is saved; one the server would refuse stays as typed, so it shows as invalid. */
const savedName = (text: string): string => {
  const label = normalizeCheckName(text);
  return label.ok ? label.name ?? '' : text;
};

/** Which checks a step runs: all of them (`checkNames` left out), or those with the picked names. */
export function CheckPicker({ checkNames, projectId, onChange }: {
  readonly checkNames: readonly string[] | undefined;
  /** This Project scope: pick from its checks. Absent (Global): type the names. */
  readonly projectId: string | undefined;
  readonly onChange: (names: readonly string[]) => void;
}) {
  const picked = checkNames ?? [];
  // "Pick checks" with nothing picked saves no list, so the choice itself is held here: unpicking the last check keeps it.
  const [chose, setChose] = useState(picked.length > 0);
  const picking = chose || picked.length > 0;
  const choose = (mode: string) => {
    setChose(mode === 'pick');
    if (mode === 'all') onChange([]);
  };
  const pick = (names: readonly string[]) => {
    setChose(true); // an Undo may have brought back picks after "All checks"
    onChange(names);
  };
  return (
    <section className="flex flex-col gap-2 border-t border-hairline pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm">Checks to run</h3>
        <SegmentedControl size="sm" aria-label="Checks to run" items={MODES} value={picking ? 'pick' : 'all'} onValueChange={choose} />
      </div>
      {picking && (
        <>
          {projectId === undefined ? <TypedNames picked={picked} onChange={pick} /> : <ProjectNames projectId={projectId} picked={picked} onChange={pick} />}
          {picked.length === 0 && <p className={HINT}>Nothing picked yet, so all checks run.</p>}
        </>
      )}
    </section>
  );
}

function TypedNames({ picked, onChange }: NamesProps) {
  return (
    <>
      <TagInput
        aria-label="Check names" placeholder="static" value={picked} isInvalid={(name) => !normalizeCheckName(name).ok}
        onChange={(names) => onChange([...new Set(names.map(savedName))].filter((name) => name !== ''))}
      />
      <p className={HINT}>Type a name and press Enter. A project with no check of these names skips running checks here.</p>
    </>
  );
}

/** The project's named checks, one row per name, then any picked name none of them has. */
function ProjectNames({ projectId, picked, onChange }: NamesProps & { readonly projectId: string }) {
  const socket = useTransport();
  const tests = useRemote(() => socket.call('pipeline.tests', { op: 'get' }, projectId));
  if (tests.value === null) {
    return tests.failed !== null ? <OwnerSurface variant="inline" {...tests.failed} /> : <div role="status" aria-busy="true" aria-label="Loading checks"><Skeleton className="h-9 w-full" /></div>;
  }
  const named = new Map<string, ProjectCheck[]>();
  for (const check of tests.value.checks) {
    if (check.name !== undefined) named.set(check.name, [...(named.get(check.name) ?? []), check]);
  }
  const missing = picked.filter((name) => !named.has(name));
  const toggle = (name: string, on: boolean) => onChange(on ? [...picked, name] : picked.filter((each) => each !== name));
  return (
    <>
      {named.size === 0 && <p className={HINT}>No checks are named yet. Name them in Project Settings → Setup.</p>}
      {[...named.keys(), ...missing].map((name) => (
        <Checkbox key={name} checked={picked.includes(name)} onCheckedChange={(on) => toggle(name, on)}>
          <span className="flex min-w-0 flex-col">
            <span className="font-mono text-[13px]">{name}</span>
            <span className={`truncate ${HINT}`}>{named.get(name)?.map(formatCheckLabel).join(' · ') ?? 'No check in this project has this name'}</span>
          </span>
        </Checkbox>
      ))}
    </>
  );
}
