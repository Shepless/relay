import { useEffect, useState, type ReactNode } from 'react';
import { MAIN_TARGET, type ProductService, type RunRecipe } from '../../../src/shared/contracts/product';
import { clockOf, slowOf, slowRest, startIntro, tookOf } from '../../../src/shared/runStart';
import type { Bridge } from '../bridge';
import { ActionBar, PageTitle } from '../inside';
import { BarActions, Button, Chip, Code, Disclosure, Empty, Label, StepClock, StepRows, Tabs } from '../kit';
import type { Running } from '../next/RunControl';
import { useNow } from '../ui';
import { runSaid, serviceSaid } from './model';
import { RefreshFailed, ServiceRows, StartFailed, StartStep } from './product/Failed';
import { BackupsPage, dayOf, HowPage, ServicePage, timeOf } from './product/Pages';
import { LivePreviewFrame, ProductLogs } from './product/Preview';
export { HowPage } from './product/Pages';
/**
 * App Preview (named Product until 2026-11-29, then Run): each project's running
 * product has its own place: one page (the owner, 2026-11-29), its state said once with Open in browser, Restart and
 * Start or Stop; its services; your data; how it runs. A service's live log, the backups with Restore, and how it runs
 * in full each open in place, with a way back.
 *
 * While it starts (docs/design/mockups/run-starting.html, signed off 2026-11-30): the clock and how long the last
 * start took; the steps of its start, each with its time and latest line, its services under the step that starts
 * them; past the usual time, one line on what it still waits for. A start that failed: what failed, what Lead found,
 * the last lines, and buttons that say what they do; Stop stays while it left services running.
 *
 * Whether it runs is the engine's one rule (`ProductRuns.standing`): one started outside Relay is running too
 * ("Running · started outside Relay"), with Open, Restart and Stop, never Start. Every word of a start is
 * `src/shared/runStart.ts`'s; a service's, `serviceSaid`. What was added lately is not listed here (the owner,
 * 2026-11-30): that is the Lead page's Done.
 */
export type ProductPick = { page: 'overview' } | { page: 'how' } | { page: 'backups' } | { page: 'log' } | { page: 'service'; name: string };

/** What a page of Product can do, each one request to the host, answered with how it went. */
export interface ProductActions {
  restart(): Promise<void>;
  backupNow(): Promise<void>;
  restore(id: string): Promise<void>;
  restartService(name: string): Promise<void>;
  /** "Let Lead fix it, then start again" (and, for its port, "Let Lead free the port, then start"). */
  fix?(): Promise<void>;
  /** How it runs › Save: refused with why, and which field. */
  saveRecipe?(recipe: RunRecipe): Promise<{ problem: string | null; field?: string }>;
  /** "Restart it with the new command". */
  restartNew?(): Promise<void>;
}

/** The address without its scheme: "127.0.0.1:3000". */
const hostOf = (url: string | null | undefined) => (url ?? '').replace(/^https?:\/\//, '').replace(/\/$/, '');

export type ProductTab = 'overview' | 'services' | 'backups' | 'how' | 'logs';

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 900 : false));
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const update = () => setNarrow(window.innerWidth < 900);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  return narrow;
}

/** App Preview: its one page, and the pages it opens in place (a service, the backups, how it runs, its logs). */
export function ProductPage({ bridge, project, running, services, picked, onPick, act, now: given, tab: controlledTab }: { bridge: Bridge; project: string; running: Running; services: ProductService[]; picked: ProductPick; onPick(pick: ProductPick): void; act: ProductActions; /** The time now (a test, a mock-up); else read every second while it starts. */ now?: number; /** Initial or controlled sub-tab for standalone views or tests. */ tab?: ProductTab }) {
  const narrow = useNarrow();
  const view = running.view;
  // (the start's clock: read every second while it starts, and only then)
  const ticking = useNow(running.now.state === 'starting' && given === undefined, 1000);
  const now = given ?? ticking;
  const [restarting, setRestarting] = useState(false);
  const [localTab, setLocalTab] = useState<ProductTab | null>(controlledTab ?? null);
  useEffect(() => {
    if (controlledTab) {
      setLocalTab(controlledTab);
    }
  }, [controlledTab]);
  useEffect(() => {
    if (picked.page !== 'overview') {
      setLocalTab(null);
    }
  }, [picked.page, picked.page === 'service' ? picked.name : '']);
  const doRestart = () => {
    if (restarting) {
      return;
    }
    setRestarting(true);
    void act.restart().finally(() => setRestarting(false));
  };
  if (!view) {
    return <p className="rl-muted rl-mid">Loading…</p>;
  }
  if (!view.recipe) {
    return (
      <>
        <PageTitle>App Preview</PageTitle>
        <ActionBar>
          <BarActions actions={[{ label: 'Ask Lead to set it up', primary: true, run: () => running.setup() }]} />
        </ActionBar>
        <div className="rl-mid rl-empty">
          <b>Relay doesn’t know how to run {project} yet</b>
          <p className="rl-muted">{view.problem ?? 'Lead can work out the start and stop commands, the address and where your data lives, once. After that you start and stop it here.'}</p>
        </div>
      </>
    );
  }
  const activeTab: ProductTab =
    picked.page === 'backups'
      ? 'backups'
      : picked.page === 'how'
        ? 'how'
        : picked.page === 'log'
          ? 'logs'
          : picked.page === 'service'
            ? 'services'
            : localTab ?? 'overview';
  const selectTab = (next: ProductTab) => {
    if (next === 'backups') {
      setLocalTab(null);
      onPick({ page: 'backups' });
      return;
    }
    if (next === 'how') {
      setLocalTab(null);
      onPick({ page: 'how' });
      return;
    }
    if (next === 'logs') {
      setLocalTab('logs');
      onPick({ page: 'log' });
      return;
    }
    if (next === 'overview') {
      setLocalTab(null);
      onPick({ page: 'overview' });
      return;
    }
    setLocalTab(next);
    if (picked.page !== 'overview') {
      onPick({ page: 'overview' });
    }
  };
  const tabsBar = (
    <Tabs<ProductTab>
      label="App Preview"
      value={activeTab}
      onChange={selectTab}
      tabs={[
        { id: 'overview', label: 'Overview' },
        { id: 'services', label: 'Services', n: services.length || undefined },
        { id: 'backups', label: 'Backups' },
        { id: 'how', label: 'How it runs' },
        { id: 'logs', label: 'Logs' },
      ]}
    />
  );
  const state = running.now.state;
  const on = state === 'running';
  const run = view.run;
  // (Relay's own start, step by step: shown while it starts, and after it failed)
  const start = run?.start && (state === 'starting' ? run.state === 'starting' : state === 'failed' ? !!run.start.failure : false) ? run.start : undefined;
  const failure = state === 'failed' ? start?.failure : undefined;
  // (the same word as the pill on the Project page: the one way the running state is said, `runSaid`)
  const { word, tone, note } = runSaid({ state, url: null, outside: on && run?.outside, goneAt: state === 'stopped' ? run?.goneAt : undefined });
  // (the services that went wrong: one that finished its job is not one of them, `serviceSaid`)
  const failed = services.filter((service) => serviceSaid(service).failed);
  const backups = view.backups ?? [];
  const knows = !!view.recipe.content?.length || !!view.recipe.backup;
  const pick = (name: string) => onPick({ page: 'service', name });
  // (a failed start can leave services up: Stop stays, and says how many)
  const left = services.filter((service) => service.state === 'running' || service.state === 'starting').length;
  const barAfter = (): ReactNode => {
    if (state === 'starting' && start) {
      return (
        <StepClock time={clockOf(now - start.beganAt)} more={!narrow && start.lastGoodMs ? `last start took ${tookOf(start.lastGoodMs)}` : undefined} />
      );
    }
    if (narrow) {
      return undefined;
    }
    if (failure && start) {
      return <span className="rl-muted">{failure.kind === 'port' ? dayOf(failure.at).toLowerCase() : `after ${clockOf(failure.at - start.beganAt)}`}</span>;
    }
    if (on) {
      const took = !run?.outside && run?.start?.tookMs ? ` · started in ${tookOf(run.start.tookMs)}` : '';
      return (
        <span className="k-line">
          {run?.url ? <Code>{hostOf(run.url)}</Code> : null}
          {note ? <span className="rl-muted">{note}</span> : run?.startedAt ? <span className="rl-muted">since {timeOf(run.startedAt)}{took}</span> : null}
        </span>
      );
    }
    return note ? <span className="rl-muted">{note}</span> : undefined;
  };
  if (picked.page === 'service') {
    const service = services.find((one) => one.name === picked.name);
    return (
      <>
        {tabsBar}
        <div className="k-line" style={{ marginTop: 8, marginBottom: 4 }}>
          <Button variant="quiet" size="sm" icon="arrow-left" onClick={() => selectTab('services')}>
            All services
          </Button>
        </div>
        {service ? <ServicePage bridge={bridge} project={project} service={service} running={running} act={act} /> : <p className="rl-muted rl-mid">That service is not running any more.</p>}
      </>
    );
  }
  if (picked.page === 'backups') {
    return (
      <>
        <PageTitle after={barAfter()}>{word}</PageTitle>
        {tabsBar}
        <BackupsPage project={project} running={running} act={act} embedded />
      </>
    );
  }
  if (picked.page === 'how') {
    return (
      <>
        <PageTitle after={barAfter()}>{word}</PageTitle>
        {tabsBar}
        <HowPage project={project} recipe={view.recipe} running={running} act={act} embedded />
      </>
    );
  }
  const rest = (
    <div className="run-rest">
      <Label>Your data</Label>
      <div className="k-line">
        <span className="rl-muted">{!knows ? 'Relay doesn’t know where your data is yet, so nothing is backed up.' : backups.length ? `${backups.length} ${backups.length === 1 ? 'backup' : 'backups'} kept · the last ${dayOf(backups[0].at).toLowerCase()}` : 'No backups yet. One is taken before the next piece of work reaches it.'}</span>
        <Button size="sm" onClick={() => onPick({ page: 'backups' })}>
          {knows ? 'Backups' : 'Set it up'}
        </Button>
      </div>
      <Label>How it runs</Label>
      <div className="k-line">
        <span className="rl-muted" title={view.recipe.start}>
          From your project folder, with its own start command{view.recipe.url ? `, at ${hostOf(view.recipe.url)}` : ''}. Slices appear in it as they’re added.
        </span>
        <Button size="sm" onClick={() => onPick({ page: 'how' })}>
          Details
        </Button>
      </div>
    </div>
  );
  const slow = state === 'starting' && start ? slowOf(start, services, now, run?.url ?? null) : undefined;
  const intro = state === 'starting' && start ? startIntro(project, start) : undefined;
  const address = hostOf(run?.url ?? view.recipe.url) || `${project} preview`;
  const chipTone = tone === 'work' ? 'work' : tone === 'done' ? 'done' : tone === 'bad' ? 'bad' : undefined;
  const showFrameTop = !(start && (state === 'starting' || failure));
  const barActions = (
    <ActionBar>
      <BarActions
        actions={[
          on ? { label: restarting ? 'Restarting…' : 'Restart', disabled: restarting, title: 'Stops it with its stop command, then starts it again from your project', run: doRestart } : null,
          on && run?.url ? { label: narrow ? 'Open' : 'Open in browser', primary: true, icon: 'link-external', title: narrow ? 'Open in browser' : undefined, run: () => running.open() } : null,
          on || state === 'starting' || (failure && left)
            ? {
                label: 'Stop',
                icon: 'debug-stop',
                rare: on && !!run?.url,
                title: failure ? `Stops the ${left} ${left === 1 ? 'service' : 'services'} this start left running` : 'Stops it with its stop command',
                run: () => running.stop(),
              }
            : !failure
              ? { label: 'Start', primary: true, icon: 'play', disabled: state === 'stopping', run: () => running.start(MAIN_TARGET) }
              : null,
        ]}
      />
    </ActionBar>
  );
  if (activeTab === 'services') {
    return (
      <>
        <PageTitle after={barAfter()}>{word}</PageTitle>
        {barActions}
        {tabsBar}
        <div className="k-stack" style={{ marginTop: 14 }}>
          {services.length ? (
            <div className="run-svcs run-svcs-plain">
              <ServiceRows services={services} starting={state === 'starting'} onPick={pick} />
            </div>
          ) : (
            <Empty>No services are configured or up right now.</Empty>
          )}
        </div>
      </>
    );
  }
  if (activeTab === 'logs') {
    return (
      <>
        <PageTitle after={barAfter()}>{word}</PageTitle>
        {barActions}
        {tabsBar}
        <ProductLogs bridge={bridge} />
      </>
    );
  }
  return (
    <>
      {/* (its state is the page's name, said once; beside it on desktop, where and since when, or the start's clock) */}
      <PageTitle after={barAfter()}>{word}</PageTitle>
      {barActions}
      {tabsBar}
      {narrow && (on || failure || note) ? (
        <div className="k-line" style={{ flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
          <Chip tone={chipTone}>{word}</Chip>
          {on && run?.url ? <Code>{hostOf(run.url)}</Code> : null}
          {note ? (
            <span className="rl-muted">{note}</span>
          ) : on && run?.startedAt ? (
            <span className="rl-muted">
              since {timeOf(run.startedAt)}
              {!run.outside && run.start?.tookMs ? ` · started in ${tookOf(run.start.tookMs)}` : ''}
            </span>
          ) : null}
        </div>
      ) : null}
      {intro ? (
        <p className="run-intro">
          {intro.lead}
          {intro.now ? (
            <>
              {' '}Now: <b>{intro.now}</b>.
            </>
          ) : null}
          {intro.after ? ` ${intro.after}` : ''}
        </p>
      ) : null}
      {slow ? (
        <div className="run-slow">
          <span className="rl-dot rl-dot-needs" aria-hidden="true" />
          <span>
            Slower than last time. Still waiting for <b>{slow.waitsFor}</b>
            {slowRest(slow)}
          </span>
          {slow.service ? (
            <Button variant="quiet" size="sm" onClick={() => pick(slow.service as string)}>
              {slow.service}’s output
            </Button>
          ) : null}
        </div>
      ) : null}
      {failure && start ? <StartFailed project={project} start={start} running={running} act={act} /> : null}
      {on || state === 'starting' || failure || state === 'stopping' ? null : <p className="rl-muted">Start it to try {project} as it is now, with your real data.</p>}
      {state === 'failed' && !failure && run?.reason ? (
        <section className="k-box k-box-bad">
          <h3>It did not start: {run.reason}</h3>
          <div className="k-line">
            <BarActions actions={[{ label: 'See what it printed', run: () => selectTab('logs') }]} />
          </div>
        </section>
      ) : null}
      {failed.length && on ? (
        <section className="k-box k-box-bad">
          <h3>{failed.map((service) => service.name).join(', ')} stopped</h3>
          <p className="rl-muted">The rest of the product is running. Its log says why it stopped.</p>
          <div className="k-line">
            <BarActions actions={[{ label: 'See its log', run: () => pick(failed[0].name) }]} />
          </div>
        </section>
      ) : null}
      {on && run?.start?.note && !run.outside ? <p className="rl-muted">{run.start.note}</p> : null}
      {/* (brought up to date by itself after a merge: its one quiet line, or the failure box) */}
      {on && view.refresh ? view.refresh.failure ? <RefreshFailed refresh={view.refresh} act={act} /> : <p className="rl-muted run-refreshed">{view.refresh.line}</p> : null}
      {showFrameTop ? <LivePreviewFrame address={address} up={on && !!run?.url} onOpen={run?.url ? () => running.open() : undefined} /> : null}
      {start && (state === 'starting' || failure) ? (
        <StepRows label="The start, step by step">
          {start.steps.map((step, index) => (
            <StartStep key={index} step={step} now={now} services={services} starting={state === 'starting'} onPick={pick} />
          ))}
        </StepRows>
      ) : services.length ? (
        <>
          <Label>Services</Label>
          <div className="run-svcs run-svcs-plain">
            <ServiceRows services={services} starting={false} onPick={pick} />
          </div>
        </>
      ) : null}
      {rest}
      {showFrameTop ? null : <LivePreviewFrame address={address} up={on && !!run?.url} onOpen={run?.url ? () => running.open() : undefined} />}
      <Disclosure label="More details">
        <dl className="k-kv">
          <dt>Start command</dt>
          <dd>
            <Code>{view.recipe.start}</Code>
          </dd>
          <dt>Address</dt>
          <dd>{view.recipe.url ? <Code>{view.recipe.url}</Code> : 'none'}</dd>
          <dt>After a merge</dt>
          <dd>{!view.recipe.refresh ? 'Handled automatically by Relay' : !view.recipe.refresh.length ? 'Reloads by itself' : `${view.recipe.refresh.length} ${view.recipe.refresh.length === 1 ? 'rule' : 'rules'}`}</dd>
        </dl>
      </Disclosure>
    </>
  );
}
