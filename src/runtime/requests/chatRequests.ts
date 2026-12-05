import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { RuntimeParams } from '../../shared/contracts/runtimeApi';
import { slimItem } from '../../shared/slim';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import type { Handlers, RuntimeDeps } from '../runtimeTypes';
import type { RuntimeHost } from '../runtimeHost';
import type { RequestParts } from './requestParts';

/** The runtime's answers to chat requests: the agents and chats, a chat's messages and answers, and moving a chat. */
export function chatRequests(rt: RuntimeHost, deps: RuntimeDeps, parts: RequestParts) {
  const journal = rt.journal;
  const sessions = rt.sessions;
  const { picked, uploadsDir: projectUploadsDir } = parts;
  return {
  'agents.list': () => deps.agents?.() ?? [],
  // (each says whether it holds anything to see: the chat list leaves out one that does not)
  'sessions.list': () => {
    const own = new Set(rt.projectChats.all());
    const shown = journal.shownSessionIds();
    return journal.listSessions().map((session) => ({ ...session, shows: shown.has(session.id), ...(own.has(session.id) ? { project: true } : {}) }));
  },
  'project.chat': (params) => rt.projectChats.ensure(params.cwd, params.agentName),
  'agent.chat': (params) => {
    const agent = deps.agents?.().find((candidate) => candidate.name === params.agentName);
    // (one opened this way and never written in: the same one, so pressing twice leaves no empty chats behind)
    const unused = journal.listSessions().find((session) => session.agentName === params.agentName && session.cwd === params.cwd && session.runner?.direct === true && session.state === 'stopped' && !rt.projectChats.is(session.id) && journal.listItems(session.id).every((item) => item.kind === 'notice'));
    if (unused) {
      return unused;
    }
    const made = sessions.openClosed({ agentName: params.agentName, runnerKind: agent?.runnerKind ?? 'generic', cwd: params.cwd });
    journal.setRunnerInfo(made.id, { runner: { ...(journal.getSession(made.id)?.runner ?? {}), direct: true } }, true);
    return journal.getSession(made.id);
  },
  'session.transcript': (params) => {
    const session = journal.getSession(params.sessionId);
    if (!session) {
      return undefined;
    }
    // (an open chat asks only for what was written since its newest item; the totals tell it if it missed anything)
    const items = params.afterUpdatedAt === undefined ? journal.listItems(session.id, params.afterOrdinal) : journal.listItemsSince(session.id, params.afterUpdatedAt);
    // (what the chat shows whole: its pictures, read back from their files. Never a step's: a long chat is hundreds,
    // and a step's output is read whole only when it is unfolded, by `session.item`)
    return { session, turns: journal.listTurns(session.id), items: items.map((item) => journal.full(params.slim ? slimItem(item) : item, { steps: false })), draft: journal.getDraft(session.id), total: journal.itemTotals(session.id) };
  },
  'session.item': (params) => ((item) => item && journal.full(item))(journal.getItem(params.sessionId, params.itemId)),
  'session.open': async (params) => {
    const agent = deps.agents?.().find((candidate) => candidate.name === params.agentName);
    const opened = await sessions.open({ agentName: params.agentName, runnerKind: agent?.runnerKind ?? 'generic', cwd: params.cwd });
    if (!opened.ok) {
      return opened;
    }
    await picked(opened.value.id, params);
    return journal.getSession(opened.value.id) as Session;
  },
  // Server-mode file path validation across all 5 message/answer RPCs (prevents forged host file paths and loads canonical .meta.json)
  ...(() => {
    const attachmentsDir = nodePath.join(rt.relayHome, 'attachments');
    const serverMode = () => process.env.RELAY_SERVER_MODE === '1';
    const isSafeRealPath = (candidate: string, rootDir: string): string | null => {
      try {
        const st = fs.lstatSync(candidate);
        if (!st.isFile()) {
          return null;
        }
        const realRoot = fs.realpathSync(rootDir);
        const realFile = fs.realpathSync(candidate);
        return realFile.startsWith(`${realRoot}${nodePath.sep}`) ? realFile : null;
      } catch {
        return null;
      }
    };
    const validateFiles = (
      files: { path: string; name: string; uploadId?: string; size?: number; sha256?: string }[] | undefined,
    ): Outcome<{ path: string; name: string; uploadId?: string; size?: number; sha256?: string }[] | undefined> => {
      if (!files?.length) {
        return ok(undefined);
      }
      const out: { path: string; name: string; uploadId?: string; size?: number; sha256?: string }[] = [];
      for (const file of files) {
        const underUploads = projectUploadsDir ? isSafeRealPath(file.path, projectUploadsDir) : null;
        if (underUploads) {
          const metaPath = nodePath.join(nodePath.dirname(underUploads), '.meta.json');
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { uploadId?: string; name?: string; size?: number; sha256?: string };
            if (typeof meta.uploadId === 'string' && typeof meta.name === 'string' && typeof meta.size === 'number' && typeof meta.sha256 === 'string') {
              out.push({ uploadId: meta.uploadId, path: underUploads, name: meta.name, size: meta.size, sha256: meta.sha256 });
              continue;
            }
          } catch {
            return refuse('conflict', `Uploaded file metadata is missing or invalid for ${file.name}.`);
          }
          return refuse('conflict', `Uploaded file metadata is invalid for ${file.name}.`);
        }
        if (serverMode()) {
          const underAttachments = isSafeRealPath(file.path, attachmentsDir);
          if (underAttachments) {
            out.push({ path: underAttachments, name: file.name });
            continue;
          }
          return refuse('conflict', `Attached file "${file.name}" must be uploaded through Relay.`);
        }
        out.push(file);
      }
      return ok(out);
    };
    const validateAnswer = <T extends Record<string, unknown>>(answer: T): Outcome<T> => {
      const files = 'files' in answer ? (answer.files as Parameters<typeof validateFiles>[0]) : undefined;
      if (!files?.length) {
        return ok(answer);
      }
      const checked = validateFiles(files);
      if (!checked.ok) {
        return checked;
      }
      return ok({ ...answer, files: checked.value });
    };
    return {
      // A new chat with its first message: the chat and the message are written and this answers; its agent is
      // started behind it and the message goes when it is live (what the owner picked for it is set first)
      'session.start': (params: RuntimeParams<'session.start'>) => {
        const checked = validateFiles(params.files);
        if (!checked.ok) {
          return checked;
        }
        const agent = deps.agents?.().find((candidate) => candidate.name === params.agentName);
        return sessions.openWith({ agentName: params.agentName, runnerKind: agent?.runnerKind ?? 'generic', cwd: params.cwd }, { source: 'user', text: params.text, images: params.images, files: checked.value }, (sessionId) => picked(sessionId, params));
      },
      // A chat whose agent was closed (marked done, or idle for a while) starts it again for a message: the
      // message is in the chat at once, and is sent when its agent is live (`sendWhenLive`)
      'session.send': (params: RuntimeParams<'session.send'>) => {
        const checked = validateFiles(params.files);
        if (!checked.ok) {
          return checked;
        }
        return sessions.sendWhenLive(params.sessionId, { source: 'user', text: params.text, images: params.images, files: checked.value });
      },
      'session.interrupt': (params: RuntimeParams<'session.interrupt'>) => {
        const checked = validateFiles(params.files);
        if (!checked.ok) {
          return checked;
        }
        const dispatch = rt.orchestrator.currentDispatch(params.sessionId);
        return sessions.interrupt(params.sessionId, { text: params.text, images: params.images, files: checked.value, onTask: !!dispatch && (dispatch.state === 'ready' || dispatch.state === 'starting') });
      },
      'session.stop': async (params: RuntimeParams<'session.stop'>) => {
        const stopped = await sessions.stop(params.sessionId);
        return stopped.ok ? { stopped: stopped.value !== undefined } : stopped;
      },
      'session.takeBack': (params: RuntimeParams<'session.takeBack'>) => {
        const text = journal.dropQueued(params.sessionId, params.turnId);
        return text === undefined ? refuse('conflict', 'It has been sent already.') : { text };
      },
      'session.continue': (params: RuntimeParams<'session.continue'>) => {
        const waiting = sessions.continueQueue(params.sessionId);
        return waiting.ok ? { waiting: waiting.value } : waiting;
      },
      'session.answer': (params: RuntimeParams<'session.answer'>) => {
        const checked = validateAnswer(params.answer);
        if (!checked.ok) {
          return checked;
        }
        return sessions.answer(params.sessionId, params.questionId, checked.value);
      },
      'session.answers': (params: RuntimeParams<'session.answers'>) => {
        const normalized: typeof params.answers = [];
        for (const entry of params.answers) {
          if ('skip' in entry.answer || 'cancel' in entry.answer) {
            normalized.push(entry);
            continue;
          }
          const checked = validateAnswer(entry.answer);
          if (!checked.ok) {
            return checked;
          }
          normalized.push({ questionId: entry.questionId, answer: checked.value });
        }
        return sessions.answerAll(params.sessionId, normalized);
      },
    };
  })(),
  'needs.dismiss': (params) => rt.dismissNeed(params, 'owner'),
  'session.fresh': (params) => sessions.startFresh(params.sessionId),
  'session.setOption': async (params) => {
    const set = await sessions.setOption(params.sessionId, params.optionId, params.value);
    return set.ok ? journal.getSession(params.sessionId) : set;
  },
  'session.move': (params) => sessions.moveChat(params.sessionId, params.runner, params.model),
  } satisfies Partial<Handlers>;
}
