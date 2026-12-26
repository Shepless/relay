import type { RpcInput } from '@relay-v3/contract';
import { useEffect, useRef, useState, type FormEvent, type Ref } from 'react';
import { homeHref, navigate, projectHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { Modal } from '../ui/modal';
import { Button } from './relay/Button';
import { LocateStep, type LocateDraft } from './AddProjectStepLocate';
import { defaultChoices, ReviewStep, setupOf, startsOnboarding, type ReviewChoices } from './AddProjectStepReview';
import { BlankStep, KindStep, type BlankDraft, type ProjectKind } from './AddProjectStepStart';
import { useFolderInspection, type FolderInspection, type RepositoryInspection } from './FolderInspectionCallout';
import { useCheckTrial } from './useCheckTrial';
import { FolderPicker, joinPath } from './FolderPicker';
import { useStagedClone, type CloneState } from './useStagedClone';

type Step = 'start' | 'blank' | 'locate' | 'review';
const HOST_VIEW = { name: 'host' } as const;
const FORM = 'add-project-step';

/** The folder name `git clone` would pick for a URL: its last path segment without `.git`. */
export function folderOf(url: string): string {
  const last = url.trim().replace(/\/+$/, '').split(/[/:]/).pop() ?? '';
  return last.replace(/\.git$/, '');
}

/** A single new folder's name: not empty and not a path. */
const isFolderName = (name: string): boolean => name !== '' && !name.includes('/');

/**
 * The Add project wizard, open while the location is `#/home?add=1` so Back, reload and the switcher's link all reach
 * it; closing replaces that query away. Adding goes to the new project's Lead chat.
 */
export function AddProjectModal() {
  const location = useLocation();
  const open = location.kind === 'home' && location.params.get('add') === '1';
  return open ? <AddProject onClose={() => navigate(homeHref(), { replace: true })} /> : null;
}

/** `global.projects.add`: one at a time, its refusal said in the dialog, success leading to the project's Lead chat. */
function useAddProject(onClose: () => void) {
  const socket = useTransport();
  const [adding, setAdding] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const add = (request: RpcInput<'global.projects.add'>, onFailed?: () => void, onboard = false) => {
    setAdding(true);
    setFailure(null);
    const failed = (message: string) => {
      onFailed?.();
      setFailure(message);
      setAdding(false);
    };
    socket.call('global.projects.add', request).then(
      ({ projectId, said }) => {
        if (projectId === null) return failed(said ?? 'Relay could not add this project');
        // The query goes first so Back from the new project does not reopen this dialog.
        onClose();
        // the Lead chat starts onboarding by itself when the owner asked for it here
        navigate(projectHref(projectId, 'lead', onboard ? { onboard: '1' } : undefined));
      },
      (error: unknown) => failed(messageOf(error)),
    );
  };
  return { adding, failure, add, clearFailure: () => setFailure(null) };
}

/** The wizard's drafts, which outlive a step so going back loses nothing. */
function useDrafts(projectsDir: string | undefined) {
  const [kind, setKind] = useState<ProjectKind>('existing');
  const [blank, setBlank] = useState({ name: '', parent: null as string | null, branch: '' });
  const [locate, setLocate] = useState({ source: 'folder' as LocateDraft['source'], folder: '', url: '', cloneFolder: null as string | null, branch: '' });
  const blankDraft: BlankDraft = { ...blank, parent: blank.parent ?? projectsDir ?? '~' };
  const locateDraft: LocateDraft = { ...locate, cloneFolder: locate.cloneFolder ?? folderOf(locate.url) };
  return {
    kind,
    setKind,
    blank: blankDraft,
    changeBlank: (change: Partial<BlankDraft>) => setBlank((draft) => ({ ...draft, ...change })),
    locate: locateDraft,
    changeLocate: (change: Partial<LocateDraft>) => setLocate((draft) => ({ ...draft, ...change })),
  };
}

/** The wizard's state and what its buttons do. */
function useWizard(onClose: () => void) {
  const host = useLastReady(useView(HOST_VIEW));
  const projectsDir = host?.projectsDir;
  const drafts = useDrafts(projectsDir);
  const { kind, blank, locate } = drafts;
  const [step, setStep] = useState<Step>('start');
  const [overrides, setOverrides] = useState<Partial<ReviewChoices>>({});
  const adder = useAddProject(onClose);
  const staged = useStagedClone();
  const local = useFolderInspection(locate.folder, locate.source === 'folder' && (step === 'locate' || step === 'review'));

  const found = foundOf(locate.source, staged.state, local);
  const choices = found === null ? null : { ...defaultChoices(found), ...overrides };
  // A fresh clone has nothing installed for its checks to run with, so only a folder already on this host can be tried.
  const trial = { ...useCheckTrial(found), offered: locate.source === 'folder' };
  const cloning = staged.state.status === 'cloning';
  const canClone = projectsDir !== undefined && locate.url.trim() !== '' && isFolderName(locate.cloneFolder.trim());
  const primary = primaryOf({ step, locate, blank, canClone, cloning, adding: adder.adding, trying: trial.state.status === 'running', found, choices, inspectionFailed: local.status === 'error' });

  const go = (next: Step) => {
    adder.clearFailure();
    setOverrides({});
    setStep(next);
  };
  const clone = () => {
    const branch = locate.branch.trim();
    staged.clone({ url: locate.url.trim(), folder: locate.cloneFolder.trim(), ...(branch === '' ? {} : { branch }) }, () => go('review'));
  };
  const back = () => {
    // Backing out of a running clone stays on the step it was started from.
    staged.discard();
    if (step === 'review') go('locate');
    else if (!cloning) go('start');
  };
  const addBlank = () => {
    const branch = blank.branch.trim();
    adder.add({ op: 'init', path: joinPath(blank.parent.trim(), blank.name.trim()), ...(branch === '' ? {} : { branch }) });
  };
  const addReviewed = () => {
    if (found === null || choices === null) return;
    // A staged clone is on disk already, so it is added as a folder.
    adder.add({ op: 'folder', path: found.path, setup: setupOf(found, choices, trial.state) }, locate.source === 'clone' ? staged.release() : undefined, startsOnboarding(found, choices));
  };
  const forward: Readonly<Record<Step, () => void>> = {
    start: () => go(kind === 'blank' ? 'blank' : 'locate'),
    blank: addBlank,
    locate: () => (locate.source === 'clone' ? clone() : go('review')),
    review: addReviewed,
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!primary.disabled) forward[step]();
  };
  const editLocate = (change: Partial<LocateDraft>) => {
    if (change.source !== undefined) staged.discard();
    drafts.changeLocate(change);
  };
  const startBlank = () => {
    drafts.setKind('blank');
    go('blank');
  };

  return {
    ...drafts, step, host, projectsDir, adder, local, found, choices, trial, clone, canClone, cloneState: staged.state, primary, back, submit, editLocate, startBlank,
    change: (change: Partial<ReviewChoices>) => setOverrides((made) => ({ ...made, ...change })),
  };
}

/** The repository under review: the finished clone's, or the typed folder's. */
function foundOf(source: LocateDraft['source'], clone: CloneState, local: FolderInspection): RepositoryInspection | null {
  if (source === 'clone') return clone.status === 'cloned' ? clone.inspection : null;
  return local.status === 'found' ? local : null;
}

type Wizard = ReturnType<typeof useWizard>;

function AddProject({ onClose }: { readonly onClose: () => void }) {
  const wizard = useWizard(onClose);
  const [browsing, setBrowsing] = useState(false);
  const heading = useStepFocus(wizard.step);
  const { step, kind, blank, projectsDir, adder, primary, back } = wizard;
  return (
    <Modal
      size="dialog"
      open
      onOpenChange={(next) => !next && !adder.adding && onClose()}
      title={browsing ? 'Choose folder' : 'Add project'}
      description="Connect a repository you already have, or start a blank one"
      actions={<Progress step={step} kind={kind} />}
      footer={browsing ? undefined : <Footer step={step} adding={adder.adding} primary={primary} onBack={back} onCancel={onClose} />}
    >
      {browsing ? (
        <FolderPicker
          start={/^[/~]/.test(blank.parent) ? blank.parent : (projectsDir ?? '~')}
          projectsDir={projectsDir}
          repositories="open"
          allowCreate
          onPick={(parent) => {
            wizard.changeBlank({ parent });
            setBrowsing(false);
          }}
          onCancel={() => setBrowsing(false)}
        />
      ) : (
        <StepBody wizard={wizard} headingRef={heading} onBrowse={() => setBrowsing(true)} />
      )}
    </Modal>
  );
}

/** The current step's fields. */
function StepBody({ wizard, headingRef, onBrowse }: { readonly wizard: Wizard; readonly headingRef: Ref<HTMLHeadingElement>; readonly onBrowse: () => void }) {
  const { step, submit, local, adder, found, choices, trial } = wizard;
  if (step === 'locate') {
    return (
      <LocateStep
        headingRef={headingRef}
        formId={FORM}
        onSubmit={submit}
        draft={wizard.locate}
        onChange={wizard.editLocate}
        projectsDir={wizard.projectsDir}
        hostLoaded={wizard.host !== null}
        folderProblem={local.status === 'error' ? local : null}
        clone={wizard.cloneState}
        canClone={wizard.canClone}
        onRetry={wizard.clone}
        onStartBlank={wizard.startBlank}
      />
    );
  }
  return (
    <form id={FORM} onSubmit={submit} className="flex flex-col text-sm">
      {step === 'start' && <KindStep headingRef={headingRef} kind={wizard.kind} onKind={wizard.setKind} />}
      {step === 'blank' && <BlankStep headingRef={headingRef} draft={wizard.blank} onChange={wizard.changeBlank} onBrowse={onBrowse} />}
      {step === 'review' && (
        <ReviewStep
          headingRef={headingRef}
          name={folderOf(wizard.locate.folder)}
          review={found === null || choices === null ? null : { found, choices, trial }}
          problem={local.status === 'error' ? local.message : null}
          disabled={adder.adding}
          onChange={wizard.change}
        />
      )}
      {adder.failure !== null && <p ref={reveal} role="alert" className="m-0 px-4 pb-3 text-xs leading-[18px] text-destructive wrap-anywhere">{adder.failure}</p>}
    </form>
  );
}

/** Brings a refusal into view as it appears: the button it answers sits in the fixed footer, whatever is scrolled above. */
const reveal = (alert: HTMLElement | null): void => alert?.scrollIntoView?.({ block: 'nearest' });

/** Moves focus to the new step's heading; the first step keeps the dialog's own autofocus. */
function useStepFocus(step: Step) {
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef(step);
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    heading.current?.focus();
  }, [step]);
  return heading;
}

interface PrimaryInput {
  readonly step: Step;
  readonly locate: LocateDraft;
  readonly blank: BlankDraft;
  readonly canClone: boolean;
  readonly cloning: boolean;
  readonly adding: boolean;
  readonly trying: boolean;
  readonly found: RepositoryInspection | null;
  readonly choices: ReviewChoices | null;
  readonly inspectionFailed: boolean;
}

interface Primary {
  readonly label: string;
  readonly disabled: boolean;
}

function locatePrimary({ locate, canClone, cloning, inspectionFailed }: PrimaryInput): Primary {
  if (locate.source === 'clone') return { label: cloning ? 'Cloning…' : 'Clone & inspect', disabled: cloning || !canClone };
  return { label: 'Continue', disabled: locate.folder.trim() === '' || inspectionFailed };
}

function reviewPrimary({ adding, trying, found, choices }: PrimaryInput): Primary {
  const onboarding = found !== null && choices !== null && startsOnboarding(found, choices);
  if (adding) return { label: 'Adding…', disabled: true };
  if (trying) return { label: 'Trying checks…', disabled: true };
  return { label: onboarding ? 'Add & start onboarding' : 'Add project', disabled: found === null };
}

const PRIMARY: Readonly<Record<Step, (input: PrimaryInput) => Primary>> = {
  start: () => ({ label: 'Continue', disabled: false }),
  blank: ({ adding, blank }) => ({ label: adding ? 'Creating…' : 'Create & open Lead', disabled: adding || blank.parent.trim() === '' || !isFolderName(blank.name.trim()) }),
  locate: locatePrimary,
  review: reviewPrimary,
};

/** The footer's main button for the step: what it says and whether the step has what it needs. */
const primaryOf = (input: PrimaryInput): Primary => PRIMARY[input.step](input);

/** Where the owner is: a bar per step, filled up to this one. A blank project has two steps, an existing one three. */
function Progress({ step, kind }: { readonly step: Step; readonly kind: ProjectKind }) {
  const total = kind === 'blank' ? 2 : 3;
  const at = step === 'start' ? 1 : step === 'review' ? 3 : 2;
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden className="flex gap-1">
        {Array.from({ length: total }, (_, index) => <span key={index} className={cn('h-[3px] w-[18px] rounded-full', index < at ? 'bg-primary' : 'bg-selected')} />)}
      </span>
      <span className="text-xs whitespace-nowrap text-muted-foreground">{at} of {total}</span>
    </span>
  );
}

interface FooterProps {
  readonly step: Step;
  readonly adding: boolean;
  readonly primary: Primary;
  readonly onBack: () => void;
  readonly onCancel: () => void;
}

function Footer({ step, adding, primary, onBack, onCancel }: FooterProps) {
  return (
    <>
      {step === 'start' ? (
        <Button className="max-md:flex-1" onClick={onCancel}>Cancel</Button>
      ) : (
        <Button variant="ghost" icon="arrow-left" className="max-md:w-9 max-md:shrink-0 max-md:px-0 md:mr-auto md:-ml-3" disabled={adding} onClick={onBack}>
          <span className="max-md:sr-only">Back</span>
        </Button>
      )}
      <Button variant="primary" type="submit" form={FORM} className="min-w-0 max-md:flex-1" disabled={primary.disabled}>{primary.label}</Button>
    </>
  );
}
