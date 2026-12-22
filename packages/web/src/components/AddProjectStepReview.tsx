import type { LegacyRelay, ProjectSetupInput } from '@relay-v3/contract';
import type { ReactNode, Ref } from 'react';
import { Badge } from './relay/Badge';
import { ChoiceCards } from './relay/ChoiceCards';
import { Callout, Skeleton } from './relay/Extras';
import { Checkbox, Select, Switch } from './relay/Form';
import { FlatGroup, FlatList, FlatListRow } from './relay/Panel';
import { StepHeading } from './AddProjectStepStart';
import type { RepositoryInspection } from './FolderInspectionCallout';

type LegacyMode = NonNullable<ProjectSetupInput['legacyRelayMode']>;

/** What the owner can change on the review step. */
export interface ReviewChoices {
  readonly targetBranch: string | null;
  readonly copyEnvFiles: boolean;
  readonly architecture: boolean;
  readonly importAiDoc: boolean;
  readonly onboarding: boolean;
  readonly legacyMode: LegacyMode;
}

export function defaultChoices(found: RepositoryInspection): ReviewChoices {
  return {
    targetBranch: found.branch ?? found.branches[0] ?? null,
    copyEnvFiles: found.envFiles.length > 0,
    architecture: false,
    importAiDoc: found.aiDocFiles.length > 0,
    onboarding: false,
    legacyMode: 'modernize',
  };
}

/** Keeping `.relay/rules.md` and importing another file would be two sources of House rules, which the host refuses. */
const keepsRules = (found: RepositoryInspection, choices: ReviewChoices): boolean => choices.legacyMode === 'keep' && found.legacyRelay?.rulesFile === true;

/** A legacy repository starts onboarding by modernizing; any other when the owner ticks it. */
export const startsOnboarding = (found: RepositoryInspection, choices: ReviewChoices): boolean => (found.legacyRelay === null ? choices.onboarding : choices.legacyMode === 'modernize');

/** The reviewed choices as `global.projects.add` writes them into the new project. */
export function setupOf(found: RepositoryInspection, choices: ReviewChoices): ProjectSetupInput {
  const [aiDoc] = found.aiDocFiles;
  return {
    ...(choices.targetBranch === null ? {} : { targetBranch: choices.targetBranch }),
    ...(found.detectedChecks.length === 0 ? {} : { checks: found.detectedChecks }),
    copyEnvFiles: choices.copyEnvFiles,
    ...(aiDoc !== undefined && choices.importAiDoc && !keepsRules(found, choices) ? { importAiDoc: aiDoc } : {}),
    ...(found.legacyRelay === null ? {} : { legacyRelayMode: choices.legacyMode }),
    enableArchitecture: choices.architecture,
    startOnboarding: startsOnboarding(found, choices),
  };
}

interface ReviewStepProps {
  readonly headingRef: Ref<HTMLHeadingElement>;
  /** What to call the folder until its repository has been read. */
  readonly name: string;
  /** The repository and the choices made for it; null while it is being read or once that failed. */
  readonly review: { readonly found: RepositoryInspection; readonly choices: ReviewChoices } | null;
  /** Why the folder could not be read. */
  readonly problem: string | null;
  readonly onChange: (change: Partial<ReviewChoices>) => void;
  readonly disabled: boolean;
}

function titleOf({ name, review, problem }: ReviewStepProps): string {
  if (review !== null) return `Review ${review.found.name}`;
  return problem === null ? `Inspecting ${name}` : `Could not inspect ${name}`;
}

/** Step 3. One heading stays mounted while the folder is read, found or refused, so the focus it holds is never lost. */
export function ReviewStep(props: ReviewStepProps) {
  const { headingRef, review, problem, onChange, disabled } = props;
  return (
    <div className="flex flex-col gap-3 p-4">
      <div role="status" className="min-w-0">
        <StepHeading ref={headingRef}>{titleOf(props)}</StepHeading>
        {review !== null && <p className="m-0 mt-0.5 font-mono text-xs text-muted-foreground wrap-anywhere">{review.found.path}</p>}
      </div>
      {review !== null && <ReviewFields {...review} disabled={disabled} onChange={onChange} />}
      {review === null && problem === null && <ReviewSkeleton />}
      {review === null && problem !== null && <p role="alert" className="m-0 text-[13px] text-destructive wrap-anywhere">{problem}</p>}
    </div>
  );
}

/** Only what Relay found is listed, already filled in. */
function ReviewFields({ found, choices, disabled, onChange }: ChoiceProps) {
  return (
    <>
      {found.legacyRelay !== null && <LegacyChoice legacy={found.legacyRelay} mode={choices.legacyMode} disabled={disabled} onMode={(legacyMode) => onChange({ legacyMode })} />}
      <Detected found={found} branch={choices.targetBranch} disabled={disabled} onBranch={(targetBranch) => onChange({ targetBranch })} />
      <Settings found={found} choices={choices} disabled={disabled} onChange={onChange} />
      <OneTime found={found} choices={choices} disabled={disabled} onChange={onChange} />
    </>
  );
}

/** While the folder is being read: the shape of the review. */
function ReviewSkeleton() {
  return (
    <>
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-14 w-full" />
      <Skeleton className="h-14 w-full" />
    </>
  );
}

function Group({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <FlatGroup label={label} className="max-md:-mx-4">
      <FlatList aria-label={label}>{children}</FlatList>
    </FlatGroup>
  );
}

function ReviewRow({ title, note, control }: { readonly title: ReactNode; readonly note?: ReactNode; readonly control?: ReactNode }) {
  return (
    <FlatListRow className="flex min-h-11 items-center gap-3 px-4 py-2 before:left-4 hover:bg-transparent focus-within:bg-transparent md:px-3 md:before:left-3">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="label">{title}</span>
        {note === undefined ? null : <span className="small text-muted-foreground">{note}</span>}
      </span>
      {control}
    </FlatListRow>
  );
}

function Detected({ found, branch, disabled, onBranch }: { readonly found: RepositoryInspection; readonly branch: string | null; readonly disabled: boolean; readonly onBranch: (branch: string) => void }) {
  const checks = found.detectedChecks;
  return (
    <Group label="Detected">
      {branch === null ? null : (
        <ReviewRow title="Target branch" control={<Select size="sm" aria-label="Target branch" className="max-w-48 font-mono" disabled={disabled} value={branch} onValueChange={onBranch} options={found.branches.map((name) => ({ value: name, label: name }))} />} />
      )}
      <ReviewRow
        title={checks.length === 0 ? 'No checks detected' : `${checks.length} ${checks.length === 1 ? 'check' : 'checks'}`}
        note={checks.length === 0 ? 'You can add one in Project settings.' : (
          <>
            Relay runs these after every build.
            <span className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 font-mono text-xs">
              {checks.map((check) => (
                <span key={check.cwd} className="contents">
                  <span>{check.cwd === '.' ? 'root' : check.cwd}</span>
                  <span className="text-foreground wrap-anywhere">{check.command}</span>
                </span>
              ))}
            </span>
          </>
        )}
      />
    </Group>
  );
}

interface ChoiceProps {
  readonly found: RepositoryInspection;
  readonly choices: ReviewChoices;
  readonly disabled: boolean;
  readonly onChange: (change: Partial<ReviewChoices>) => void;
}

function Settings({ found, choices, disabled, onChange }: ChoiceProps) {
  return (
    <Group label="Settings">
      {found.envFiles.length === 0 ? null : (
        <ReviewRow
          title="Copy gitignored .env files into slice worktrees"
          note={`Found ${found.envFiles.join(', ')}`}
          control={<Switch aria-label="Copy gitignored .env files into slice worktrees" disabled={disabled} checked={choices.copyEnvFiles} onCheckedChange={(copyEnvFiles) => onChange({ copyEnvFiles })} />}
        />
      )}
      <ReviewRow
        title="Architecture map"
        note="Maps the codebase into parts. You can turn it on later."
        control={<Switch aria-label="Architecture map" disabled={disabled} checked={choices.architecture} onCheckedChange={(architecture) => onChange({ architecture })} />}
      />
    </Group>
  );
}

/** The one-time actions; a legacy repository's onboarding is decided by its `.relay/` choice instead. */
function OneTime({ found, choices, disabled, onChange }: ChoiceProps) {
  const [aiDoc] = found.aiDocFiles;
  const kept = keepsRules(found, choices);
  if (aiDoc === undefined && found.legacyRelay !== null) return null;
  return (
    <div className="flex flex-col gap-1">
      <span className="relay-overline text-muted-foreground">When you add it</span>
      {aiDoc === undefined ? null : (
        <Checkbox checked={choices.importAiDoc && !kept} disabled={disabled || kept} onCheckedChange={(importAiDoc) => onChange({ importAiDoc })}>
          <span className="flex min-w-0 flex-col py-1">
            <span className="label">Import {aiDoc} into House rules</span>
            <span className="small text-muted-foreground">{kept ? 'House rules come from .relay/rules.md.' : 'So every agent follows it.'}</span>
          </span>
        </Checkbox>
      )}
      {found.legacyRelay !== null ? null : (
        <Checkbox checked={choices.onboarding} disabled={disabled} onCheckedChange={(onboarding) => onChange({ onboarding })}>
          <span className="flex min-w-0 flex-col py-1">
            <span className="label">Start Lead with a quick project onboarding</span>
            <span className="small text-muted-foreground">Lead reads the code and drafts Living Docs.</span>
          </span>
        </Checkbox>
      )}
    </div>
  );
}

/** What the legacy folder holds, in words. */
function holdingsOf({ rulesFile, knowledgeCount, releaseFile }: LegacyRelay): string {
  const held = [
    rulesFile ? 'rules.md' : null,
    knowledgeCount > 0 ? `${knowledgeCount} knowledge ${knowledgeCount === 1 ? 'doc' : 'docs'}` : null,
    releaseFile ? 'release.json' : null,
  ].filter((item) => item !== null);
  return held.length === 0 ? '' : `It holds ${held.join(', ')}. `;
}

const LEGACY_MODES = [
  { value: 'modernize', label: 'Modernize & migrate with Lead', badge: <Badge>Recommended</Badge>, description: 'Lead turns useful rules and knowledge into House rules and Living Docs, then proposes a slice that removes .relay/.' },
  { value: 'ignore', label: 'Ignore .relay/ for now', description: "The folder stays untouched and agents don't read it." },
  { value: 'keep', label: 'Keep legacy rules & release file', description: 'Relay uses .relay/rules.md and .relay/release.json directly.' },
] as const;

function LegacyChoice({ legacy, mode, disabled, onMode }: { readonly legacy: LegacyRelay; readonly mode: LegacyMode; readonly disabled: boolean; readonly onMode: (mode: LegacyMode) => void }) {
  return (
    <div className="flex flex-col">
      <Callout tone="attention" icon="triangle-alert" title="Legacy .relay/ folder found" description={`${holdingsOf(legacy)}Legacy auto-loading is paused so old rules don't conflict with v3.`} />
      <div className="-mx-4">
        <ChoiceCards label="What to do with the legacy .relay folder" value={mode} options={LEGACY_MODES} onChoose={onMode} disabled={disabled} />
      </div>
    </div>
  );
}
