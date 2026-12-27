import type { InspectedEnvironment, LegacyRelay, ProjectCheck, ProjectSetupInput } from '@relay-v3/contract';
import type { ReactNode, Ref } from 'react';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { ChoiceCards } from './relay/ChoiceCards';
import { Callout, Skeleton } from './relay/Extras';
import { Checkbox, Select, Switch } from './relay/Form';
import { FlatGroup, FlatList, FlatListRow } from './relay/Panel';
import { StepHeading } from './AddProjectStepStart';
import type { RepositoryInspection } from './FolderInspectionCallout';
import type { CheckTrialRun, CheckTrialState } from './useCheckTrial';

type LegacyMode = NonNullable<ProjectSetupInput['legacyRelayMode']>;

/** What the owner can change on the review step. */
export interface ReviewChoices {
  readonly targetBranch: string | null;
  readonly copyEnvFiles: boolean;
  readonly architecture: boolean;
  readonly importAiDoc: boolean;
  readonly onboarding: boolean;
  readonly legacyMode: LegacyMode;
  /** Turn on the checks that have not passed a try too. */
  readonly keepUnpassed: boolean;
}

/** The try of the detected checks; `offered` when this repository's can be run at all. */
type ReviewTrial = CheckTrialRun & { readonly offered: boolean };

export function defaultChoices(found: RepositoryInspection): ReviewChoices {
  return {
    targetBranch: found.branch ?? found.branches[0] ?? null,
    copyEnvFiles: found.envFiles.length > 0,
    architecture: false,
    importAiDoc: found.aiDocFiles.length > 0,
    onboarding: false,
    legacyMode: 'modernize',
    keepUnpassed: false,
  };
}

/** Keeping `.relay/rules.md` and importing another file would be two sources of House rules, which the host refuses. */
const keepsRules = (found: RepositoryInspection, choices: ReviewChoices): boolean => choices.legacyMode === 'keep' && found.legacyRelay?.rulesFile === true;

/** A legacy repository starts onboarding by modernizing; any other when the owner ticks it. */
export const startsOnboarding = (found: RepositoryInspection, choices: ReviewChoices): boolean => (found.legacyRelay === null ? choices.onboarding : choices.legacyMode === 'modernize');

const sameCheck = (a: ProjectCheck, b: ProjectCheck): boolean => a.cwd === b.cwd && a.command === b.command;

/** How `check` ended its try, or undefined while there is no answer. */
const outcomeOf = (trial: CheckTrialState, check: ProjectCheck) => (trial.status === 'done' ? trial.trials.find((each) => sameCheck(each, check))?.outcome : undefined);

/** A repository with an environment file brings its own tools, so its checks cannot be tried before they are prepared and none is dropped. */
const bringsEnvironment = (found: RepositoryInspection): boolean => found.environment !== undefined;

/** The reviewed choices as `global.projects.add` writes them into the new project. */
export function setupOf(found: RepositoryInspection, choices: ReviewChoices, trial: CheckTrialState): ProjectSetupInput {
  const checks = found.detectedChecks.filter((check) => choices.keepUnpassed || bringsEnvironment(found) || outcomeOf(trial, check) === 'passed');
  const [aiDoc] = found.aiDocFiles;
  return {
    ...(choices.targetBranch === null ? {} : { targetBranch: choices.targetBranch }),
    ...(found.detectedChecks.length === 0 ? {} : { checks }),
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
  readonly review: { readonly found: RepositoryInspection; readonly choices: ReviewChoices; readonly trial: ReviewTrial } | null;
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
function ReviewFields({ found, choices, trial, disabled, onChange }: ChoiceProps & { readonly trial: ReviewTrial }) {
  return (
    <>
      {found.legacyRelay !== null && <LegacyChoice legacy={found.legacyRelay} mode={choices.legacyMode} disabled={disabled} onMode={(legacyMode) => onChange({ legacyMode })} />}
      <Detected found={found} choices={choices} trial={trial} disabled={disabled} onChange={onChange} />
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

const OUTCOME_NOTES = { passed: 'Passes', failed: 'Fails today', did_not_run: 'Could not run here', timed_out: 'Too slow to try' } as const;

/** Which of the detected checks adding the project turns on, and why not the others. */
function checksNote(trial: ReviewTrial, unpassed: number, keepUnpassed: boolean, environment: InspectedEnvironment | undefined): string {
  if (environment?.status === 'invalid') return 'All of them are turned on. They cannot be tried until the environment file is fixed.';
  if (environment !== undefined) return 'All of them are turned on. They are not tried until the tools this project sets up are ready.';
  if (trial.state.status === 'running') return 'Trying each one once.';
  if (unpassed === 0) return 'Relay runs these after every build.';
  if (keepUnpassed) return 'All of them are turned on. One that fails blocks every build.';
  return `${trial.offered ? '' : 'A fresh clone has nothing installed to try them with. '}Only checks that pass a try are turned on; add the others in Project settings.`;
}

const NOT_TRIED = 'Not tried yet';

function CheckList({ found, trial }: { readonly found: RepositoryInspection; readonly trial: CheckTrialState }) {
  return (
    <span className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 font-mono text-xs">
      {found.detectedChecks.map((check) => {
        const outcome = outcomeOf(trial, check);
        const note = outcome !== undefined ? OUTCOME_NOTES[outcome] : trial.status === 'running' ? null : bringsEnvironment(found) ? NOT_TRIED : 'Not tried';
        return (
          <span key={`${check.cwd}\n${check.command}`} className="contents">
            <span>{check.cwd === '.' ? 'root' : check.cwd}</span>
            <span className="text-foreground wrap-anywhere">
              {check.command}
              {note === null ? null : <span className={outcome === 'failed' ? 'ml-2 text-destructive' : 'ml-2 text-muted-foreground'}>{note}</span>}
            </span>
          </span>
        );
      })}
    </span>
  );
}

/** Running a repository's scripts is the owner's call: what it does is said beside the button that starts it. */
function TryChecks({ path, trial, disabled }: { readonly path: string; readonly trial: ReviewTrial; readonly disabled: boolean }) {
  const { state, run, skip } = trial;
  const running = state.status === 'running';
  return (
    <ReviewRow
      title="Try these checks"
      note={
        <>
          <span className="block wrap-anywhere">Runs this repository's own scripts on the host, directly in {path}. They can change files there, so only run code you trust.</span>
          {state.status === 'unavailable' ? <span role="alert" className="block text-destructive wrap-anywhere">{state.message}</span> : null}
        </>
      }
      control={<Button size="sm" className="shrink-0" disabled={disabled} onClick={running ? skip : run}>{running ? 'Skip' : state.status === 'idle' ? 'Run checks' : 'Run again'}</Button>}
    />
  );
}

const OS_NAMES = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' } as const;

/** Where the project runs and which script prepares its tools, or why its environment file cannot be used. */
function EnvironmentRow({ environment }: { readonly environment: InspectedEnvironment }) {
  if (environment.status === 'invalid') return <ReviewRow title="Environment file has a problem" note={<span role="alert" className="text-destructive wrap-anywhere">{environment.reason}</span>} />;
  const arch = environment.arch?.length ? ` (${environment.arch.join(', ')})` : '';
  return (
    <ReviewRow
      title="Brings its own environment"
      note={
        <>
          <span className="block">Runs on {environment.os.map((os) => OS_NAMES[os]).join(', ')}{arch}</span>
          <span className="block wrap-anywhere">{environment.setup === undefined ? 'No setup script.' : `Setup script: ${environment.setup}`}</span>
        </>
      }
    />
  );
}

function Detected({ found, choices, trial, disabled, onChange }: ChoiceProps & { readonly trial: ReviewTrial }) {
  const checks = found.detectedChecks;
  const branch = choices.targetBranch;
  const unpassed = checks.filter((check) => outcomeOf(trial.state, check) !== 'passed').length;
  return (
    <Group label="Detected">
      {branch === null ? null : (
        <ReviewRow title="Target branch" control={<Select size="sm" aria-label="Target branch" className="max-w-48 font-mono" disabled={disabled} value={branch} onValueChange={(targetBranch) => onChange({ targetBranch })} options={found.branches.map((name) => ({ value: name, label: name }))} />} />
      )}
      <ReviewRow
        title={checks.length === 0 ? 'No checks detected' : `${checks.length} ${checks.length === 1 ? 'check' : 'checks'}`}
        note={checks.length === 0 ? 'You can add one in Project settings.' : (
          <>
            {checksNote(trial, unpassed, choices.keepUnpassed, found.environment)}
            <CheckList found={found} trial={trial.state} />
          </>
        )}
      />
      {found.environment === undefined ? null : <EnvironmentRow environment={found.environment} />}
      {checks.length > 0 && trial.offered && !bringsEnvironment(found) ? <TryChecks path={found.path} trial={trial} disabled={disabled} /> : null}
      {unpassed > 0 && !bringsEnvironment(found) && trial.state.status !== 'running' ? (
        <ReviewRow
          title="Turn on checks that have not passed"
          control={<Switch aria-label="Turn on checks that have not passed" disabled={disabled} checked={choices.keepUnpassed} onCheckedChange={(keepUnpassed) => onChange({ keepUnpassed })} />}
        />
      ) : null}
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
