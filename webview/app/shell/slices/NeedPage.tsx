import { useState, type ReactNode } from 'react';
import type { SliceEvent } from '../../../../src/shared/contracts/slices';
import type { SliceChanges } from '../../../../src/shared/contracts/git';
import type { Bridge } from '../../bridge';
import { useView } from '../../views';
import { Button } from '../../Button';
import { ActionBar, PageTitle } from '../../inside';
import { About, BarActions, Choices, ConfirmDialog, Facts, FileRow, Label } from '../../kit';
import type { InboxRow } from '../../next/Needs';
import { useQuery } from '../../query';
import type { SliceEntry } from '../model';
import type { SliceActions } from '../Slices';
import { FailureCard, WordsBox } from './FailureCard';
import { Dot } from './SliceList';

/** Something that needs the owner and is not a slice, open in the middle: what it says, whole, and every answer. */
export function NeedPage({ bridge, row }: { bridge: Bridge; row: InboxRow }) {
  const bad = row.status === 'prob';
  // (the list is given a short form of a question; here it is read whole, from the chat it was asked in)
  const asked = useAsked(bridge, row.chat);
  return (
    <>
      <PageTitle>{row.title}</PageTitle>
      <ActionBar>
        <BarActions actions={[row.open ? { label: 'Open its chat', run: row.open } : null]} />
      </ActionBar>
      <About chip={<span className={`k-chip k-chip-lg k-chip-accent ${bad ? 'k-chip-bad' : 'k-chip-needs'}`}>{bad ? 'Problem' : 'Needs you'}</span>} />
      <section className={`k-box${bad ? ' k-box-bad' : ''}`}>
        {asked || row.meta ? <p className="rl-need-text">{asked || row.meta}</p> : null}
        <div className="rl-answers">
          {row.actions.map((action, index) => (
            <Button key={action.label} variant={index === 0 ? 'primary' : 'secondary'} size="lg" onClick={action.run}>
              {action.label}
            </Button>
          ))}
        </div>
      </section>
    </>
  );
}

/** What is known of a slice beyond its record: when it reached each of its steps. */
export function useSlice(bridge: Bridge, entry: SliceEntry | undefined): { history: SliceEvent[] } {
  const specPath = entry?.slice.specPath;
  // (kept current by the host: see src/plan/views.ts)
  const history = useView<SliceEvent[]>(bridge, specPath ? `history:${specPath}` : 'none');
  return { history: history ?? [] };
}

/** A question as it was asked, whole: the lists are given a short form of it. Read from the chat it was asked in. */
function useAsked(bridge: Bridge, chat: { sessionId: string; questionId: string | null } | undefined): string | null {
  return (
    useQuery(
      bridge,
      async () => {
        if (!chat?.questionId) {
          return null;
        }
        // (the one item, by the question's id, which is its item's: not the whole chat for one line of it)
        const answer = await bridge.request('session.item', { sessionId: chat.sessionId, itemId: chat.questionId });
        return answer.ok && answer.value.kind === 'question' && typeof answer.value.payload.title === 'string' ? answer.value.payload.title : null;
      },
      { key: [chat?.sessionId, chat?.questionId] },
    ).value ?? null
  );
}

/** A slice whose job asks the owner something: the question, whole, and its answers. Nothing else is asked of them until it is answered. */
function SliceQuestion({ bridge, entry }: { bridge: Bridge; entry: SliceEntry }) {
  const question = entry.question as NonNullable<SliceEntry['question']>;
  const asked = useAsked(bridge, question.chat);
  return (
    <>
      <h2 className="rl-s">Waiting on you</h2>
      <section className="k-box rl-review">
        <div className="k-line">
          <span className="k-chip k-chip-needs">Waits for your answer</span>
        </div>
        <h3>{question.title}</h3>
        {asked || question.meta ? <p className="rl-need-text">{asked || question.meta}</p> : null}
        <div className="rl-answers">
          {question.actions.map((action, index) => (
            <Button key={action.label} variant={index === 0 ? 'primary' : 'secondary'} size="lg" onClick={action.run}>
              {action.label}
            </Button>
          ))}
        </div>
        <p className="rl-muted">
          {entry.phase === 'failed' ? 'Its build stopped on this question. Answering it is all there is to do: the agent in charge carries the build on with your answer.' : 'Its build waits on this question, and carries on with your answer.'}
          {question.open ? (
            <>
              {' '}
              <Button variant="link" onClick={question.open}>
                Open its chat
              </Button>
            </>
          ) : null}
        </p>
      </section>
    </>
  );
}

export function Waiting({ bridge, entry, act, reverted, alertsOnly, skipAlerts }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; /** A slice reverts it (being built, or in): its Revert is not offered again. */ reverted?: boolean; /** Only render alerts (question / failure) above tabs. */ alertsOnly?: boolean; /** Skip alerts already rendered above tabs. */ skipAlerts?: boolean }) {
  const { slice, phase } = entry;
  // (the chat of whoever works on it, or last had something to show: the engine's one rule, `workChat`. None: no button)
  const work = slice.record?.workChat ?? null;
  const chatButton = work ? <Button title={`Opens ${work.agent}'s chat`} onClick={() => act.openChat(work.sessionId)}>Open its work</Button> : null;
  const unmet = (slice.checks ?? []).filter((check) => check.status === 'not-met' || check.status === 'unknown');
  // (asked something by its own job: that comes before anything its record says, even "failed")
  if (entry.question && phase !== 'done') {
    return skipAlerts ? null : <SliceQuestion bridge={bridge} entry={entry} />;
  }
  if (phase === 'failed') {
    return skipAlerts ? null : (
      <>
        <h2 className="rl-s">Waiting on you</h2>
        <FailureCard
          reason={slice.record?.reason ?? 'it could not be finished'}
          failure={slice.record?.failure}
          onAgain={() => act.retry(slice.specPath)}
          onFix={act.fix ? () => act.fix?.(slice.specPath) : undefined}
          onSettle={act.settle ? (action) => act.settle?.(slice.specPath, action) : undefined}
          onReplan={() => act.replan?.(slice.specPath)}
          onStop={() => act.stop?.(slice.specPath)}
          onDrop={() => act.remove(slice.specPath)}
          onPutBack={act.putBack ? () => act.putBack?.(slice.specPath) : undefined}
          more={chatButton}
        >
          {unmet.length ? (
            <p className="rl-muted">
              {unmet.length === 1 ? 'One of its checks is not met' : `${unmet.length} of its checks are not met`}: {unmet.slice(0, 3).map((check) => `"${check.text}"`).join(', ')}
              {unmet.length > 3 ? ` and ${unmet.length - 3} more` : ''}.
            </p>
          ) : null}
          {slice.record?.retry === 'merge' ? <p className="rl-muted">Its work is approved and kept.</p> : null}
        </FailureCard>
      </>
    );
  }
  if (alertsOnly) {
    return null;
  }
  if (phase === 'stopped') {
    return (
      <section className="k-box">
        <h3>Stopped by you</h3>
        <p className="rl-muted">Its work so far is kept in its own copy. Building it again carries on from there.</p>
      </section>
    );
  }
  if (phase === 'plan') {
    if (entry.group === 'next') {
      return (
        <section className="k-box">
          <h3>Ready to build</h3>
          <p className="rl-muted">Its plan is written and nothing it needs is still to come. Start it with Build. From there it is built on its own branch, tested, checked and merged by itself.</p>
        </section>
      );
    }
    // (one that waits for another slice or its turn: nothing is said here (the owner, 2026-11-27))
    return !slice.hasSpec ? (
      <section className="k-box">
        <div className="k-line">
          <Dot of="no" />
          <b>Its plan is not written yet.</b>
        </div>
        <span className="rl-muted">Nothing is waiting on you.</span>
      </section>
    ) : null;
  }
  if (phase === 'done') {
    // (what it does now, its proof and where it is: the done card)
    return <DoneCard bridge={bridge} entry={entry} act={act} reverted={reverted} />;
  }
  // (being built, tested, checked or merged: nothing is said here, the steps above the tabs say it (the owner, 2026-11-27))
  return null;
}

/**
 * A done slice's card, at the top of its Overview (Part E; the signed-off mock-up, screen B): what was asked (its
 * plan's Outcome, beside what it does now so the two can be compared), what it does now, its proof, where it is,
 * and its files, each opening its change. Read from the engine's one reading (`delivered`); nothing worked out here.
 */
function DoneCard({ bridge, entry, act, reverted }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; reverted?: boolean }) {
  const { slice, milestone } = entry;
  const [asking, setAsking] = useState(false);
  const [reverting, setReverting] = useState(false);
  const delivered = slice.delivered;
  const changes = useView<SliceChanges | null>(bridge, `changes:${slice.specPath}`);
  const files = changes?.from === 'merge' ? changes.files : [];
  const rows: [string, ReactNode][] = [
    ...(slice.outcome ? [['Asked', slice.outcome] as [string, ReactNode]] : []),
    ...(delivered?.doesNow ? [['Does now', delivered.doesNow] as [string, ReactNode]] : []),
    ...(delivered?.proof ? [['Proof', delivered.proof] as [string, ReactNode]] : []),
    ...(delivered ? [['Where', delivered.where] as [string, ReactNode]] : []),
  ];
  return (
    <section className="k-box rl-done" aria-label="Done">
      <Facts rows={rows} />
      {files.length ? (
        <>
          <Label>Files</Label>
          <div className="k-files">
            {files.map((file) => (
              <FileRow key={file.path} oneLine path={file.path} added={file.binary ? null : file.added} removed={file.binary ? null : file.removed} from={file.from ?? undefined} status={file.status === 'added' ? 'added' : file.status === 'removed' ? 'deleted' : 'modified'} title="Open its change" onClick={() => act.openFile(file.path)} />
            ))}
          </div>
        </>
      ) : null}
      {asking ? (
        // (Request changes: the owner says what should change first; only Send passes it on)
        <WordsBox send="Send" hint={`It becomes a new slice in ${milestone.title}, built straight away.`} onSend={(text) => (act.changeDone?.(slice.specPath, text), setAsking(false))} onCancel={() => setAsking(false)} />
      ) : act.changeDone || act.revert ? (
        <div className="k-line">
          {act.changeDone ? <Button onClick={() => setAsking(true)}>Request changes</Button> : null}
          {/* (while a revert of it is being built, or once it is in, it is not offered again) */}
          {/* (a revert is not offered on a revert: Request changes is the way to change it) */}
          {act.revert && !reverted && !slice.reverts ? <Button onClick={() => setReverting(true)}>Revert</Button> : null}
        </div>
      ) : null}
      {reverting ? <RevertDialog title={slice.title} restoreAt={delivered?.restore?.at ?? null} onAnswer={(yes, data) => (setReverting(false), yes ? act.revert?.(slice.specPath, data) : undefined)} /> : null}
    </section>
  );
}

/**
 * Revert's one question (stage 5, screen D), in the app's own dialog: what it does, and, when Relay backed the owner's
 * data up as it added the slice, whether to put that back too, "No" chosen. Its button is the main colour, not red:
 * nothing is thrown away, the revert is a new slice.
 */
export function RevertDialog({ title, restoreAt, onAnswer }: { title: string; /** When the backup from just before the slice was added was made; null: there is none. */ restoreAt: number | null; onAnswer(yes: boolean, restore: boolean): void }) {
  const [restore, setRestore] = useState<'no' | 'yes'>('no');
  return (
    <ConfirmDialog message={`Revert ${title}?`} detail="This makes a new slice that removes its changes from your project." action="Revert" wide={restoreAt !== null} onAnswer={(yes) => onAnswer(yes, restoreAt !== null && restore === 'yes')}>
      {restoreAt !== null ? (
        <>
          <Label>Also restore your data from before this slice?</Label>
          <Choices<'no' | 'yes'>
            label="Also restore your data from before this slice?"
            value={restore}
            onChange={setRestore}
            options={[
              { value: 'no', title: 'No, keep my data as it is', means: 'Your data stays as it is now.' },
              { value: 'yes', title: 'Yes, restore it', means: `Your data goes back to the backup made at ${new Date(restoreAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}, just before this slice was added. Anything you changed since then is lost.` },
            ]}
          />
        </>
      ) : null}
    </ConfirmDialog>
  );
}
