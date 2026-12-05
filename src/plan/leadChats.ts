import * as nodePath from 'node:path';
import type { RelayActions } from '../runtime/orchestration/relayActions';
import { chatTitle } from '../shared/title';
import type { PutCard } from './leadCards';
import { names, refused, said, type LeadShared } from './leadTypes';

/** Lead's tools for the project's other chats: each acts as the chat's own button does. */
export function chatActions({ runtime, rootOf, tell, request }: LeadShared, card: PutCard): Pick<RelayActions, 'chats' | 'dismissNeed'> {
  /**
   * The project's chats Lead manages: those in its folder, and the helpers of Lead's own chats and of the project's
   * slice jobs (a helper works in a copy of its own, so its folder is not the project's), each with who started it.
   */
  const chatsOf = (lead?: string) => {
    const root = rootOf();
    const every = runtime.journal.listSessions();
    const byId = new Map(every.map((session) => [session.id, session]));
    const own = every.filter((session) => session.dispatchId === null && (!root || !session.cwd || nodePath.resolve(session.cwd) === nodePath.resolve(root) || session.cwd.startsWith(root + nodePath.sep)));
    const mine = new Set(own.map((session) => session.id));
    /** Who started a helper: the chat it helps (its parent, or its job's chat in charge), and the slice that job builds. */
    const startedBy = (session: (typeof every)[number]) => {
      const dispatch = session.dispatchId ? runtime.orchestration.getDispatch(session.dispatchId) : undefined;
      const task = dispatch && runtime.orchestration.getTask(dispatch.taskId);
      const run = task && runtime.orchestration.getRun(task.runId);
      const parent = byId.get(session.parentSessionId ?? run?.coordinatorSessionId ?? '');
      return { parent, specPath: run?.specPath ?? null };
    };
    const helpers = every
      .filter((session) => !mine.has(session.id) && (session.dispatchId !== null || session.parentSessionId !== null))
      .flatMap((session) => {
        const { parent, specPath } = startedBy(session);
        // (Lead's own chats are those with Lead, or the one it is in)
        const ofLead = !!parent && mine.has(parent.id) && (parent.agentName === leadName(lead) || parent.id === lead);
        return ofLead || specPath ? [{ ...session, startedBy: specPath ? `the job building ${nodePath.basename(specPath)}` : `${parent?.agentName ?? 'an agent'} in "${parent ? titleOf(parent) : ''}"` }] : [];
      });
    return [...own.map((session) => ({ ...session, startedBy: undefined as string | undefined })), ...helpers];
  };
  const leadName = (lead?: string) => (lead ? (runtime.journal.getSession(lead)?.agentName ?? 'Lead') : 'Lead');
  const titleOf = (session: { id: string; agentName: string; runner: Record<string, unknown> | null }) => chatTitle(session) ?? `${session.agentName}'s chat`;

  return {
    async chats(who, input) {
      const all = chatsOf(who.sessionId);
      if (input.do === 'list') {
        const rows = all.filter((session) => session.id !== who.sessionId);
        return said(rows.length ? rows.map((session) => `- ${session.id}: "${titleOf(session)}" with ${session.agentName}, ${session.state}${session.runner?.done ? ', done' : ''}${session.startedBy ? `, a helper started by ${session.startedBy}` : ''}`).join('\n') : 'There are no other chats in this project.');
      }
      if (input.do === 'stop_run') {
        if (!input.run) {
          return refused('say which run to stop (run)');
        }
        const problem = await request('run.stop', { runId: input.run });
        return problem ? refused(problem) : said(tell(who.sessionId, { kind: 'chat', title: input.run, did: 'stopped every agent of the job behind' }));
      }
      const wanted = input.chats ?? [];
      if (!wanted.length) {
        return refused('say which chats, by their ids as list gives them (chats)');
      }
      const picked = wanted.map((id) => all.find((session) => session.id === id || titleOf(session).toLowerCase() === id.trim().toLowerCase()));
      const missing = wanted.filter((_id, index) => !picked[index]);
      if (missing.length) {
        return refused(`there is no chat ${names(missing)} in this project. Use list to see them`);
      }
      const chats = picked as NonNullable<(typeof picked)[number]>[];
      if (chats.some((session) => session.id === who.sessionId) && input.do !== 'read') {
        return refused('that is this chat, your own: it is not changed from inside it');
      }
      if (input.do === 'read') {
        const items = runtime.journal.listItems(chats[0].id).filter((item) => (item.kind === 'user_message' || item.kind === 'assistant_message') && !item.hidden).slice(-12);
        return said(items.length ? items.map((item) => `${item.kind === 'user_message' ? String(item.payload.from ?? 'The user') : chats[0].agentName}: ${String(item.payload.text ?? '').slice(0, 1500)}`).join('\n\n') : 'Nothing has been said in it yet.');
      }
      if (input.do === 'delete') {
        const one = chats.length === 1;
        const titles = names(chats.map((session) => `"${titleOf(session)}"`));
        return card(who, { steps: chats.map((session) => ({ do: 'chat_delete', sessionId: session.id })), what: `delete the chat${one ? '' : 's'} ${titles}`, did: `The chat${one ? '' : 's'} ${titles} ${one ? 'is' : 'are'} deleted`, yes: 'Delete', no: 'Keep' }, `Delete the chat${one ? '' : 's'} ${titles}? Their messages and the records of their jobs go; your files are not touched.`);
      }
      if (input.do === 'undo') {
        if (!input.path) {
          return refused('say which file to put back (path)');
        }
        return card(who, { steps: chats.map((session) => ({ do: 'chat_undo', sessionId: session.id, path: input.path as string })), what: `undo the changes ${titleOf(chats[0])} made to ${input.path}`, did: `${input.path} is back as it was before that chat changed it`, yes: 'Undo them', no: 'Keep them' }, `Undo the changes the chat "${titleOf(chats[0])}" made to ${input.path}? This cannot be undone.`);
      }
      const did: string[] = [];
      for (const session of chats) {
        const title = titleOf(session);
        let problem: string | null = null;
        let line = '';
        let to: string | undefined;
        switch (input.do) {
          case 'stop':
            problem = await request('session.stop', { sessionId: session.id });
            line = 'stopped';
            break;
          case 'steer':
          case 'tell': {
            if (!input.text?.trim()) {
              return refused('say what to tell it (text)');
            }
            if (input.do === 'steer') {
              await request('session.stop', { sessionId: session.id });
            }
            if (!runtime.sessions.isLive(session.id)) {
              const resumed = await runtime.sessions.resume(session.id);
              problem = resumed.ok ? null : (resumed.detail ?? 'it could not be started again');
            }
            const sent = problem ? undefined : runtime.sessions.send(session.id, { source: 'system', from: who.agent, text: input.text.trim() });
            problem = problem ?? (sent && !sent.ok ? (sent.detail ?? 'the message could not be sent') : null);
            line = input.do === 'steer' ? 'stopped and redirected' : 'wrote in';
            break;
          }
          case 'fresh':
            problem = await request('session.fresh', { sessionId: session.id });
            line = 'started fresh';
            break;
          case 'move':
            if (!input.runner) {
              return refused('say which AI tool to move it to (runner), and the model if not its usual one');
            }
            problem = await request('session.move', { sessionId: session.id, runner: input.runner, ...(input.model ? { model: input.model } : {}) });
            line = 'moved';
            to = `${input.runner}${input.model ? ` · ${input.model}` : ''}`;
            break;
          case 'option':
            if (!input.option || input.value === undefined) {
              return refused('say which of its picker\'s options (option, as "model" or "effort") and to what (value)');
            }
            problem = await request('session.setOption', { sessionId: session.id, optionId: input.option, value: input.value });
            line = `set ${input.option} to ${input.value} in`;
            break;
          case 'title':
            problem = await request('session.setTitle', { sessionId: session.id, title: input.text ?? '' });
            line = 'renamed';
            to = `"${input.text ?? ''}"`;
            break;
          case 'done':
          case 'reopen':
            problem = await request('session.setDone', { sessionId: session.id, done: input.do === 'done' });
            line = input.do === 'done' ? 'marked done' : 'opened again';
            break;
          case 'close':
            problem = await request('session.close', { sessionId: session.id });
            line = 'closed';
            break;
          case 'resume':
            problem = await request('session.resume', { sessionId: session.id });
            line = 'started again';
            break;
          case 'continue':
            problem = await request('session.continue', { sessionId: session.id });
            line = 'let the waiting messages run in';
            break;
          case 'keep':
            problem = await request('session.keep', { sessionId: session.id, ...(input.path ? { path: input.path } : {}) });
            line = `kept the changes${input.path ? ` to ${input.path}` : ''} of`;
            break;
        }
        if (problem) {
          return refused(`${did.length ? `${names(did)} went through, but ` : ''}"${title}": ${problem}`);
        }
        did.push(tell(who.sessionId, { kind: 'chat', title, did: line, ...(to ? { to } : {}) }));
      }
      return said(did.join(' '));
    },

    async dismissNeed(who, input) {
      const session = chatsOf(who.sessionId).find((one) => one.id === input.chat || titleOf(one).toLowerCase() === input.chat.trim().toLowerCase());
      if (!session) {
        return refused(`there is no chat ${input.chat} in this project. Use chat_manage's list to see them`);
      }
      const done = runtime.dismissNeed({ sessionId: session.id, ...(input.question ? { questionId: input.question } : {}) }, 'lead');
      return done.ok ? said(tell(who.sessionId, { kind: 'chat', title: titleOf(session), did: 'dismissed the problem card of' })) : refused(done.detail ?? 'it could not be dismissed');
    },
  };
}
