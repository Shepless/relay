import { useEffect, useState } from 'react';
import type { FileChange } from '../../../src/shared/contracts/changes';
import type { RuntimeResult } from '../../../src/shared/contracts/runtimeApi';
import type { Bridge } from '../bridge';
import { changeCounts } from '../chat/model';
import { useLive } from './BoardView';

type RunData = RuntimeResult<'run.get'>;

const DISPATCH_LABEL: Record<string, string> = {
  starting: 'starting',
  ready: 'working',
  succeeded: 'succeeded',
  failed: 'failed',
  stopping: 'stopping',
  stopped: 'stopped',
  abandoned: 'abandoned',
  start_unknown: 'unknown: was starting when the window closed',
  stop_unknown: 'unknown: could not be seen to stop',
};

/** The tasks of a run with their attempts, as rows: each row says exactly what the store says. */
export function RunTasks({ data, onOpen }: { data: RunData; onOpen(sessionId: string): void }) {
  return (
    <table className="run-table">
      <thead>
        <tr>
          <th>Task</th>
          <th>Kind</th>
          <th>State</th>
          <th>Attempts</th>
        </tr>
      </thead>
      <tbody>
        {data.tasks.map((task) => (
          <tr key={task.id} className={`task-${task.state}`}>
            <td>{task.title}</td>
            <td>{task.role}</td>
            <td className="state">{task.state}</td>
            <td>
              {data.dispatches
                .filter((dispatch) => dispatch.taskId === task.id)
                .map((dispatch) => (
                  <button type="button" key={dispatch.id} className="link attempt" disabled={!dispatch.sessionId} onClick={() => dispatch.sessionId && onOpen(dispatch.sessionId)}>
                    #{dispatch.attempt} {dispatch.agentName}: {DISPATCH_LABEL[dispatch.state] ?? dispatch.state}
                    {dispatch.lastError ? ` (${dispatch.lastError})` : ''}
                  </button>
                ))}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const duration = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);
const thousands = (count: number) => count.toLocaleString('en');

/** What the job has cost so far, in plain words: time, replies, and how much text Relay itself sent. */
export function JobCost({ measures }: { measures: RuntimeResult<'run.measures'> }) {
  return (
    <>
      <h2>What this job has cost</h2>
      <p className="hint">
        {duration(measures.wallMs)} so far: {duration(measures.replyMs)} of agents replying and {duration(measures.checkMs)} of tests. {measures.attempts} attempt{measures.attempts === 1 ? '' : 's'}
        {measures.tries ? `, ${measures.tries} tr${measures.tries === 1 ? 'y' : 'ies'} at build, check and review` : ''}.
      </p>
      <table className="run-table">
        <thead>
          <tr>
            <th>Agent</th>
            <th>Replies</th>
            <th>Time replying</th>
            <th>Text Relay sent it</th>
          </tr>
        </thead>
        <tbody>
          {measures.agents.map((agent) => (
            <tr key={agent.agent}>
              <td>{agent.agent}</td>
              <td>{agent.replies}</td>
              <td>{duration(agent.replyMs)}</td>
              <td>{thousands(agent.sentChars)} characters</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="hint">
        Of the {thousands(measures.sent.total)} characters Relay sent, {thousands(measures.sent.preamble)} were instructions given once per chat. Agents exchanged {thousands(measures.sent.mail)} characters of messages and read{' '}
        {thousands(measures.sent.knowledge)} characters of knowledge; {thousands(measures.sent.knowledgeSaved)} more were not sent again because the agent already had them.
      </p>
    </>
  );
}

/** One run: its tasks and attempts, checks, verdicts, decisions, and what it changed. Replaces the Run Theater. */
export function RunView({ bridge, runId }: { bridge: Bridge; runId: string }) {
  const data = useLive(bridge, async () => {
    const answer = await bridge.request('run.get', { runId });
    return answer.ok ? answer.value : undefined;
  });
  const measures = useLive(bridge, async () => {
    const answer = await bridge.request('run.measures', { runId });
    return answer.ok ? answer.value : undefined;
  });
  const [files, setFiles] = useState<FileChange[] | undefined>();
  const [note, setNote] = useState<string | undefined>();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const worktreeId = data?.worktree?.id;
  const worktreeState = data?.worktree?.state;

  useEffect(() => {
    if (worktreeId && worktreeState === 'ready') {
      void bridge.request('worktree.changes', { worktreeId }).then((answer) => answer.ok && setFiles(answer.value.files));
    }
  }, [bridge, worktreeId, worktreeState, data?.checks.length, data?.dispatches.length]);

  if (!data) {
    return <p className="empty">Loading…</p>;
  }
  const { run } = data;
  const say = (answer: { ok: boolean; error?: { issues: string[]; code: string } }, done: string) => setNote(answer.ok ? done : answer.error?.issues[0] || answer.error?.code);
  const openGates = data.gates.filter((gate) => gate.state === 'open');

  return (
    <div className="run">
      <header className="run-head">
        <h1>{run.objective}</h1>
        <span className={`run-state run-state-${run.state}`}>{run.state}</span>
        {run.state === 'active' ? (
          <button type="button" className="secondary" onClick={() => void bridge.request('run.stop', { runId }).then((answer) => say(answer, 'The run was stopped.'))}>
            Stop the run
          </button>
        ) : null}
      </header>
      {run.specPath ? (
        <p className="hint">
          Spec:{' '}
          <button type="button" className="file-ref" onClick={() => void bridge.host('host.openFile', { path: run.specPath as string })}>
            {run.specPath}
          </button>
        </p>
      ) : null}
      {note ? (
        <div className="problem" role="status">
          {note}
        </div>
      ) : null}

      {openGates.map((gate) => (
        <div key={gate.id} className="question question-open" role="alert">
          <div className="label">Decision needed</div>
          <div className="question-title">{gate.question}</div>
          <div className="question-actions">
            {gate.options.map((option) => (
              <button type="button" key={option} className="secondary" onClick={() => void bridge.request('gate.resolve', { gateId: gate.id, resolution: option }).then((answer) => say(answer, `Decided: ${option}`))}>
                {option}
              </button>
            ))}
          </div>
        </div>
      ))}

      {measures ? <JobCost measures={measures} /> : null}

      <h2>Tasks</h2>
      {data.tasks.length ? <RunTasks data={data} onOpen={(sessionId) => void bridge.host('host.openChat', { sessionId })} /> : <p className="hint">No tasks yet.</p>}

      {data.loops.length ? (
        <>
          <h2>Review loops</h2>
          <table className="run-table">
            <thead>
              <tr>
                <th>Loop</th>
                <th>State</th>
                <th>Round</th>
                <th>Receipt</th>
              </tr>
            </thead>
            <tbody>
              {data.loops.map((loop) => (
                <tr key={loop.id}>
                  <td>{loop.title}</td>
                  <td className="state">
                    {loop.state.replace('_', ' ')}
                    {loop.endedReason ? ` (${loop.endedReason.replace('_', ' ')})` : ''}
                  </td>
                  <td>
                    {loop.round} of {loop.maxRounds}
                  </td>
                  <td>
                    {loop.receiptPath ? (
                      <button type="button" className="link" onClick={() => void bridge.host('host.openFile', { path: loop.receiptPath as string })}>
                        Open
                      </button>
                    ) : (
                      '—'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      {data.checks.length ? (
        <>
          <h2>Project checks</h2>
          <table className="run-table">
            <thead>
              <tr>
                <th>Command</th>
                <th>Result</th>
                <th>Passed</th>
                <th>Failed</th>
                <th>Tree</th>
              </tr>
            </thead>
            <tbody>
              {data.checks.map((check) => (
                <tr key={check.id} className={`check-${check.state}`}>
                  <td>
                    <code>{check.command}</code>
                  </td>
                  <td className="state">{check.state}</td>
                  <td>{check.passCount ?? '—'}</td>
                  <td>{check.failCount ?? '—'}</td>
                  <td>
                    <code>{check.treeStamp.slice(0, 10)}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      {data.reviews.length ? (
        <>
          <h2>Reviews</h2>
          <table className="run-table">
            <thead>
              <tr>
                <th>Reviewer</th>
                <th>Part</th>
                <th>Round</th>
                <th>Verdict</th>
                <th>Asked because</th>
              </tr>
            </thead>
            <tbody>
              {data.reviews.map((review) => (
                <tr key={review.id} className={`review-${review.verdict}`}>
                  <td>{review.reviewerAgent}</td>
                  <td>{review.shard || 'all'}</td>
                  <td>{review.round}</td>
                  <td className="state">{review.verdict.replace('_', ' ')}</td>
                  <td>{review.reason ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      {data.worktree ? (
        <>
          <h2>Changes</h2>
          <p className="hint">
            This run works in its own git worktree on branch <code>{data.worktree.branch}</code> ({data.worktree.state}
            {data.worktree.state === 'creating' ? `: ${data.worktree.step}` : ''}).
          </p>
          {files?.length ? (
            <div className="edits">
              {files.map((file) => (
                <button type="button" key={file.path} className={`edit edit-${file.status}`} onClick={() => void bridge.host('host.openFile', { path: file.path, cwd: data.worktree?.path })} title="Open the file in the worktree">
                  <span className="edit-path">{file.path}</span>
                  <span className="edit-status">{file.status === 'modified' ? '' : file.status}</span>
                  <span className="edit-counts">{changeCounts(file)}</span>
                </button>
              ))}
            </div>
          ) : (
            <p className="hint">{data.worktree.state === 'ready' ? 'No files changed.' : ''}</p>
          )}
          {data.worktree.state === 'ready' ? (
            <div className="question-actions">
              <button type="button" className="primary" disabled={!files?.length} onClick={() => void bridge.request('worktree.merge', { worktreeId: data.worktree!.id, message: run.objective }).then((answer) => say(answer, 'Merged into your checkout.'))}>
                Merge into my checkout
              </button>
              {confirmDiscard ? (
                <>
                  <span className="hint">This throws the run's changes away.</span>
                  <button type="button" className="secondary" onClick={() => void bridge.request('worktree.remove', { worktreeId: data.worktree!.id, discard: true }).then((answer) => (setConfirmDiscard(false), say(answer, 'The worktree was removed.')))}>
                    Yes, discard
                  </button>
                  <button type="button" className="link" onClick={() => setConfirmDiscard(false)}>
                    Keep it
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="secondary"
                  onClick={() =>
                    void bridge.request('worktree.remove', { worktreeId: data.worktree!.id }).then((answer) => {
                      // Refused because it holds unmerged work: ask before throwing work away
                      if (answer.ok) {
                        say(answer, 'The worktree was removed.');
                      } else {
                        setConfirmDiscard(true);
                      }
                    })
                  }
                >
                  Remove the worktree
                </button>
              )}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
