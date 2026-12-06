import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { TOUCHED_NOTICE, type Touch } from '../../shared/touched';
import type { Session } from '../../shared/contracts/journal';
import type { ToolServerHandlers } from '../mcp/ToolServer';
import { callTool, describeTools, type ToolContext } from '../orchestration/tools';
import { recordsRoot } from '../records';
import { chatHistory } from '../sessions/history';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import { ok, refuse, type RuntimeLog } from '../store/StoreCore';
import type { RuntimeHost } from '../runtimeHost';
import type { RuntimeDeps } from '../runtimeTypes';
import { answerConsult } from '../openQuestions';
import { checkAndTell } from '../sliceEnd';

/** What agents' tools are given (`this.tools`): the orchestrator, the caller's chat, and each procedure a tool runs. */
export function toolContext(rt: RuntimeHost, deps: RuntimeDeps, parts: { log: RuntimeLog; clock: { now(): number }; roadmapOf: (project: string | undefined) => string | undefined }): ToolContext {
  const { log, clock, roadmapOf } = parts;
  /** The project a session belongs to: the checkout its worktree came from, else its own folder. */
  const projectOf = (session: Session): string => (session.worktreeId ? rt.worktrees?.get(session.worktreeId)?.repoRoot : undefined) ?? session.cwd ?? process.cwd();
  const maxDepth = deps.limits?.maxDepth ?? 2;
  return {
    orchestrator: rt.orchestrator,
    session: (id) => rt.journal.getSession(id),
    relay: () => rt.relayActions,
    readOnly: (session) => {
      if (session.runner?.lookOnly) {
        return true;
      }
      const wanted = deps.settingsFor?.(session);
      return !session.runner?.mayChange && (rt.newCore.looksOnly(session) || wanted?.access === 'read' || (wanted?.access === undefined && wanted?.readOnly === true));
    },
    // (the agent in charge, the team's default agent, in a chat of its own: the one given what changes how the
    // project runs and is built, its settings, and the owner's go; never a helper, nor an agent only asked to look)
    leads: (session) => session.dispatchId === null && !session.runner?.lookOnly && (deps.agents?.() ?? []).some((agent) => agent.name === session.agentName && agent.isDefault === true),
    knowledge: (session) => deps.knowledgeFor?.(session) ?? [],
    propose: (caller, input) => {
      const session = rt.journal.getSession(caller);
      const proposal = rt.orchestration.createProposal({ ...input, agent: session?.agentName ?? 'An agent', sessionId: session?.id ?? null });
      log.info('knowledge.proposed', { sessionId: caller, kind: input.kind });
      // Added to the project's knowledge at once, not asked about: the owner removes what they do not want from the
      // Knowledge screen. Only one that could not be written is kept as a suggestion to deal with there.
      if (deps.applyProposal) {
        void deps
          .applyProposal(proposal)
          .then((problem) => (problem ? log.warn('knowledge.proposal_not_added', { proposalId: proposal.id }) : void rt.orchestration.resolveProposal(proposal.id, 'accepted')))
          .catch(() => log.warn('knowledge.proposal_not_added', { proposalId: proposal.id }));
      }
      return ok({ proposalId: proposal.id, next: 'Noted in the project\'s knowledge. Carry on with your task.' });
    },
    // (an agent's own chat, read back: what was said in it before it was started fresh)
    history: (caller, input) => (rt.journal.getSession(caller) ? ok(chatHistory(rt.journal.listItems(caller), input) as unknown as Record<string, unknown>) : refuse('not_found', 'this chat is no longer here')),
    recordDelivery: (sessionId, pack) => rt.orchestration.recordKnowledgeDelivery({ sessionId, packName: pack.name, packHash: pack.hash, characters: pack.text.length }),
    procedures: {
      // A builder ticks a task of its slice's plan as it finishes it
      taskDone: (caller, input) => {
        const runId = rt.orchestrator.runOfWorker(caller);
        const record = runId ? rt.sliceRecords.ofRun(runId) : undefined;
        if (!runId || !record) {
          return refuse('conflict', 'your task is not part of a roadmap slice, so it has no plan to tick');
        }
        const tasks = deps.acceptance?.tasks?.({ root: record.project, specPath: record.specPath }) ?? [];
        if (input.task > tasks.length) {
          return refuse('not_found', tasks.length ? `the plan lists ${tasks.length} task${tasks.length === 1 ? '' : 's'}; there is no task ${input.task}` : 'the plan lists no tasks');
        }
        rt.sliceRecords.taskDone(runId, input.task, rt.journal.getSession(caller)?.agentName ?? '');
        return ok({ next: 'Ticked. Carry on.' });
      },
      // A quick question to another agent: it looks and answers, held to read only; the answer comes back as mail
      consult: (caller, input) => {
        const session = rt.journal.getSession(caller);
        if (!session) {
          return refuse('not_found', `session ${caller} does not exist`);
        }
        // (an agent that was itself only asked a question answers it: it does not pass the question on, so questions cannot go round in circles)
        if (session.runner?.lookOnly) {
          return refuse('conflict', 'you were asked a question and can only answer it; say in your answer what you could not find out');
        }
        const allowed = rt.orchestrator.mayGive(caller, input.agent);
        if (!allowed.ok) {
          return allowed;
        }
        // A short job of its own, so nothing it leaves behind (an unanswered question) gets in the way of the asker's real job
        const created = rt.orchestrator.runCreate(caller, { objective: `A question for ${input.agent}` });
        if (!created.ok) {
          return created;
        }
        const run = rt.orchestration.getRun(created.value.runId as string) as NonNullable<ReturnType<OrchestrationStore['getRun']>>;
        const started = rt.orchestrator.startTask(run, {
          title: `Question from ${session.agentName}`,
          spec: [`${session.agentName} asks you a question. Look at whatever you need to answer it well. Do not change any file and do not start any work: only answer.`, input.question, 'Put your answer in the summary of your report (report_done).'].join('\n\n'),
          role: 'other',
          agent: input.agent,
          lookOnly: true,
          // (where the asker is working, with its files as they are now: not a fresh copy of the last commit)
          worktree: 'current',
        });
        if (!started.ok) {
          rt.orchestration.setRunState(run.id, 'stopped');
          return started;
        }
        answerConsult(rt, run.id, input.agent, started.value.ended);
        log.info('consult.started', { runId: run.id, taskId: started.value.taskId });
        return ok({ taskId: started.value.taskId, next: `${input.agent} is looking into it. The answer arrives as a message; carry on with what does not depend on it, or end your turn.` });
      },
      check: (caller, input) => {
        const run = rt.orchestration.getRun(input.runId);
        if (!run || run.coordinatorSessionId !== caller) {
          return refuse('conflict', `run ${input.runId} is not a run of yours`);
        }
        const worktree = run.worktreeId ? rt.worktrees?.get(run.worktreeId) : undefined;
        const cwd = worktree?.state === 'ready' ? worktree.path : (rt.journal.getSession(caller)?.cwd ?? process.cwd());
        checkAndTell(rt, run, cwd, caller, worktree?.repoRoot);
        return ok({ runId: run.id, state: 'started', next: 'The check runs on its own. End your turn; the result arrives as a message.' });
      },
      roadmapStatus: (caller) => {
        const session = rt.journal.getSession(caller);
        return session ? ok({ roadmap: roadmapOf(projectOf(session)) ?? 'This project has no roadmap.' }) : refuse('not_found', 'unknown session');
      },
      writeReport: (caller, input) => {
        const session = rt.journal.getSession(caller);
        if (!session) {
          return refuse('not_found', 'unknown session');
        }
        const dir = nodePath.join(recordsRoot(projectOf(session)), 'reports');
        const name = `${new Date(clock.now()).toISOString().slice(0, 10)}-${input.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'report'}`;
        fs.mkdirSync(dir, { recursive: true });
        for (let n = 1; n < 100; n++) {
          const file = nodePath.join(dir, `${name}${n === 1 ? '' : `-${n}`}.md`);
          try {
            // Created, never replaced: an earlier report of the same name stays as it is
            fs.writeFileSync(file, `---\ntitle: ${JSON.stringify(input.title)}\ndate: ${new Date(clock.now()).toISOString().slice(0, 10)}\nkind: report\nauthor: ${JSON.stringify(session.agentName)}\n---\n\n${input.content}\n`, { flag: 'wx' });
            return ok({ path: file });
          } catch (error) {
            if ((error as { code?: string }).code !== 'EEXIST') {
              return refuse('conflict', 'the report could not be written');
            }
          }
        }
        return refuse('conflict', 'the report could not be written');
      },
      // A design to look at before a build (stage 2, owner's choice 2026-11-28): kept in Relay's records for the
      // project, never in the project, so asking for one changes nothing there
      saveDesign: (caller, input) => {
        const session = rt.journal.getSession(caller);
        if (!session) {
          return refuse('not_found', 'unknown session');
        }
        const folder = input.feature.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'design';
        const dir = nodePath.join(recordsRoot(projectOf(session)), 'design', folder);
        try {
          fs.mkdirSync(dir, { recursive: true });
          const paths = input.files.map((file) => {
            const where = nodePath.join(dir, nodePath.basename(file.name));
            fs.writeFileSync(where, file.text);
            return where;
          });
          return ok({ paths, next: 'Give these paths in your report, so they can be shown to the user.' });
        } catch {
          return refuse('conflict', 'the design could not be saved');
        }
      },
    },
    // What a call that went through touched, kept with the caller's reply under way: one notice for each turn,
    // added to as the calls go through (the links under the reply, `linksOf` in src/shared/touched.ts)
    touched: (caller, touches) => {
      const turn = rt.journal.runningTurn(caller);
      if (!turn) {
        return;
      }
      const itemId = `${TOUCHED_NOTICE}:${turn.id}`;
      const before = rt.journal.getItem(caller, itemId);
      const kept = Array.isArray(before?.payload.touched) ? (before.payload.touched as Touch[]) : [];
      rt.journal.streamItem({ sessionId: caller, itemId, turnId: turn.id, kind: 'notice', payload: { noticeKind: TOUCHED_NOTICE, touched: [...kept, ...touches] } });
    },
    newCore: (session) => rt.newCore.on(projectOf(session)),
    buildsSlice: (session) => {
      // (on the new core nothing is built by hand: the pipeline gives every build and every check itself)
      if (rt.newCore.on(projectOf(session))) {
        return false;
      }
      // (it, or a chat it works for, is in charge of a slice's job that is under way: not one that ended, nor one
      // a spec's sign-off made, which never builds)
      const jobs = rt.orchestration.listRuns().filter((run) => run.specPath && run.state === 'active');
      for (let current: Session | undefined = session; current; current = current.parentSessionId ? rt.journal.getSession(current.parentSessionId) : undefined) {
        if (jobs.some((run) => run.coordinatorSessionId === current?.id)) {
          return true;
        }
      }
      return false;
    },
    mayCoordinate: (session) => {
      let depth = 0;
      for (let current: Session | undefined = session; current?.parentSessionId; current = rt.journal.getSession(current.parentSessionId)) {
        depth++;
      }
      return depth < maxDepth;
    },
  };
}

/** What the tool server answers with: the tools a caller has, a call of one, and the process an agent says it is. */
export function toolServerHandlers(rt: RuntimeHost): ToolServerHandlers {
  return {
    list: (caller) => describeTools(rt.tools, caller),
    call: (caller, name, args) => callTool(rt.tools, caller, name, args),
    hello: (caller, pid) => void (rt.journal.getSession(caller) && rt.processes.announce(pid, caller)),
  };
}
