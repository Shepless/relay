import { useCallback, useEffect, useRef, useState } from 'react';
import type { Bridge, HostResult } from '../../bridge';
import { Button } from '../../Button';
import { Bar, Code, Disclosure, Select } from '../../kit';
import { FieldRow, FieldRows } from '../FieldRow';
import { agoOf } from '../model';

/** The budgets the owner can choose for the full test run, in minutes. */
export const BUDGETS = [1, 2, 3, 5, 10];
/** "1 min 40 s", "45 s", "3 min": how long a run took. */
export const lengthOf = (ms: number) => {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`;
};

/**
 * Settings › Tests (stage 4, D.6 and D.7): the project's full test run against its budget, when it was last timed and
 * with what, and the budget itself.
 */
export function TestsTab({ bridge, now, initial }: { bridge: Bridge; now: number; /** What is shown before the host answers. */ initial?: HostResult<'host.tests.get'> }) {
  const [tests, setTests] = useState<HostResult<'host.tests.get'> | undefined>(initial);
  const [editingCmd, setEditingCmd] = useState(false);
  const [cmdDraft, setCmdDraft] = useState('');
  const [savingCmd, setSavingCmd] = useState(false);
  const mountedRef = useRef(true);
  const load = useCallback(
    () =>
      void bridge.host('host.tests.get', {}).then((answer) => {
        if (mountedRef.current && answer.ok) {
          setTests(answer.value);
        }
      }),
    [bridge],
  );
  useEffect(() => {
    mountedRef.current = true;
    load();
    return () => {
      mountedRef.current = false;
    };
  }, [load]);
  const set = (change: { fullRunBudget?: number; command?: string }) => bridge.host('host.tests.set', change).then(load);
  const saveCommand = () => {
    if (savingCmd) {
      return;
    }
    setSavingCmd(true);
    void set({ command: cmdDraft.trim() }).finally(() => {
      setSavingCmd(false);
      setEditingCmd(false);
    });
  };
  const last = tests?.last;
  const took = last?.endedAt ? last.endedAt - last.startedAt : null;
  const budget = tests?.budgetMinutes ?? 3;
  const says = took !== null ? `${lengthOf(took)} of ${budget} min` : `not timed yet, of ${budget} min`;
  const counts = last && last.passed !== null ? `: ${last.passed} passed${last.failed ? `, ${last.failed} failed` : ''}` : '';
  return (
    <div className="k-stack rl-narrowcol ps-tab">
      <FieldRows>
        <FieldRow
          name="Test command"
          help={tests?.command ? `Runs before each slice merges: ${tests.command}` : 'Relay knows no command that runs this project’s tests yet.'}
        >
          {editingCmd ? (
            <div className="k-line">
              <input
                className="k-input"
                type="text"
                aria-label="Test command"
                placeholder="npm test"
                value={cmdDraft}
                disabled={savingCmd}
                onChange={(event) => setCmdDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    saveCommand();
                  } else if (event.key === 'Escape') {
                    setEditingCmd(false);
                  }
                }}
                autoFocus
              />
              <Button variant="primary" size="sm" disabled={savingCmd} onClick={saveCommand}>
                {savingCmd ? 'Saving…' : 'Save'}
              </Button>
              <Button variant="quiet" size="sm" disabled={savingCmd} onClick={() => setEditingCmd(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <div className="k-line">
              {tests?.command ? <Code>{tests.command}</Code> : <span className="rl-muted">Not set</span>}
              <Button
                size="sm"
                onClick={() => {
                  setCmdDraft(tests?.command ?? '');
                  setEditingCmd(true);
                }}
              >
                {tests?.command ? 'Change' : 'Set'}
              </Button>
            </div>
          )}
        </FieldRow>
        <FieldRow
          name={`Full test run: ${says}`}
          help={`Timed by Relay when nothing is being built, at most once a day and after each milestone is done.${last ? ` Last timed ${agoOf(last.startedAt, now)}, with ${last.command}${counts}.` : tests?.command ? ` It runs ${tests.command}.` : ' Relay knows no command that runs this project’s tests.'}`}
        >
          <Bar value={took ?? 0} of={budget * 60_000} tone={tests?.over ? 'bad' : undefined} says={says} />
        </FieldRow>
        <FieldRow name="Time budget for the full run" help="How long the whole run may take">
          <div className="ps-ctl">
            <Select
              label="Time budget for the full run"
              value={String(budget)}
              onChange={(value) => void set({ fullRunBudget: Number(value) })}
              options={[...new Set([...BUDGETS, budget])].sort((a, b) => a - b).map((minutes) => ({ value: String(minutes), label: `${minutes} minute${minutes === 1 ? '' : 's'}` }))}
            />
            <Disclosure label="What happens over it">
              <p className="ps-more">Over it, Relay files a Side Request by itself to bring the run back under: duplicates merged, the slowest made faster, tests that prove nothing new removed.</p>
            </Disclosure>
          </div>
        </FieldRow>
      </FieldRows>
    </div>
  );
}
