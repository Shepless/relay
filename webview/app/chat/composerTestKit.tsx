import type { Session } from '../../../src/shared/contracts/journal';
import type { Work } from '../../../src/shared/contracts/dashboard';
import { connect, type RelayAppApi } from '../bridge';
import type { ChatInside } from './ChatView';
import { FakeNode } from './composerDomTestKit';

// The bridge harness and session fixtures the composer tests share. A plain module, imported, never copied.

export function setTextareaValue(textarea: FakeNode, text: string) {
  const protoDescriptor = Object.getOwnPropertyDescriptor(FakeNode.prototype, 'value');
  if (protoDescriptor?.set) {
    protoDescriptor.set.call(textarea, text);
  } else {
    textarea.value = text;
  }
  textarea.selectionStart = text.length;
  textarea.selectionEnd = text.length;
  textarea.dispatchEvent({ type: 'input', bubbles: true });
}

export const flushMicrotasks = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
};

export function makeSession(id: string, agentName = 'Lead'): Session {
  return {
    id,
    agentName,
    runnerKind: 'claude',
    runnerSessionId: `r-${id}`,
    worktreeId: null,
    parentSessionId: null,
    dispatchId: null,
    state: 'idle',
    cwd: '/work/project',
    runner: null,
    baseTree: null,
    createdAt: 1,
    updatedAt: 1,
    doneAt: null,
  };
}

export const makeWork = (sessionId: string): Work => ({
  sessionId,
  title: 'Chat',
  runId: null,
  active: false,
  root: { sessionId, agent: 'Lead', headline: null, state: 'idle', activity: '', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children: [] },
  loops: [],
  updatedAt: 1,
  stage: 'your_turn',
  why: '',
  asks: false,
  asking: [],
  startedAt: 1,
  endedAt: null,
});

export const INSIDE: ChatInside = {
  started: () => undefined,
  openChat: () => undefined,
  openJob: () => undefined,
  openFile: () => undefined,
};

export interface HarnessOptions {
  drafts?: Record<string, string>;
  holdTranscripts?: boolean;
  sendOk?: boolean;
}

export function createBridgeHarness(opts: HarnessOptions = {}) {
  let deliver: (data: unknown) => void = () => undefined;
  const serverDrafts = new Map<string, string>(Object.entries(opts.drafts ?? {}));
  const setDraftCalls: { sessionId: string; text: string }[] = [];
  const pendingTranscripts: { id: number; sessionId: string; reply: () => void }[] = [];
  const holdTranscripts = { current: Boolean(opts.holdTranscripts) };
  const sendOk = { current: opts.sendOk ?? true };

  const line: RelayAppApi = {
    getState: () => undefined,
    setState: () => undefined,
    onMessage: (handler) => {
      deliver = handler;
    },
    postMessage: (raw) => {
      const msg = raw as { type: string; id?: number; name?: string; params?: any };
      if (msg.type !== 'request' || typeof msg.id !== 'number') {
        return;
      }
      const id = msg.id;
      const respond = (value: unknown) => {
        queueMicrotask(() => deliver({ type: 'response', id, response: { ok: true, value } }));
      };
      switch (msg.name) {
        case 'agents.list':
          respond([{ name: 'Lead', icon: 'compass', isDefault: true, plain: false, runsOn: 'Claude Code', model: null, fallbacks: [] }]);
          break;
        case 'host.team.get':
          respond({ runners: ['Claude Code'], agents: [{ name: 'Lead' }], catalog: {} });
          break;
        case 'host.said.get':
          respond({ messages: [] });
          break;
        case 'session.workers':
          respond([]);
          break;
        case 'session.work':
          respond(makeWork(String(msg.params.sessionId)));
          break;
        case 'session.setDraft':
          setDraftCalls.push({ sessionId: msg.params.sessionId, text: msg.params.text });
          serverDrafts.set(msg.params.sessionId, msg.params.text);
          respond({});
          break;
        case 'session.send':
        case 'session.interrupt':
          if (sendOk.current) {
            respond({ accepted: true });
          } else {
            queueMicrotask(() => deliver({ type: 'response', id, response: { ok: false, error: { code: 'refused', issues: ['Agent unavailable.'] } } }));
          }
          break;
        case 'session.transcript': {
          const sid = String(msg.params.sessionId);
          const reply = () =>
            respond({
              session: makeSession(sid, sid === 's2' ? 'Coder' : 'Lead'),
              turns: [],
              items: [],
              draft: serverDrafts.get(sid) ?? '',
              total: { items: 0, revisions: 0 },
            });
          if (holdTranscripts.current) {
            pendingTranscripts.push({ id, sessionId: sid, reply });
          } else {
            reply();
          }
          break;
        }
        default:
          respond({});
      }
    },
  };

  const bridge = connect(line);
  return {
    bridge,
    serverDrafts,
    setDraftCalls,
    holdTranscripts,
    sendOk,
    flushTranscripts(sessionId?: string) {
      for (let i = pendingTranscripts.length - 1; i >= 0; i--) {
        if (!sessionId || pendingTranscripts[i].sessionId === sessionId) {
          const [item] = pendingTranscripts.splice(i, 1);
          item.reply();
        }
      }
    },
  };
}
