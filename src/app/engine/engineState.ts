import type { Runtime, SharedReading } from '../../runtime/Runtime';
import type { HostRequestName } from '../../shared/contracts/webviewProtocol';
import type { ViewHub } from '../../runtime/views/ViewHub';
import type { healthHost } from '../../plan/health';
import type { logTo } from './log';
import type { MessagePortLike } from './parentTransport';

/** The project engine's module state (src/app/engine/main.ts), as one object: main.ts reads and writes `state.x`. */
export const state = {
  // Windows can connect before the engine has started: their ports are taken at once, and answered once it has
  ports: [] as MessagePortLike[],
  ready: (() => undefined) as (runtime: Runtime) => void,
  started: undefined as unknown as Promise<Runtime>,
  /** The screens' own requests (`host.*`) the engine answers so far: the plan and the product run (stage 1, step 3). */
  screenHandlers: {} as Partial<Record<HostRequestName, (params: any) => Promise<unknown>>>,
  quit: (async () => undefined) as () => Promise<void>,
  log: undefined as ReturnType<typeof logTo> | undefined,
  /** What the engine has asked the owner and not yet had answered (the app's dialogs). */
  /** The views the screens are kept current with (A.6), and what each window watches. */
  views: undefined as ViewHub | undefined,
  /** Whether a window is shown, as the main process last said: a window's views are kept up to date only then (`ViewHub.setShown`). */
  windowShown: true,
  /** How many agents are mid-step (a turn under way); none until the engine has started. */
  busyNow: (() => 0) as () => number,
  /** The agents mid-step right now, by name (a live process with a reply running): what quitting for an update waits for. */
  midStepNow: (): string[] => [],
  /**
   * Whether this project reads the AI tools' models and usage on the timers (A.12): one project does, as the main
   * process says, and the others are given its readings. None reads until told, so a start never asks twice.
   */
  reader: false,
  readNow: (() => undefined) as () => void,
  /** Whether the window is showing or any project is at work, as the main process says (see readings.ts). */
  attend: (() => undefined) as (on: boolean) => void,
  /** A place that shows the AI tools' models was opened (`readings.modelsWanted`). */
  wantModels: (() => undefined) as () => void,
  /** Closes these idle chats: the main process asks, for the app's one warm-chat limit. */
  closeWarm: (() => undefined) as (ids: string[]) => void,
  takeReading: (() => undefined) as (reading: SharedReading) => void,
  /** Invalidates agent caches and refreshes `team` when another engine updates a shared agent. */
  externalTeamChanged: (() => undefined) as () => void,
  /** Relay watching itself: what is slow or broken on a screen is noted here (once the engine has started). */
  noteHealth: (() => undefined) as (finding: Parameters<ReturnType<typeof healthHost>['note']>[0]) => void,
  nextMain: 1,
  shuttingDown: false,
};
state.started = new Promise<Runtime>((resolve) => (state.ready = resolve));
