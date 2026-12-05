import * as path from 'node:path';
import type { Runtime, SharedReading } from '../../runtime/Runtime';
import { RUNTIME_REQUEST_NAMES, type RuntimeRequestName } from '../../shared/contracts/runtimeApi';
import { hostRequests, webviewToHostSchema, type HostRequestName } from '../../shared/contracts/webviewProtocol';
import { validate } from '../../shared/validate';
import { Questions } from './questions';
import { slowPress, slowRequest } from '../../plan/health';
import { EngineTestSlots } from './testSlots';
import { resolveParentPort, type MessagePortLike } from './parentTransport';
import { state } from './engineState';

/** The project engine's handling of messages from the main process and its windows (moved from src/app/engine/main.ts). */

export const parent = resolveParentPort();

/** This engine's side of the app's one limit on Relay's own test runs at once: the main process keeps the queue (`SlotQueue`). */
export const testSlots = new EngineTestSlots((message) => parent?.postMessage(message));
const watching = new Map<MessagePortLike, Map<string, () => void>>();
export const questions = new Questions(() => state.ports, { info: (event, facts) => state.log?.info(event, facts) });

async function answer(port: MessagePortLike, data: unknown): Promise<void> {
  const checked = validate(webviewToHostSchema, data);
  if (!checked.ok) {
    return;
  }
  const message = checked.value;
  if (message.type === 'answer') {
    questions.answer(message.id, message.value);
    return;
  }
  if (message.type === 'slow') {
    state.noteHealth(slowPress(message.route, message.ms));
    return;
  }
  if (message.type === 'failed') {
    state.log?.warn(message.fatal ? 'app.screen_broke' : 'app.screen_error', { route: message.route, kind: message.kind, where: message.where, fingerprint: message.fingerprint });
    state.noteHealth({
      kind: 'screen_broke',
      severity: message.fatal ? 'problem' : 'warning',
      what: message.fatal ? `The ${message.route} screen broke (${message.kind} at ${message.where}).` : `An error on the ${message.route} screen (${message.kind} at ${message.where}).`,
      count: 1,
      ids: [message.fingerprint],
    });
    return;
  }
  if (message.type === 'watch' || message.type === 'unwatch') {
    await state.started;
    // (a window closed or reloaded while the engine was starting: nothing is watched for it)
    if (!state.ports.includes(port)) {
      return;
    }
    const mine = watching.get(port) ?? new Map<string, () => void>();
    watching.set(port, mine);
    mine.get(message.view)?.();
    mine.delete(message.view);
    if (message.type === 'watch' && state.views) {
      mine.set(message.view, state.views.watch(message.view, (sent) => port.postMessage(sent), { window: true }));
    }
    return;
  }
  // (a place that shows the AI tools' models was opened, Subscriptions, the Agents page or a chat's picker: they are
  // read now when the last reading is old. Asked by name: the project page watches 'subs' and 'team' all the time)
  if (message.type === 'wantModels') {
    await state.started;
    state.wantModels();
    return;
  }
  if (message.type !== 'request') {
    return;
  }
  const runtime = await state.started;
  const began = Date.now();
  const response = await respond(runtime, message.name, message.params);
  port.postMessage({ type: 'response', id: message.id, response });
  const took = Date.now() - began;
  if (slowRequest(message.name, took)) {
    state.noteHealth({ kind: 'slow_screen', severity: 'warning', what: `A screen waited ${(took / 1000).toFixed(1)} s for ${message.name}.`, count: 1, ids: [message.name] });
  }
}

/** Checked against the contract, never thrown. */
async function respond(runtime: Runtime, name: string, params: unknown): Promise<unknown> {
  const handler = Object.hasOwn(state.screenHandlers, name) ? state.screenHandlers[name as HostRequestName] : undefined;
  if (handler) {
    const checked = validate(hostRequests[name as HostRequestName].params, params);
    if (!checked.ok) {
      return { ok: false, error: { code: 'invalid_params', issues: checked.issues } };
    }
    try {
      const value = await handler(checked.value);
      return value === undefined ? { ok: false, error: { code: 'not_found', issues: [] } } : { ok: true, value };
    } catch (error) {
      state.log?.warn('app.request_failed', { name, message: error instanceof Error ? error.message : String(error) });
      state.noteHealth({ kind: 'failed_request', severity: 'problem', what: `Relay's own code failed answering ${name}.`, count: 1, ids: [name] });
      return { ok: false, error: { code: 'failed', issues: [] } };
    }
  }
  if ((RUNTIME_REQUEST_NAMES as string[]).includes(name)) {
    return runtime.request(name as RuntimeRequestName, params);
  }
  // (what the VS Code side answered moves into the engine in stage 1, steps 3 and 4)
  return { ok: false, error: { code: 'unknown_request', issues: [] } };
}

/** Questions to the main process that wait for its answer (a file dialog), by id. */
const mainWaiting = new Map<number, (value: unknown) => void>();
export const pickFiles = (cwd: string | undefined) =>
  new Promise<string[]>((resolve) => {
    if (!parent) {
      return resolve([]);
    }
    const id = state.nextMain++;
    mainWaiting.set(id, (value) => resolve(Array.isArray(value) ? value.filter((file): file is string => typeof file === 'string' && path.isAbsolute(file)) : []));
    parent.postMessage({ type: 'pickFiles', id, cwd });
  });

/** Listens to the main process: `shutdownAndExit` is main.ts's own, as it waits on its start. */
export function listenToParent(shutdownAndExit: () => void): void {
  parent?.on('message', (event) => {
    const message = event.data as { type?: string };
    if (message?.type === 'port' && event.ports[0]) {
      const port = event.ports[0];
      state.ports.push(port);
      port.on('message', (incoming) => void answer(port, incoming.data));
      // (a window closed or reloaded: what it watched stops, and it is sent nothing more)
      port.on('close', () => {
        watching.get(port)?.forEach((stop) => stop());
        watching.delete(port);
        const idx = state.ports.indexOf(port);
        if (idx >= 0) {
          state.ports.splice(idx, 1);
        }
      });
      port.start();
      questions.joined(port);
    } else if (message?.type === 'busy?') {
      // (the main process asks before quitting: who is mid-step, as src/app/main/quitWait.ts counts it)
      const steps = state.midStepNow();
      parent?.postMessage({ type: 'busy', id: (event.data as { id?: unknown }).id, count: steps.length, steps });
    } else if (message?.type === 'mainAnswer') {
      const answer = event.data as { id?: number; value?: unknown };
      mainWaiting.get(answer.id as number)?.(answer.value);
      mainWaiting.delete(answer.id as number);
    } else if (message?.type === 'reader') {
      const was = state.reader;
      state.reader = (event.data as { reader?: unknown }).reader === true;
      if (state.reader && !was) {
        state.readNow();
      }
    } else if (message?.type === 'closeWarm') {
      // (the app's one warm-chat limit: these of this engine's idle chats are closed)
      const ids = (event.data as { ids?: unknown }).ids;
      state.closeWarm(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []);
    } else if (message?.type === 'testSlot') {
      // (the app's one limit on Relay's test runs: this run has its slot, or waits behind another)
      testSlots.told(event.data as { id?: unknown; granted?: unknown; behind?: unknown });
    } else if (message?.type === 'shown') {
      // (the window hidden, put in the Dock or brought back: its views wait while nobody can see them)
      state.windowShown = (event.data as { shown?: unknown }).shown !== false;
      state.views?.setShown(state.windowShown);
    } else if (message?.type === 'attended') {
      state.attend((event.data as { attended?: unknown }).attended === true);
    } else if (message?.type === 'reading') {
      state.takeReading((event.data as { reading: SharedReading }).reading);
    } else if (message?.type === 'sharedTeamChanged') {
      void state.started.then(() => state.externalTeamChanged()).catch(() => undefined);
    } else if (message?.type === 'quit') {
      shutdownAndExit();
    }
  });
}
