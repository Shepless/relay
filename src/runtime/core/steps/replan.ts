import { cutOffByUsage } from '../../sessions/limits';
import { findingsOf, goOf, lastFindingsOf, planOf, triesOf, type LogEvent } from '../sliceLog';
import type { At, PipelineHost } from '../pipelineTypes';
import { declinedSaid } from './builderStart';
import { briefSummary } from './building';

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);


export function askReplan(host: PipelineHost, at: At, why: string): Promise<boolean> {
  const asked = host.add(at, 'replan', { step: 'asked', why, by: 'relay', turns: host.deps.journal.listTurns(at.run.coordinatorSessionId).length });
  host.at('replan_asked', at.sliceId);
  return replanning(host, at, asked);
}

/**
 * Lead is asked, in the slice's own chat, to rewrite its plan: once the message has been sent and that chat's
 * reply has ended, the slice is built again from the new plan, in the copy it has. A chat that cannot be reached
 * means it could not be re-planned, and the owner is asked the one question instead.
 */
export async function replanning(host: PipelineHost, at: At, asked: LogEvent<'replan'>): Promise<boolean> {
  const { journal, sessions } = host.deps;
  const lead = at.run.coordinatorSessionId;
  const replanKey = `${at.sliceId}:${asked.seq}`;
  const unavailable = () => {
    host.replanTurns.delete(replanKey);
    host.add(at, 'replan', { step: 'unavailable', why: asked.data.why });
    return host.askOwner(at, `"${at.begun.data.title}" could not be finished as it is planned (${asked.data.why}), and Relay could not reach Lead to re-plan it. Try it again, or stop it?`, [capital(asked.data.why) + '.', 'Tried to have Lead re-plan it: its chat could not be reached.']);
  };
  const leadSession = journal.getSession(lead);
  if (!leadSession) {
    return unavailable();
  }
  const lastReleased = goOf(at.events).filter((event) => event.kind === 'released' && event.seq > asked.seq).at(-1);
  const sinceAt = lastReleased ? lastReleased.at : asked.at;
  const marker = `The slice "${at.begun.data.title}" (${at.begun.data.specPath}) cannot be finished as it is planned:`;
  const turns = journal.listTurns(lead);
  const trackedId = asked.data.turnId ?? host.replanTurns.get(replanKey);
  let turn = trackedId ? turns.find((candidate) => candidate.id === trackedId) : undefined;
  if (!turn) {
    turn = turns
      .slice(asked.data.turns ?? 0)
      .filter((candidate) => candidate.source === 'system' && candidate.createdAt >= sinceAt)
      .find((candidate) => journal.listTurnItems(candidate.id).some((item) => item.kind === 'user_message' && typeof item.payload.text === 'string' && item.payload.text.startsWith(marker)));
    if (turn) {
      host.replanTurns.set(replanKey, turn.id);
    }
  }
  if (!turn) {
    if (!sessions.isLive(lead)) {
      const resumed = await sessions.resume(lead).catch(() => undefined);
      if (!resumed?.ok) {
        return host.stopped ? false : unavailable();
      }
    }
    // (asked for by the owner after a hold: the points, failing tests, and builder report are those of the plan before `retried`)
    const now = findingsOf(at.events, triesOf(at.events).round);
    const points = now.length ? now : lastFindingsOf(at.events);
    const prior = at.events.filter((event) => event.seq < asked.seq);
    let priorFrom = 0;
    prior.forEach((event, index) => {
      if (event.kind === 'begun' || (event.kind === 'replan' && event.data.step === 'done')) {
        priorFrom = index;
      }
    });
    const priorPlan = prior.slice(priorFrom);
    const currentPlan = planOf(at.events);
    const failing =
      currentPlan.filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1) ??
      priorPlan.filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
    const lastBuildEnd =
      currentPlan.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build').at(-1) ??
      priorPlan.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build').at(-1);
    const builderSaid = lastBuildEnd?.data.why === 'reported_failed' ? briefSummary(declinedSaid(host, lastBuildEnd.data.taskId)) : '';
    const sent = sessions.send(lead, {
      source: 'system',
      from: 'Relay',
      text: [
        `${marker} ${asked.data.why}.`,
        points.length ? `What its reviewers still ask for:\n${points.map((point) => `- ${point.agent}: ${point.text}`).join('\n')}` : '',
        builderSaid ? `What ${at.begun.data.builder} reported:\n${builderSaid}` : '',
        // (its tests failing: what failed, found in the whole output, for Lead to look at)
        failing && failing.data.exit !== 0 && !failing.data.none && failing.data.tail ? `What fails:\n\n${failing.data.tail.slice(-6000)}` : '',
        'Re-plan the slice so it can be finished: read its plan, decide what it should ask for, and rewrite the plan with slice_save as a new revision (its checks and tasks as they should now be). Do not build anything, and do not edit the code.',
        'Then say, in plain words, what you changed in the plan and why. When your reply ends, Relay builds the slice again from the new plan.',
      ]
        .filter(Boolean)
        .join('\n\n'),
    });
    if (!sent.ok) {
      return unavailable();
    }
    host.replanTurns.set(replanKey, sent.value.id);
    // Unhold Lead's queue if a previous stop or restart left it held so the replan turn actually runs
    sessions.continueQueue(lead);
    return false;
  }
  if (turn.state === 'queued' || turn.state === 'running') {
    if (turn.state === 'queued') {
      if (!sessions.isLive(lead)) {
        const resumed = await sessions.resume(lead).catch(() => undefined);
        if (!resumed?.ok) {
          return host.stopped ? false : unavailable();
        }
      }
      sessions.continueQueue(lead);
    }
    return false;
  }
  const items = journal.listTurnItems(turn.id);
  const said = items.filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text ?? '')).join('');
  const failedError = items.find((item) => item.kind === 'notice' && item.payload.noticeKind === 'turn_failed')?.payload.text;
  const limitEnd =
    turn.state === 'failed'
      ? { state: 'failed' as const, stopReason: turn.stopReason ?? 'runner_error', error: typeof failedError === 'string' ? failedError : '' }
      : { state: 'ended' as const, stopReason: turn.stopReason ?? 'end_turn' };
  if (cutOffByUsage(limitEnd, said)) {
    host.replanTurns.delete(replanKey);
    const followUp = turns.find((candidate) => candidate.ordinal > turn.ordinal && (candidate.state === 'queued' || candidate.state === 'running'));
    if (followUp) {
      host.replanTurns.set(replanKey, followUp.id);
      return false;
    }
    return host.holdForUsage(at, leadSession.agentName, lead);
  }
  if (turn.state !== 'ended') {
    return unavailable();
  }
  host.replanTurns.delete(replanKey);
  await sessions.settled(lead);
  host.at('replanned', at.sliceId);
  host.add(at, 'replan', { step: 'done', why: asked.data.why, ...(asked.data.by ? { by: asked.data.by } : {}) });
  host.add(at, 'state', { to: 'building', why: 'replanned' });
  return true;
}
