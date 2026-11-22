import { limitStanding } from '../../../src/shared/limits';
import { Button } from '../Button';
import type { Bridge } from '../bridge';
import { useLive } from './BoardView';

/** Settings: the answers given once to stand for later, the agents, and the knowledge packs. */
export function SettingsView({ bridge }: { bridge: Bridge }) {
  const data = useLive(bridge, async () => {
    const [answers, agents, packs, worktrees, usage] = await Promise.all([bridge.request('answers.list', {}), bridge.request('agents.list', {}), bridge.request('knowledge.list', {}), bridge.request('worktrees.list', {}), bridge.request('usage.get', {})]);
    return { answers: answers.ok ? answers.value : [], agents: agents.ok ? agents.value : [], packs: packs.ok ? packs.value : [], worktrees: worktrees.ok ? worktrees.value : [], usage: usage.ok ? usage.value.limits : [] };
  });
  if (!data) {
    return <p className="empty">Loading…</p>;
  }
  return (
    <div className="run">
      <h1>Relay settings</h1>

      <h2>Usage</h2>
      {data.usage.length ? (
        <table className="run-table">
          <thead>
            <tr>
              <th>Runs on</th>
              <th>Limit</th>
              <th>Used</th>
              <th>Starts again</th>
            </tr>
          </thead>
          <tbody>
            {data.usage.map((limit) => (
              <tr key={`${limit.runnerKind}:${limit.label}`} className={limitStanding(limit, Date.now()) === 'reached' ? 'check-failed' : ''}>
                <td>{limit.runnerKind}</td>
                <td>{limit.label}</td>
                <td className="state">{Math.round(limit.usedPercent)}%</td>
                <td>{limit.resetsAt ? new Date(limit.resetsAt).toLocaleString() : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="hint">Nothing heard yet. Usage appears after an agent has replied once.</p>
      )}
      <Button variant="link" onClick={() => void bridge.request('usage.refresh', {})}>
        Read usage again now
      </Button>

      <h2>Things you have allowed</h2>
      <p className="hint">Things you allowed once for this workspace. Remove one and Relay asks again next time.</p>
      {data.answers.length ? (
        <table className="run-table">
          <tbody>
            {data.answers.map((answer) => (
              <tr key={answer.key}>
                <td>{answer.label}</td>
                <td className="state">{answer.value === 'allow' ? 'allowed' : answer.value}</td>
                <td>
                  <Button variant="link" onClick={() => void bridge.request('answers.remove', { key: answer.key })}>
                    Remove
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="hint">None.</p>
      )}

      <h2>Agents</h2>
      <table className="run-table">
        <thead>
          <tr>
            <th>Agent</th>
            <th>Runs on</th>
            <th>What it is for</th>
          </tr>
        </thead>
        <tbody>
          {data.agents.map((agent) => (
            <tr key={agent.name}>
              <td>{agent.name}</td>
              <td>{agent.runnerKind}</td>
              <td>{agent.description ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="hint">Agents are files in .relay/agents. Edit them there.</p>

      <h2>Knowledge</h2>
      {data.packs.length ? (
        <table className="run-table">
          <thead>
            <tr>
              <th>Topic</th>
              <th>Indexed as</th>
              <th>Size</th>
            </tr>
          </thead>
          <tbody>
            {data.packs.map((pack) => (
              <tr key={pack.name}>
                <td>{pack.name}</td>
                <td>{pack.summary}</td>
                <td>{pack.characters.toLocaleString()} characters</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="hint">This project has no knowledge packs, or no chat has been started yet.</p>
      )}

      <h2>Separate copies of your project</h2>
      {data.worktrees.filter((worktree) => worktree.state !== 'removed').length ? (
        <table className="run-table">
          <thead>
            <tr>
              <th>Branch</th>
              <th>State</th>
              <th>Folder</th>
            </tr>
          </thead>
          <tbody>
            {data.worktrees
              .filter((worktree) => worktree.state !== 'removed')
              .map((worktree) => (
                <tr key={worktree.id}>
                  <td>
                    {worktree.runId ? (
                      <Button variant="link" onClick={() => void bridge.host('host.openRun', { runId: worktree.runId as string })}>
                        {worktree.branch}
                      </Button>
                    ) : (
                      worktree.branch
                    )}
                  </td>
                  <td className="state">{worktree.state}</td>
                  <td>
                    <code>{worktree.path}</code>
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      ) : (
        <p className="hint">None.</p>
      )}
    </div>
  );
}
