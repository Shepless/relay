import { Button } from '../Button';
import { Feedback, useFeedback, type Said } from '../feedback';
import type { ProjectSetup, SetupItem } from '../../../src/shared/contracts/projectSetup';
import { useQuery } from '../query';
import type { Bridge } from '../bridge';
import { Icon } from '../ui';

/** What Relay checked about the project, kept up to date: read again when the host says something changed. */
export function useSetup(bridge: Bridge): { setup: ProjectSetup | undefined; said: Said; fix(id: string): void; hide(): void } {
  const setup = useQuery(bridge, async () => {
    const answer = await bridge.host('host.setup.get', {});
    return answer.ok ? answer.value : undefined;
  }, { topics: ['setup', 'team', 'plan'] }).value;
  // (an old problem is not shown again when the card is put away)
  const feedback = useFeedback();
  return {
    setup,
    said: feedback.said,
    fix: (id) => void bridge.host('host.setup.fix', { id }).then((answer) => feedback.tell(answer)),
    hide: () => (feedback.clear(), void bridge.host('host.setup.hide', {})),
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
export function SetupCard({ setup, said, onFix, onHide, onTeam }: { setup: ProjectSetup; said?: Said; onFix(id: string): void; onHide(): void; onTeam(): void }) {
  const todo = setup.items.filter((item) => item.state === 'todo');
  const notes = setup.items.filter((item) => item.state === 'note');
  const ok = setup.items.filter((item) => item.state === 'ok');
  return (
    <section className="dz setup" aria-label="Set up this project">
      <div className="dz-head">
        <h2>{todo.length ? `Set up this project · ${todo.length} to do` : 'This project is set up'}</h2>
        <span className="spacer" />
        <Button variant="link" onClick={setup.open && !todo.length ? () => onFix('done') : onHide}>
          {setup.open && !todo.length ? 'Close' : 'Not now'}
        </Button>
      </div>
      {[...todo, ...notes].map((item) => (
        <SetupRow key={item.id} item={item} onFix={onFix} onTeam={onTeam} />
      ))}
      <Feedback said={said} />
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
            <Button key={action.id} variant={index === 0 && item.state === 'todo' ? 'primary' : 'secondary'} onClick={() => (action.id === 'team' ? onTeam() : onFix(action.id))}>
              {action.label}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
