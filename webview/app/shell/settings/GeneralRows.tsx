import { useCallback, useEffect, useRef, useState } from 'react';
import { readySaid } from '../../../../src/shared/core';
import type { CoreView } from '../../../../src/shared/contracts/core';
import type { ProjectSetup } from '../../../../src/shared/contracts/projectSetup';
import type { Bridge } from '../../bridge';
import { Button } from '../../Button';
import { Box, Disclosure, Label, Setting, Spinner, Switch } from '../../kit';
import {
  normalizeNotificationPrefs,
  type NotificationEvent,
  type NotificationEventPrefs,
} from '../../../../src/shared/notifications';
import { FieldRow } from '../FieldRow';
import { useFeedback } from '../../feedback';
import type { Theme } from '../../../../src/shared/contracts/webviewProtocol';
import { ServerStatusRow, ServerStatusRows, StagedUploadsRow, useServerStatus } from './ServerTab';

/**
 * Ready to build (docs/plans/relay-core.md, rule 4): whether the project can be installed and tested in a fresh copy,
 * as one row in Project Settings. Its words are THE sentence (`readySaid`), which Relay's note in the project's
 * chat is made from too; what can be done about it is beside it. Nothing is shown while the new core is off.
 */
export function ReadyRow({ core, now, onDo, field }: { core: CoreView | undefined; now: number; onDo(what: 'run' | 'fix'): void; /** As a hairline `field` row (Project Settings, Approach B) rather than a kit setting. */ field?: boolean }) {
  const ready = readySaid(core, now);
  if (!ready) {
    return null;
  }
  const Each = field ? FieldRow : Setting;
  return (
    <Each name={ready.head} help={ready.rest || undefined}>
      <div className="k-line">
        {ready.working ? <Spinner label="Checking" /> : null}
        {ready.state === 'not_ready' && !ready.working ? <Button onClick={() => onDo('fix')}>Ask Lead to fix it</Button> : null}
        {ready.state !== 'checking' && !ready.working ? <Button onClick={() => onDo('run')}>Check again</Button> : null}
      </div>
    </Each>
  );
}

/** Settings: what is left to set up in this project and what Relay noticed about itself, and what the owner has allowed. Agents, knowledge, usage and the worktrees (on the Git page) have sections of their own. */
export type AppPrefs = { startAtLogin: boolean; notify: boolean; notifyEvents?: NotificationEventPrefs };

export function useAppPrefs(bridge: Bridge, projectId?: string) {
  const feedback = useFeedback();
  const [appPrefs, setAppPrefs] = useState<AppPrefs | null | undefined>(undefined);
  const scopeSeqRef = useRef(0);
  const readSeqRef = useRef(0);
  const readPrefs = useCallback(() => {
    const scopeSeq = scopeSeqRef.current;
    const readSeq = ++readSeqRef.current;
    void bridge.host('host.app.get', {}).then((answer) => {
      if (scopeSeq === scopeSeqRef.current && readSeq === readSeqRef.current && answer.ok) {
        setAppPrefs(answer.value);
      }
    });
  }, [bridge]);
  useEffect(() => {
    const scopeSeq = ++scopeSeqRef.current;
    const readSeq = ++readSeqRef.current;
    setAppPrefs(undefined);
    feedback.clear();
    void bridge.host('host.app.get', {}).then((answer) => {
      if (scopeSeq === scopeSeqRef.current && readSeq === readSeqRef.current && answer.ok) {
        setAppPrefs(answer.value);
      }
    });
    return () => {
      scopeSeqRef.current += 1;
      readSeqRef.current += 1;
    };
  }, [bridge, projectId]);
  const choosePref = (key: 'startAtLogin' | 'notify', on: boolean) => {
    const scopeSeq = scopeSeqRef.current;
    feedback.clear();
    readSeqRef.current += 1;
    setAppPrefs((now) => (now ? { ...now, [key]: on } : now));
    void bridge.host('host.app.set', { [key]: on }).then((answer) => {
      if (scopeSeq !== scopeSeqRef.current) {
        return;
      }
      const problem = !answer.ok ? (answer.error?.issues?.[0] ?? 'Could not save setting.') : answer.value?.problem;
      if (problem) {
        feedback.fail(problem);
        readPrefs();
      } else {
        feedback.clear();
      }
    });
  };
  const chooseNotifyEvent = (event: NotificationEvent, on: boolean) => {
    const scopeSeq = scopeSeqRef.current;
    feedback.clear();
    readSeqRef.current += 1;
    setAppPrefs((now) =>
      now
        ? {
            ...now,
            notifyEvents: { ...normalizeNotificationPrefs(now.notifyEvents), [event]: on },
          }
        : now,
    );
    void bridge.host('host.app.set', { notifyEvents: { [event]: on } }).then((answer) => {
      if (scopeSeq !== scopeSeqRef.current) {
        return;
      }
      const problem = !answer.ok ? (answer.error?.issues?.[0] ?? 'Could not save notification setting.') : answer.value?.problem;
      if (problem) {
        feedback.fail(problem);
        readPrefs();
      } else {
        feedback.clear();
      }
    });
  };
  return { appPrefs, choosePref, chooseNotifyEvent, feedback };
}

export function useThemePref(bridge: Bridge) {
  // The app's theme: undefined until it has been read, null inside VS Code, whose own theme decides. General is left out
  // only when there is none to pick, never while it is being read (the engine may still be starting)
  const [theme, setTheme] = useState<Theme | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    void bridge.host('host.theme.get', {}).then((answer) => {
      if (!cancelled && answer.ok) {
        setTheme(answer.value.theme);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [bridge]);
  const chooseTheme = (value: Theme) => (setTheme(value), bridge.host('host.theme.set', { theme: value }));
  return { theme, chooseTheme };
}

export function SetupBanner({ setup, onSetupFix, onSetupHide }: { setup: ProjectSetup | undefined; onSetupFix(id: string): void; onSetupHide(): void }) {
  const todo = setup?.root ? setup.items.filter((item) => item.state === 'todo') : [];
  if (!todo.length) {
    return null;
  }
  return (
    <>
      <Label end={<b>{todo.length}</b>}>Left to set up in this project</Label>
      {todo.map((item) => (
        <Box key={item.id}>
          <b>{item.title}</b>
          <span className="rl-muted">{item.detail}</span>
          <div className="k-line">
            {item.actions.slice(0, 2).map((action, index) => (
              <Button key={action.id} variant={index === 0 ? 'primary' : 'secondary'} onClick={() => onSetupFix(action.id)}>
                {action.label}
              </Button>
            ))}
          </div>
        </Box>
      ))}
      {!setup?.hidden ? (
        <div className="k-line">
          <Button variant="link" onClick={onSetupHide}>
            Not now: stop counting these
          </Button>
        </div>
      ) : null}
    </>
  );
}

/** The four app themes, each previewed by its own swatch card (`gs-sw`, coloured in app.css). */
export const THEMES: { value: Theme; label: string }[] = [
  { value: 'original', label: 'Original' },
  { value: 'graphite', label: 'Graphite' },
  { value: 'midnight', label: 'Midnight' },
  { value: 'carbon', label: 'Carbon' },
];

/** Global Settings › General's rows (Approach B hairline `field` rows); the caller puts them in `FieldRows`. */
export function GlobalGeneralRows({ hasServerStatus, serverStatus, theme, appPrefs, onChooseTheme, onTogglePref }: { hasServerStatus: boolean; serverStatus?: ReturnType<typeof useServerStatus>; theme: Theme | null | undefined; appPrefs: AppPrefs | null | undefined; onChooseTheme(value: Theme): void; onTogglePref(key: 'startAtLogin', on: boolean): void }) {
  return (
    <>
      {theme ? (
        <FieldRow name="Theme" help="Four dark themes; changes at once">
          <div className="gs-swgrid" role="group" aria-label="Theme">
            {THEMES.map(({ value, label }) => (
              <button key={value} type="button" className="gs-sw" data-preview={value} aria-pressed={theme === value} onClick={() => onChooseTheme(value)}>
                <span className="gs-sw-p" aria-hidden="true">
                  <i />
                  <b>
                    <span />
                    <span />
                    <span />
                  </b>
                </span>
                <span className="gs-sw-n">{label}</span>
              </button>
            ))}
          </div>
        </FieldRow>
      ) : null}
      {hasServerStatus ? (
        serverStatus ? (
          <ServerStatusRows state={serverStatus} />
        ) : (
          <ServerStatusRow />
        )
      ) : appPrefs ? (
        <FieldRow name="Start Relay when you log in" help="Relay waits in the menu bar, so agents can carry on with work cut off when the Mac last stopped.">
          <Switch label="Start at log-in" on={appPrefs.startAtLogin} onChange={(on) => onTogglePref('startAtLogin', on)} />
        </FieldRow>
      ) : null}
    </>
  );
}

export function ProjectGeneralRows({ core, now, projectId, usesBrowserFileUpload, appPrefs, onBaseline, onRemove }: { core?: CoreView; now: number; projectId?: string; usesBrowserFileUpload: boolean; appPrefs: AppPrefs | null | undefined; onBaseline(what: 'run' | 'fix'): void; onRemove?(): void }) {
  return (
    <>
      {core?.on ? <ReadyRow core={core} now={now} onDo={onBaseline} field /> : null}
      {usesBrowserFileUpload && projectId ? <StagedUploadsRow key={projectId} projectId={projectId} now={now} /> : null}
      {appPrefs && onRemove ? (
        // (rare, and it cannot be undone from here: the button waits behind Show)
        <FieldRow name="Remove this project from Relay" help="Rare. Its folder isn’t touched">
          <div className="ps-ctl">
            <Disclosure label="Show" openLabel="Hide">
              <div className="ps-more">
                <p>Its chats, roadmap and records are kept: adding the folder again brings them back.</p>
                <div className="k-line">
                  <Button variant="danger" onClick={onRemove}>
                    Remove…
                  </Button>
                </div>
              </div>
            </Disclosure>
          </div>
        </FieldRow>
      ) : null}
    </>
  );
}
