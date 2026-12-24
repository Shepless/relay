// Companion images: further images one release builds and pushes through the same registry as the primary image.
// A project with none sees one quiet row; each companion folds into one line until opened (one at a time, so the
// list stays short on a phone).
import { MAX_COMPANION_IMAGES, type CompanionImage, type DetectedCompanion } from '@relay-v3/contract';
import { useState } from 'react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import { Badge } from './relay/Badge';
import { Button, IconButton } from './relay/Button';
import { Field, Input, Select, Checkbox } from './relay/Form';
import { Icon } from './relay/Icon';
import { StageRow } from './PipelineStage';
import { SegmentedControl } from './relay/SegmentedControl';
import { filled } from './SettingsPanel';

type Policy = CompanionImage['publishPolicy'];
type TextKey = 'id' | 'label' | 'image';
type OptionalTextKey = 'dockerfile' | 'context' | 'target' | 'fixedTag' | 'verifyCommand';
type ListKey = 'platforms' | 'watchPaths';

const POLICIES: readonly { readonly value: Policy; readonly label: string }[] = [
  { value: 'always', label: 'Always' },
  { value: 'on_change', label: 'On change' },
  { value: 'if_missing', label: 'If missing' },
  { value: 'manual', label: 'Manual' },
];
const POLICY_LABEL = new Map(POLICIES.map((each) => [each.value, each.label]));

const BLANK: CompanionImage = { id: '', label: '', image: '', tagMode: 'release', publishPolicy: 'always' };

/**
 * `companion` without the named fields. Only optional fields and a suggestion's `source` are ever dropped, so what is
 * left is still a whole companion; the cast is the one place that is stated rather than proved.
 */
const omit = (companion: CompanionImage | DetectedCompanion, ...keys: readonly string[]): CompanionImage =>
  Object.fromEntries(Object.entries(companion).filter(([key]) => !keys.includes(key))) as CompanionImage;

/** A suggestion as a companion: what the repository found, without where it found it. */
const fromSuggestion = (suggestion: DetectedCompanion): CompanionImage => omit(suggestion, 'source');

const withText = (companion: CompanionImage, key: TextKey, text: string): CompanionImage => ({ ...companion, [key]: text });

/**
 * Blank text drops an optional field, so a cleared box reads as unset, never as an empty string the contract refuses.
 * The typed text is kept as typed (a space between words must survive the controlled box); Save trims it.
 */
const withOptionalText = (companion: CompanionImage, key: OptionalTextKey, text: string): CompanionImage =>
  filled(text) ? { ...omit(companion, key), [key]: text } : omit(companion, key);

const withList = (companion: CompanionImage, key: ListKey, list: readonly string[]): CompanionImage =>
  list.length > 0 ? { ...omit(companion, key), [key]: list } : omit(companion, key);

/** Fixed tags carry no `alsoLatest`; release tags carry no `fixedTag`. */
const withTagMode = (companion: CompanionImage, tagMode: CompanionImage['tagMode']): CompanionImage => ({ ...omit(companion, 'fixedTag', 'alsoLatest'), tagMode });

const withAlsoLatest = (companion: CompanionImage, alsoLatest: boolean): CompanionImage => (alsoLatest ? omit(companion, 'alsoLatest') : { ...companion, alsoLatest: false });

/** The engine reads watch paths as change detection for on change and if missing alike; the other policies ignore them. */
const watches = (policy: Policy): policy is keyof typeof WATCH_HINT => policy === 'on_change' || policy === 'if_missing';

const WATCH_HINT = {
  on_change: 'Comma-separated folders or globs; it ships when one changed since the last release.',
  if_missing: 'Optional comma-separated folders or globs; it also ships when one changed since the last release. Blank watches its Dockerfile and the files it copies.',
} as const;

const withPolicy = (companion: CompanionImage, publishPolicy: Policy): CompanionImage =>
  ({ ...(watches(publishPolicy) ? companion : omit(companion, 'watchPaths')), publishPolicy });

const parseList = (text: string): string[] => text.split(/[,\n]/).map((each) => each.trim()).filter((each) => each !== '');

/** A comma-separated list in one box; the typed text stays as typed (a trailing comma, a space) until the list it means changes. */
function ListInput({ value, onChange, ...rest }: { readonly value: readonly string[]; readonly onChange: (list: string[]) => void; readonly 'aria-label': string; readonly placeholder: string }) {
  const [text, setText] = useState(value.join(', '));
  const shown = parseList(text).join('\n') === value.join('\n') ? text : value.join(', ');
  return <Input code value={shown} onChange={(event) => { setText(event.currentTarget.value); onChange(parseList(event.currentTarget.value)); }} {...rest} />;
}

interface RowProps {
  readonly companion: CompanionImage;
  readonly n: number;
  readonly onChange: (companion: CompanionImage) => void;
}

function IdentityFields({ companion, n, onChange }: RowProps) {
  const text = (key: TextKey, label: string, placeholder: string) => (
    <Field label={label}><Input code={key !== 'label'} aria-label={`Companion ${n} ${label}`} placeholder={placeholder} value={companion[key]} onChange={(event) => onChange(withText(companion, key, event.currentTarget.value))} /></Field>
  );
  const path = (key: OptionalTextKey, label: string, placeholder: string) => (
    <Field label={label}><Input code aria-label={`Companion ${n} ${label}`} placeholder={placeholder} value={companion[key] ?? ''} onChange={(event) => onChange(withOptionalText(companion, key, event.currentTarget.value))} /></Field>
  );
  return (
    <>
      <div className="grid gap-2 md:grid-cols-2">{text('label', 'Label', 'Updater')}{text('id', 'ID', 'updater')}</div>
      {text('image', 'Image', 'owner/app-updater')}
      <div className="grid gap-2 md:grid-cols-2">{path('dockerfile', 'Dockerfile', 'Dockerfile')}{path('context', 'Build context', '.')}</div>
    </>
  );
}

function TagFields({ companion, n, onChange }: RowProps) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <span className="small text-muted-foreground">Tag</span>
      <SegmentedControl
        aria-label={`Companion ${n} tag mode`}
        value={companion.tagMode}
        onValueChange={(mode) => onChange(withTagMode(companion, mode === 'fixed' ? 'fixed' : 'release'))}
        items={[{ value: 'release', label: 'Release semver' }, { value: 'fixed', label: 'Fixed tag' }]}
      />
      {companion.tagMode === 'release' ? (
        <Checkbox checked={companion.alsoLatest !== false} onCheckedChange={(checked) => onChange(withAlsoLatest(companion, checked))}>Also push :latest</Checkbox>
      ) : (
        <Input code aria-label={`Companion ${n} Fixed tag`} placeholder="46.2.3" value={companion.fixedTag ?? ''} onChange={(event) => onChange(withOptionalText(companion, 'fixedTag', event.currentTarget.value))} />
      )}
    </div>
  );
}

function PolicyFields({ companion, n, onChange }: RowProps) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Field label="Publish">
        <Select aria-label={`Companion ${n} publish policy`} value={companion.publishPolicy} options={POLICIES} onValueChange={(policy) => onChange(withPolicy(companion, POLICIES.find((each) => each.value === policy)?.value ?? 'always'))} />
      </Field>
      {watches(companion.publishPolicy) && (
        <Field label="Watch paths" hint={WATCH_HINT[companion.publishPolicy]}>
          <ListInput aria-label={`Companion ${n} Watch paths`} placeholder="updater/**, shared/" value={companion.watchPaths ?? []} onChange={(list) => onChange(withList(companion, 'watchPaths', list))} />
        </Field>
      )}
    </div>
  );
}

function AdvancedFields({ companion, n, onChange }: RowProps) {
  const set = companion.target !== undefined || companion.platforms !== undefined || companion.verifyCommand !== undefined;
  return (
    <Collapsible defaultOpen={set}>
      <CollapsibleTrigger className="group/advanced flex min-h-8 items-center gap-1 rounded-sm small text-muted-foreground hover:text-foreground touch-target">
        <Icon name="chevron-right" size={14} className="transition-transform group-data-[state=open]/advanced:rotate-90" />
        Advanced
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex min-w-0 flex-col gap-2">
        <div className="grid gap-2 md:grid-cols-2">
          <Field label="Target stage"><Input code aria-label={`Companion ${n} Target stage`} placeholder="runtime" value={companion.target ?? ''} onChange={(event) => onChange(withOptionalText(companion, 'target', event.currentTarget.value))} /></Field>
          <Field label="Platforms"><ListInput aria-label={`Companion ${n} Platforms`} placeholder="linux/amd64" value={companion.platforms ?? []} onChange={(list) => onChange(withList(companion, 'platforms', list))} /></Field>
        </div>
        <Field label="Verify command" hint="Runs after the build and before anything is pushed; {{image}} is the built image.">
          <Input code aria-label={`Companion ${n} Verify command`} placeholder="docker run --rm {{image}} --version" value={companion.verifyCommand ?? ''} onChange={(event) => onChange(withOptionalText(companion, 'verifyCommand', event.currentTarget.value))} />
        </Field>
      </CollapsibleContent>
    </Collapsible>
  );
}

function CompanionRow({ companion, n, open, onOpenChange, onChange, onRemove }: RowProps & {
  readonly open: boolean; readonly onOpenChange: (open: boolean) => void; readonly onRemove: () => void;
}) {
  const name = filled(companion.label) ? companion.label.trim() : 'New companion';
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="min-w-0 rounded-md border bg-card">
      <div className="flex min-w-0 items-center gap-1 pr-1">
        <CollapsibleTrigger aria-label={`Companion ${n}: ${name}`} className="group/companion flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-3 text-left md:min-h-10">
          <Icon name="chevron-right" size={14} className="shrink-0 text-muted-foreground transition-transform group-data-[state=open]/companion:rotate-90" />
          <span className="label truncate">{name}</span>
          <span className="caption hidden min-w-0 truncate font-mono text-muted-foreground md:inline">{companion.image}</span>
          <Badge variant="outline">{POLICY_LABEL.get(companion.publishPolicy)}</Badge>
        </CollapsibleTrigger>
        <IconButton icon="trash-2" label={`Remove ${name}`} size="sm" onClick={onRemove} />
      </div>
      <CollapsibleContent className="flex min-w-0 flex-col gap-3 border-t px-3 py-3">
        <IdentityFields companion={companion} n={n} onChange={onChange} />
        <TagFields companion={companion} n={n} onChange={onChange} />
        <PolicyFields companion={companion} n={n} onChange={onChange} />
        <AdvancedFields companion={companion} n={n} onChange={onChange} />
      </CollapsibleContent>
    </Collapsible>
  );
}

interface Props {
  readonly companions: readonly CompanionImage[];
  /** What the repository's Compose file or Dockerfiles suggest; read-only until one is added. */
  readonly suggested: readonly DetectedCompanion[];
  /** Why the list cannot be saved as it stands, or null. */
  readonly problem: string | null;
  readonly onChange: (companions: readonly CompanionImage[]) => void;
}

export function PipelineCompanionsEditor({ companions, suggested, problem, onChange }: Props) {
  const [open, setOpen] = useState<number | null>(null);
  const full = companions.length >= MAX_COMPANION_IMAGES;
  const taken = new Set(companions.map((each) => each.id));
  const offers = suggested.filter((each) => !taken.has(each.id));
  const add = (companion: CompanionImage, opened: boolean) => {
    onChange([...companions, companion]);
    setOpen(opened ? companions.length : open);
  };
  const edit = (index: number, next: CompanionImage) => onChange(companions.map((each, at) => (at === index ? next : each)));
  const remove = (index: number) => {
    onChange(companions.filter((_each, at) => at !== index));
    setOpen(null);
  };
  return (
    <StageRow top>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-col">
            <span className="label">Companion images</span>
            <span className="small text-muted-foreground">Further images each release builds and pushes to the same registry.</span>
          </div>
          <Button size="sm" icon="plus" disabled={full} onClick={() => add(BLANK, true)}>Add companion</Button>
        </div>
        {!full && offers.length > 0 && (
          <div role="group" aria-label="Suggested companions" className="flex flex-wrap items-center gap-2">
            <span className="caption text-muted-foreground">Found in your repository</span>
            {offers.map((each) => (
              <Button key={each.id} size="sm" variant="ghost" icon="plus" title={each.source} onClick={() => add(fromSuggestion(each), false)}>{each.label}</Button>
            ))}
          </div>
        )}
        {companions.map((each, index) => (
          <CompanionRow key={index} companion={each} n={index + 1} open={open === index} onOpenChange={(next) => setOpen(next ? index : null)} onChange={(next) => edit(index, next)} onRemove={() => remove(index)} />
        ))}
        {problem !== null && companions.length > 0 && <p role="alert" className="small text-muted-foreground">Save is off: {problem}</p>}
      </div>
    </StageRow>
  );
}
