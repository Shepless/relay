import { useEffect, useState } from 'react';
import { ActionBar, PageTitle } from '../inside';
import { hostAdapter } from '../hostAdapter';
import { Button, Field, FoundList, FoundRow, Label, Segmented, Spinner, StepClock, StepMark, StepRow, StepRows, StepSub, said } from '../kit';
import { clockSaid, countsSaid, foundOf, LOOK_NAME, lookLine, provingSteps, stepTime } from '../../../src/shared/adding';
import type { AddingAction, AddingView } from '../../../src/shared/contracts/adding';
import type { Baseline } from '../../../src/shared/contracts/core';
import { checkingSaid } from '../../../src/shared/core';

/** What the adding screen asks the engine to do (`host.adding.act`). */
export type AddingAct = (action: AddingAction, input?: { start?: string; stop?: string; url?: string; command?: string }) => unknown;

const CANCEL_TITLE = (name: string) => `Takes ${name} off Relay’s list; nothing in the folder changed`;

/**
 * Adding an existing project (the owner, 2026-11-30, docs/design/mockups/add-project.html), in place of the Project
 * page until it is added: Relay looking (step 2), what it found (step 3), proving it can be built (step 4) and, when
 * its tests fail, what Lead found (step 6). Step 5 is the Project page with Relay's note. Every word is the shared
 * rules' (src/shared/adding.ts); this only draws them.
 */
export function AddingPage({ view, baseline, now: given, act }: { view: AddingView; baseline: Baseline | null | undefined; /** A fixed time (a test, a mock-up). */ now?: number; act: AddingAct }) {
  const now = useTick(given, view.stage === 'looking' || view.stage === 'proving');
  if (view.stage === 'looking') {
    return <Looking view={view} now={now} act={act} />;
  }
  if (view.stage === 'found') {
    return <Found view={view} act={act} />;
  }
  if (view.stage === 'failed') {
    return <Failed view={view} baseline={baseline} now={now} act={act} />;
  }
  return <Proving view={view} baseline={baseline} now={now} />;
}

/** The time now, read every second while something on the page is under way: its clock and its step times count up. */
function useTick(given: number | undefined, running: boolean): number {
  const [now, setNow] = useState(() => given ?? Date.now());
  useEffect(() => {
    if (given !== undefined || !running) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [given, running]);
  return given ?? now;
}

function Looking({ view, now, act }: { view: AddingView; now: number; act: AddingAct }) {
  return (
    <>
      <PageTitle after={<StepClock time={clockSaid(view.startedAt, now)} more="looking · reads only" />}>{`Adding ${view.name}`}</PageTitle>
      <ActionBar>
        <Button variant="quiet" title={CANCEL_TITLE(view.name)} onClick={() => act('cancel')}>
          Cancel
        </Button>
      </ActionBar>
      <p className="run-intro">
        Relay is looking at <span className="add-path">{view.root}</span>. It only reads: nothing is written in the folder. Then it shows what it found, for you to check.
      </p>
      <StepRows label="What Relay looks at">
        {view.rows.map((row) => (
          <StepRow key={row.id} state={row.state} name={row.id === 'tools' ? `The AI tools on ${hostAdapter().platformLabel}` : LOOK_NAME[row.id]} time={row.state === 'done' ? stepTime(row.ms) : row.state === 'now' && row.since ? stepTime(now - row.since, true) : ''}>
            {row.state === 'done' ? <StepSub text={lookLine(row, view.look)} /> : row.state === 'now' ? <StepSub line={row.reading} wait={lookLine(row, view.look)} /> : null}
          </StepRow>
        ))}
      </StepRows>
    </>
  );
}

function Found({ view, act }: { view: AddingView; act: AddingAct }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ start: view.run?.start ?? '', stop: view.run?.stop ?? '', url: view.run?.url ?? '' });
  const [editingTest, setEditingTest] = useState(false);
  const [testDraft, setTestDraft] = useState(view.look.test?.command ?? '');
  const [submitting, setSubmitting] = useState<'add' | 'cancel' | null>(null);
  const items = foundOf(view);
  const run = view.run;
  const edit = () => (setDraft({ start: run?.start ?? '', stop: run?.stop ?? '', url: run?.url ?? '' }), setEditing(true));
  const editTest = () => (setTestDraft(view.look.test?.command ?? ''), setEditingTest(true));
  const save = async () => {
    const answer = (await act('run-save', draft)) as { ok?: boolean; value?: { problem: string | null } } | undefined;
    if (!answer || (answer.ok !== false && !answer.value?.problem)) {
      setEditing(false);
    }
  };
  const clearRun = async () => {
    const answer = (await act('run-save', { start: '', stop: '', url: '' })) as { ok?: boolean; value?: { problem: string | null } } | undefined;
    if (!answer || (answer.ok !== false && !answer.value?.problem)) {
      setEditing(false);
    }
  };
  const saveTest = async () => {
    const answer = (await act('test-save', { command: testDraft.trim() })) as { ok?: boolean; value?: { problem: string | null } } | undefined;
    if (!answer || (answer.ok !== false && !answer.value?.problem)) {
      setEditingTest(false);
    }
  };
  const submit = async (kind: 'add' | 'cancel') => {
    if (submitting) {
      return;
    }
    setSubmitting(kind);
    try {
      await act(kind);
    } finally {
      setSubmitting(null);
    }
  };
  const file = view.look.docs?.plan?.file;
  return (
    <>
      <PageTitle after={<span className="rl-muted">{countsSaid(items)}</span>}>Here’s what I found</PageTitle>
      <ActionBar>
        <Button variant="quiet" disabled={submitting !== null} title={CANCEL_TITLE(view.name)} onClick={() => void submit('cancel')}>
          {submitting === 'cancel' ? 'Cancelling…' : 'Cancel'}
        </Button>
        <Button variant="primary" disabled={submitting !== null} title="Adds it as checked here, then checks it can be built" onClick={() => void submit('add')}>
          {submitting === 'add' ? `Adding ${view.name}…` : `Add ${view.name}`}
        </Button>
      </ActionBar>
      <p className="run-intro">
        {view.name}, at <span className="add-path">{view.root}</span>. Change what is wrong; the rest is used as found.
      </p>
      <FoundList>
        {items.map((item) => (
          <FoundRow
            key={item.id}
            state={item.state}
            title={item.title}
            text={item.text}
            why={item.why}
            actions={
              item.id === 'run' && !editing ? (
                <>
                  {item.state === 'guessed' ? (
                    <Button size="sm" onClick={() => act('run-ok')}>
                      Looks right
                    </Button>
                  ) : null}
                  <Button variant="quiet" size="sm" onClick={edit}>
                    Change
                  </Button>
                </>
              ) : item.id === 'test' && !editingTest ? (
                <Button variant="quiet" size="sm" onClick={editTest}>
                  {view.look.test?.command ? 'Change' : 'Set'}
                </Button>
              ) : item.id === 'plan' && file ? (
                <Segmented
                  label="Its plan"
                  value={view.plan}
                  options={[
                    { value: 'in', label: 'Bring it in' },
                    { value: 'out', label: 'Leave it out' },
                  ]}
                  onChange={(value) => act(value === 'in' ? 'plan-in' : 'plan-out')}
                />
              ) : null
            }
            more={
              item.id === 'run' && editing ? (
                <div className="add-edit">
                  <Field name="Start" help="Returns once it is up">
                    <input className="k-input" value={draft.start} onChange={(event) => setDraft({ ...draft, start: event.target.value })} autoFocus />
                  </Field>
                  <Field name="Stop">
                    <input className="k-input" value={draft.stop} onChange={(event) => setDraft({ ...draft, stop: event.target.value })} />
                  </Field>
                  <Field name="Address">
                    <input className="k-input" value={draft.url} onChange={(event) => setDraft({ ...draft, url: event.target.value })} />
                  </Field>
                  <div className="add-edit-do">
                    <Button variant="primary" size="sm" onClick={save}>
                      Save
                    </Button>
                    {run?.start || run?.stop ? (
                      <Button variant="quiet" size="sm" onClick={clearRun}>
                        Skip for now
                      </Button>
                    ) : null}
                    <Button variant="quiet" size="sm" onClick={() => setEditing(false)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : item.id === 'test' && editingTest ? (
                <div className="add-edit">
                  <Field name="Test command" help="Run in each slice’s copy before it merges. Leave blank for no tests.">
                    <input
                      className="k-input"
                      value={testDraft}
                      placeholder="npm test"
                      onChange={(event) => setTestDraft(event.target.value)}
                      onKeyDown={(event) => (event.key === 'Enter' && !event.nativeEvent.isComposing ? (event.preventDefault(), void saveTest()) : undefined)}
                      autoFocus
                    />
                  </Field>
                  <div className="add-edit-do">
                    <Button variant="primary" size="sm" onClick={saveTest}>
                      Save
                    </Button>
                    <Button variant="quiet" size="sm" onClick={() => setEditingTest(false)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : undefined
            }
          />
        ))}
      </FoundList>
      <p className="rl-muted">Nothing is written in {view.name}’s folder: what Relay keeps of it is in Relay’s own.</p>
    </>
  );
}

/** What else is under way while it is proved: its knowledge being built, and its plan brought in. */
function AlsoUnderWay({ view }: { view: AddingView }) {
  const { topics, done } = view.knowledge;
  const file = view.look.docs?.plan;
  if (!topics.length && !file) {
    return null;
  }
  return (
    <div className="add-also">
      <Label>Also under way</Label>
      {topics.length ? (
        <div className="k-line">
          {done < topics.length ? <span className="k-spin" aria-hidden="true" /> : <DoneMark />}
          <span>
            Knowledge: {done} of {topics.length} topics {done < topics.length ? 'so far' : 'built'}
          </span>
        </div>
      ) : null}
      {file ? (
        <div className="k-line">
          <DoneMark />
          <span>{view.plan === 'in' && view.brought !== null ? `Plan brought in: ${view.brought} milestone${view.brought === 1 ? '' : 's'}` : 'Plan left out'}</span>
        </div>
      ) : null}
    </div>
  );
}

const DoneMark = () => <StepMark state="done" />;

function ProvingSteps({ baseline, now }: { baseline: Baseline | null | undefined; now: number }) {
  return (
    <StepRows label="The check, step by step">
      {provingSteps(baseline, now).map((row) => (
        <StepRow key={row.step} state={row.state} name={row.name} shown={row.shown} time={row.time}>
          {row.state !== 'ahead' ? <StepSub text={row.sub} line={row.line} wait={row.wait} /> : null}
        </StepRow>
      ))}
    </StepRows>
  );
}

function Proving({ view, baseline, now }: { view: AddingView; baseline: Baseline | null | undefined; now: number }) {
  // (how far along, in the one sentence for it: `checkingSaid`)
  const far = checkingSaid({ on: true, main: null, baseline: baseline ?? null, need: null, outside: [] }, now)?.split(': ').slice(1).join(': ');
  return (
    <>
      <PageTitle after={<StepClock time={clockSaid(view.addedAt ?? view.startedAt, now)} more="gives up after 30 min" />}>{`Checking ${view.name} can be built`}</PageTitle>
      <p className="run-intro">
        Checking it can be built{far ? (
          <>
            : <b>{far}</b>
          </>
        ) : null}
        . Nothing is built in {view.name} until {baseline?.recipe?.test === null ? 'it installs' : 'its tests pass'}.
      </p>
      <ProvingSteps baseline={baseline} now={now} />
      <AlsoUnderWay view={view} />
      <p className="rl-muted">You can leave this page. The check carries on, and the Project page says how far along it is.</p>
    </>
  );
}

function Failed({ view, baseline, now, act }: { view: AddingView; baseline: Baseline | null | undefined; now: number; act: AddingAct }) {
  const rows = provingSteps(baseline, now);
  const bad = rows.findIndex((row) => row.state === 'bad');
  const step = bad >= 0 ? rows[bad] : undefined;
  const command = step?.shown ?? baseline?.recipe?.test ?? null;
  return (
    <>
      <PageTitle after={<span className="rl-muted">after {stepTime(baseline?.tookMs ?? 0, true)}</span>}>Can’t be built yet</PageTitle>
      <ActionBar>
        <Button variant="quiet" title={CANCEL_TITLE(view.name)} onClick={() => act('cancel')}>
          Cancel
        </Button>
      </ActionBar>
      <section className="k-box k-box-bad rl-failure">
        <div className="k-line">
          <span className="k-chip k-chip-accent k-chip-bad">Failed</span>
          {step ? <span className="k-hint">{`at step ${bad + 1} of ${rows.length}: ${step.step === 'test' ? 'its tests' : step.name.toLowerCase()}`}</span> : null}
        </div>
        <h3>{said(baseline?.missing.join(' ') || 'It could not be installed and tested in a fresh copy.')}</h3>
        <div className="rl-tried">
          <Label>What Lead found</Label>
          <div className="rl-tried-row">
            <b>Lead</b>
            {view.lead ? (
              <p>{said(view.lead)}</p>
            ) : (
              <p className="k-line">
                <Spinner />
                Lead is reading the failure…
              </p>
            )}
          </div>
        </div>
        {baseline?.tail ? (
          <details className="k-fold">
            <summary>
              <b>The output</b>
              <span className="rl-muted">the last lines{command ? <> of {said(`\`${command}\``)}</> : null}</span>
            </summary>
            <pre className="rl-out">{baseline.tail}</pre>
          </details>
        ) : null}
        <div className="k-line">
          <Button variant="primary" title="Lead plans one slice that fixes the test or the code; it is the only slice built until the tests pass" onClick={() => act('fix-slice')}>
            Let Lead fix it as a first slice
          </Button>
          <Button title="Runs the check again from scratch" onClick={() => act('retry')}>
            Check again
          </Button>
          <Button title="Builds are merged with no tests run, until you give it a test command" onClick={() => act('no-tests')}>
            Add it anyway, without tests
          </Button>
          <Button variant="quiet" onClick={() => act('output')}>
            Open the output
          </Button>
        </div>
        <p className="rl-muted">Nothing is built in {view.name} until its tests pass, except the slice that fixes them.</p>
      </section>
      <ProvingSteps baseline={baseline} now={now} />
    </>
  );
}
