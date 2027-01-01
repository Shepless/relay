import { OwnerSurface } from './relay/OwnerSurface';
import { describeSurface, ownProblem } from '../transport/error';
import { formatSemver, parseSemver, type Semver, type RenderedSurface } from '@relay-v3/contract';
import { useState } from 'react';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { Button } from './relay/Button';
import { Input } from './relay/Form';
import { SegmentedControl } from './relay/SegmentedControl';
import type { Release } from './release-parts';

export interface VersionController {
  /** The newest shipped version, for a release that recorded no base of its own. */
  readonly latest: string | null;
  /** Some action on the release is in flight. */
  readonly busy: boolean;
  /** That action is this one. */
  readonly saving: boolean;
  readonly error: RenderedSurface | null;
  readonly onSet: (version: string) => void;
}

const BUMPS = [
  { value: 'patch', label: 'Patch', raise: ([major, minor, patch]: Semver): Semver => [major, minor, patch + 1] },
  { value: 'minor', label: 'Minor', raise: ([major, minor]: Semver): Semver => [major, minor + 1, 0] },
  { value: 'major', label: 'Major', raise: ([major]: Semver): Semver => [major + 1, 0, 0] },
] as const;

/** A typed `X.Y.Z`: refused here when it is no version, else sent as `vX.Y.Z`. */
function CustomVersion({ current, value, onChange, busy, saving, error, onSet }: Pick<VersionController, 'busy' | 'saving' | 'error' | 'onSet'> & {
  readonly current: string | null;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const [invalid, setInvalid] = useState(false);
  const refusal = invalid ? describeSurface(ownProblem('Use a version like 1.0.0 or v1.0.0.')) : error;
  const submit = () => {
    const parsed = parseSemver(value);
    if (parsed === null) return setInvalid(true);
    onSet(formatSemver(parsed));
  };
  return (
    <>
      <form className="flex min-w-0 items-center gap-2" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <Input aria-label="Custom version" size="sm" code className="w-32 min-w-0 tabular-nums" placeholder="v1.0.0" value={value} invalid={refusal !== null}
          disabled={busy} onChange={(event) => { setInvalid(false); onChange(event.target.value); }} />
        <Button type="submit" size="sm" loading={saving} disabled={busy || value.trim() === '' || value.trim() === current}>Set version</Button>
      </form>
      <Refusal surface={refusal} />
    </>
  );
}

const Refusal = ({ surface }: { readonly surface: RenderedSurface | null }) => surface && <OwnerSurface variant="inline" prefix="Version not set" surface={surface} />;

/** The notes were drafted (not by the owner) for another version, which they may still name. */
const staleNotesVersion = ({ notes, notesSource, notesVersion, version }: Release): string | null =>
  notes.trim() !== '' && notesSource !== 'owner' && notesVersion !== undefined && notesVersion !== version ? notesVersion : null;

/** Chooses an open release's version before it is published: a patch, minor or major raise of the latest one, or any `X.Y.Z`. */
export function ReleaseVersionPicker({ release, latest, busy, saving, error, onSet }: VersionController & { readonly release: Release }) {
  const phone = useMediaQuery(BELOW_MD);
  const [draft, setDraft] = useState<string | null>(null);
  const base = parseSemver(release.baseVersion ?? latest ?? '') ?? [0, 0, 0];
  const bumps = BUMPS.map((bump) => ({ ...bump, version: formatSemver(bump.raise(base)) }));
  const matched = bumps.find((bump) => bump.version === release.version)?.value;
  const selected = draft === null && matched !== undefined ? matched : 'custom';
  const notesFor = staleNotesVersion(release);
  const choose = (next: string) => {
    const bump = bumps.find(({ value }) => value === next);
    if (bump === undefined) return setDraft(release.version ?? '');
    setDraft(null);
    if (bump.version !== release.version) onSet(bump.version);
  };
  return (
    <div role="group" aria-label="Release version" className="flex min-w-0 flex-col gap-2">
      <SegmentedControl aria-label="Version bump" size={phone ? 'touch' : 'sm'} value={selected} onValueChange={choose}
        items={[...bumps.map(({ value, label }) => ({ value, label, disabled: busy })), { value: 'custom', label: 'Custom', disabled: busy }]} />
      {selected === 'custom'
        ? <CustomVersion current={release.version} value={draft ?? release.version ?? ''} onChange={setDraft} busy={busy} saving={saving} error={error} onSet={onSet} />
        : <Refusal surface={error} />}
      {notesFor !== null && <p className="small text-muted-foreground">{`The notes were drafted for ${notesFor}. Check them before you publish.`}</p>}
    </div>
  );
}
