import { useEffect, useState } from 'react';
import type { ProjectSetup, SetupItem } from '../../../src/shared/contracts/projectSetup';
import type { Bridge } from '../bridge';
import { Icon } from '../ui';

/** What Relay checked about the project, kept up to date: read again when the host says something changed. */
export function useSetup(bridge: Bridge): { setup: ProjectSetup | undefined; problem: string | undefined; fix(id: string): void; hide(): void } {
  const [setup, setSetup] = useState<ProjectSetup | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  useEffect(() => {
    const load = () => void bridge.host('host.setup.get', {}).then((answer) => answer.ok && setSetup(answer.value));
    // (an old problem is not shown again when the card comes back)
    setProblem(undefined);
    load();
    return bridge.on(['setup', 'team', 'plan'], load);
  }, [bridge]);
  return {
    setup,
    problem,
    fix: (id) => void bridge.host('host.setup.fix', { id }).then((answer) => setProblem(answer.ok ? (answer.value.problem ?? undefined) : 'That could not be done.')),
    hide: () => (setProblem(undefined), void bridge.host('host.setup.hide', {})),
  };
}

/** Whether the card is shown: asked for, or something is left to set up that the user has not put away. */
export function setupShown(setup: ProjectSetup | undefined): boolean {
  return !!setup?.root && (setup.open || (!setup.hidden && setup.items.some((item) => item.state === 'todo')));
}

const MARK: Record<SetupItem['state'], { icon: string; tone: string }> = {
  todo: { icon: 'circle-large-outline', tone: 'waiting' },
  note: { icon: 'info', tone: 'idle' },
  ok: { icon: 'pass-filled', tone: 'done' },
};

/**
 * The top of the Dashboard while a project is being set up for Relay: what is left to do, each with
 * its button; what is worth knowing; and, folded, what is already right. Nothing is changed without a click.
 */
export function SetupCard({ setup, problem, onFix, onHide, onTeam }: { setup: ProjectSetup; problem?: string; onFix(id: string): void; onHide(): void; onTeam(): void }) {
  const todo = setup.items.filter((item) => item.state === 'todo');
  const notes = setup.items.filter((item) => item.state === 'note');
  const ok = setup.items.filter((item) => item.state === 'ok');
  return (
    <section className="dz setup" aria-label="Set up this project">
      <div className="dz-head">
        <h2>{todo.length ? `Set up this project · ${todo.length} to do` : 'This project is set up'}</h2>
        <span className="spacer" />
        <button type="button" className="link" onClick={setup.open && !todo.length ? () => onFix('done') : onHide}>
          {setup.open && !todo.length ? 'Close' : 'Not now'}
        </button>
      </div>
      {[...todo, ...notes].map((item) => (
        <SetupRow key={item.id} item={item} onFix={onFix} onTeam={onTeam} />
      ))}
      {problem ? (
        <div className="problem" role="alert">
          {problem}
        </div>
      ) : null}
      {ok.length ? (
        <details className="setup-ok" open={!todo.length && !notes.length}>
          <summary>Already set up ({ok.length})</summary>
          {ok.map((item) => (
            <SetupRow key={item.id} item={item} onFix={onFix} onTeam={onTeam} />
          ))}
        </details>
      ) : null}
    </section>
  );
}

function SetupRow({ item, onFix, onTeam }: { item: SetupItem; onFix(id: string): void; onTeam(): void }) {
  const mark = MARK[item.state];
  return (
    <div className={`setup-row tone-${mark.tone}`}>
      <Icon name={mark.icon} />
      <div className="setup-text">
        <b>{item.title}</b>
        <span>{item.detail}</span>
      </div>
      {item.actions.length ? (
        <div className="setup-actions">
          {item.actions.map((action, index) => (
            <button type="button" key={action.id} className={`btn sm${index === 0 && item.state === 'todo' ? ' primary' : ''}`} onClick={() => (action.id === 'team' ? onTeam() : onFix(action.id))}>
              {action.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
