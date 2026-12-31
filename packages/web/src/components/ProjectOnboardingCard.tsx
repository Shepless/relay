// The first-run card above the composer of an empty Lead chat: what is ready, and one click that hands the rest to Lead.
import type { RpcOutput } from '@relay-v3/contract';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';

type Readiness = RpcOutput<'project.onboarding'>;

function ownerSetup({ ownersConfigured, hasCode }: Readiness) {
  if (ownersConfigured) return null;
  if (hasCode === false) return {
    summary: 'The Subsystem Owner List can wait until you commit code.',
    instruction: 'Defer the Subsystem Owner List until there is committed code. Leave owner setup pending.',
  };
  return {
    summary: hasCode === null
      ? 'Relay couldn’t check for code. Lead will retry before drafting the Subsystem Owner List.'
      : 'Lead will draft a Subsystem Owner List for your approval.',
    instruction: [
      'Read the Subsystem Owner List, revision and target with "project" "owners". If still unconfigured, use "draft_owners".',
      'Report scan errors. Defer owner setup on error, without committed code or with an empty draft.',
      'Otherwise, show me the exact proposed list and request my approval through "save_owners". Leave owner setup pending unless I approve and the save succeeds.',
    ].join(' '),
  };
}

/** What Lead is asked to do, for a fresh repository or one with a legacy `.relay/` folder. */
function onboardingPrompt(readiness: Readiness): string {
  const setup = ownerSetup(readiness);
  const owners = setup === null ? [] : [setup.instruction];
  if (!readiness.migrationPending) {
    return [
      'Onboard this repository into Relay.',
      '1. Audit the code: structure and stack, how it builds and tests, and how to preview it. Compare that with the saved checks and preview setup, and tell me what is missing or wrong.',
      '2. Set up how this project builds on any computer, in Project settings (the "project" tool, "setup_commands"). Never add files made for Relay.',
      '   a. Tools: if it needs anything beyond Git, Node, a browser and the AI tools (another language, an SDK, a pinned runtime), propose a slice that adds an ordinary script such as scripts/install-tools.sh. It installs into the folder named by $TOOLS_DIR without admin rights and ends by checking the tools run. Save it as Machine setup, guarded so checkouts without the script still work: [ ! -f scripts/install-tools.sh ] || bash scripts/install-tools.sh, with the folders under $TOOLS_DIR to put on PATH and the systems it supports. If the project has a Dockerfile, have it run the same script with TOOLS_DIR set to a folder in the image.',
      '   b. Dependencies: save one Workspace setup command that prepares a fresh checkout (for example npm ci, or bash scripts/setup.sh). It runs again whenever the checkout receives work from elsewhere, so it must be safe to repeat and quick when nothing changed. It sees $WORKSPACE_PATH, $PROJECT_ROOT (my main checkout, only on this computer) and $TOOLS_DIR.',
      '   c. Local files: list gitignored files a fresh checkout needs (such as .env) as Local files to copy.',
      '3. Checks: propose the commands that prove this project works, run each once with "tests_run", save the ones that pass with "project" "checks", and tell me about any that fail and why.',
      '4. Draft starter Living Docs from what the code actually does: architecture, conventions, and how to run and verify it.',
      '5. Draft project Engineering Standards as Do/Don’t pairs and ask me to approve them.',
      '6. Instant alerts: read "external_read" "webhook". If instant pull request alerts are not active, tell me the single fix needed (for example a public address, a Cloudflare Access bypass or repository admin rights) instead of trying several.',
      ...owners,
    ].join('\n');
  }
  return [
    "Migrate this repository's legacy .relay/ folder to Relay v3. Relay is not reading it at the moment.",
    '1. Audit .relay/ (the listed knowledge files and release settings) against the current code.',
    '2. Modernize and import only what is still true: knowledge into Living Docs, release steps into the release settings. Tell me what you left out and why.',
    '3. Check the saved checks and preview setup, and tell me what is missing or wrong.',
    '4. Once everything worth keeping is imported, mark the legacy folder as migrated and propose a small slice that removes .relay/. Do not delete it yourself.',
    ...owners,
  ].join('\n');
}

/** The project's readiness, read each time the chat is empty; `unread` says why the last read failed, until `retry`. */
function useReadiness(projectId: string, empty: boolean) {
  const socket = useTransport();
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [unread, setUnread] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!empty) return undefined;
    let live = true;
    setUnread(null);
    socket.call('project.onboarding', { op: 'get' }, projectId).then(
      (read) => live && setReadiness(read),
      (error: unknown) => live && setUnread(messageOf(error)),
    );
    return () => {
      live = false;
    };
  }, [socket, projectId, empty, attempt]);
  return { readiness, setReadiness, unread, retry: () => setAttempt((count) => count + 1) };
}

function useProjectName(projectId: string): string {
  const project = useLastReady(useView({ name: 'projects' }))?.projects.find((each) => each.projectId === projectId);
  return project?.summary.title || project?.path?.split('/').pop() || 'this project';
}

/**
 * The card's state for a project: read while the chat is empty, started by the button (or once by itself on arriving
 * with `?onboard=1`), and gone once started or dismissed. `deliver` sends the prompt as the owner's message.
 */
export function useProjectOnboarding(projectId: string, empty: boolean, deliver: (text: string) => Promise<void>, fail: (failure: unknown) => void) {
  const socket = useTransport();
  const location = useLocation();
  const asked = location.kind === 'project' && location.params.get('onboard') === '1';
  const name = useProjectName(projectId);
  const { readiness, setReadiness, unread, retry } = useReadiness(projectId, empty);
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<{ readonly title: string; readonly message: string } | null>(null);
  const busy = useRef(false);

  const start = async () => {
    if (busy.current || readiness === null) return;
    busy.current = true;
    setStarting(true);
    setFailure(null);
    try {
      await deliver(onboardingPrompt(readiness));
      setReadiness(null);
      // Completion records delivery of the brief. Only an approved save configures owners.
      await socket.call('project.onboarding', { op: 'complete' }, projectId).catch(fail);
    } catch (error) {
      setFailure({ title: 'Lead could not start.', message: messageOf(error) });
    } finally {
      busy.current = false;
      setStarting(false);
    }
  };

  const dismiss = () => {
    setFailure(null);
    socket.call('project.onboarding', { op: 'dismiss' }, projectId).then(setReadiness, (error: unknown) => setFailure({ title: 'Could not dismiss.', message: messageOf(error) }));
  };

  useEffect(() => {
    if (!asked || !empty || readiness === null || location.kind !== 'project') return;
    const params = new URLSearchParams(location.params);
    params.delete('onboard');
    navigate(projectHref(projectId, 'lead', Object.fromEntries(params)), { replace: true });
    if (readiness.pending) void start();
  }, [asked, empty, readiness]);

  if (empty && unread !== null) return { readiness: null, unread, retry };
  // a first send opens the chat, which reads as not empty until it has caught up: the card stays through that
  if (readiness?.pending !== true || !(empty || starting)) return null;
  return { name, readiness, starting, failure, start: () => void start(), dismiss };
}

function Failure({ title, message }: { readonly title: string; readonly message: string }) {
  return (
    <p role="alert" className="m-0 flex gap-2 text-[13px] text-destructive">
      <Icon name="circle-alert" size={14} className="mt-0.5" />
      <span className="min-w-0 wrap-anywhere">{title} <span className="text-muted-foreground">{message}</span></span>
    </p>
  );
}

function Fact({ done, label, value, className }: { readonly done: boolean; readonly label: ReactNode; readonly value: string; readonly className?: string }) {
  return (
    <li className={cn('flex min-w-0 items-center gap-1.5 whitespace-nowrap', className)}>
      <Icon name={done ? 'circle-check' : 'circle-dashed'} size={14} className={done ? 'text-success' : 'text-muted-foreground'} />
      <span className="text-muted-foreground">{label}</span>
      <span className="truncate" title={value}>{value}</span>
    </li>
  );
}

function ReadinessStrip({ readiness }: { readonly readiness: Readiness }) {
  const { branch, checksCount, worktreeEnv, livingDocsCount } = readiness;
  return (
    <ul aria-label="Setup status" className="m-0 flex list-none flex-wrap gap-x-[18px] gap-y-1.5 p-0 text-xs tabular-nums max-md:grid max-md:grid-cols-2 max-md:gap-x-3 max-md:gap-y-2">
      <Fact done={branch !== null} label="Branch" value={branch ?? 'unknown'} />
      <Fact done={checksCount > 0} label="Checks" value={checksCount > 0 ? `${checksCount} saved` : 'none yet'} />
      <Fact done={worktreeEnv} label={<>Worktree <code>.env</code></>} value={worktreeEnv ? 'on' : 'off'} />
      <Fact done={livingDocsCount > 0} label="Living Docs" value={livingDocsCount > 0 ? `${livingDocsCount} saved` : 'none yet'} />
      {readiness.migrationPending && (
        <li className="col-span-full flex items-center gap-1.5 whitespace-nowrap">
          <Icon name="triangle-alert" size={14} className="text-warning" />
          <span className="text-muted-foreground">Legacy <code>.relay/</code></span>
          <span className="text-warning">needs review</span>
        </li>
      )}
    </ul>
  );
}

const CARD = 'mx-auto mb-2.5 flex w-full flex-col gap-3 rounded-lg border border-hairline bg-card px-4 py-3.5 [max-inline-size:41rem]';

/** Nothing at all while there is nothing to onboard; a way to retry when that could not be read. */
export function ProjectOnboardingCard({ card }: { readonly card: ReturnType<typeof useProjectOnboarding> }) {
  if (card === null) return null;
  if (card.readiness === null) {
    return (
      <section aria-label="Project setup" className={CARD}>
        <Failure title="Could not read this project's setup." message={card.unread} />
        <div className="flex"><Button className="max-md:flex-1" onClick={card.retry}>Try again</Button></div>
      </section>
    );
  }
  const { name, readiness, starting, failure, start, dismiss } = card;
  return (
    <section aria-labelledby="project-onboarding" aria-busy={starting} className={CARD}>
      <div className="min-w-0">
        <h2 id="project-onboarding" className="m-0 text-sm font-semibold wrap-anywhere">Finish setting up {name}</h2>
        <p className="m-0 mt-0.5 text-[13px] text-muted-foreground">
          {readiness.migrationPending ? <>Lead reviews <code>.relay/</code>, drafts Living Docs, and proposes a slice that removes the old folder.</> : 'Lead reviews your project setup and drafts Living Docs.'}{' '}
          {ownerSetup(readiness)?.summary}
        </p>
      </div>
      <ReadinessStrip readiness={readiness} />
      {failure !== null && <Failure {...failure} />}
      <div className="flex gap-2">
        <Button variant="primary" className="max-md:flex-1" loading={starting} onClick={start}>
          {starting ? 'Starting…' : failure === null ? 'Start onboarding with Lead' : 'Try again'}
        </Button>
        <Button variant="ghost" disabled={starting} onClick={dismiss}>Dismiss</Button>
      </div>
    </section>
  );
}
