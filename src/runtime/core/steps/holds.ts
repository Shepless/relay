import { ok } from '../../store/StoreCore';
import { goOf } from '../sliceLog';
import type { At, PipelineHost } from '../pipelineTypes';

/** Times a slice waits out a usage limit in one go before Relay asks. */
const USAGE_WAITS = 10;

/** Whether the slice is the one let build to fix a failing baseline (`NewCore.exempt`). */
export function exempt(host: PipelineHost, at: At): boolean {
  return host.deps.newCore.isExempt(at.project, at.begun.data.specPath);
}

/** The recipe's fault, not the slice's: it waits for the baseline, and carries on by itself when that passes. */
export function holdForBaseline(host: PipelineHost, at: At, text: string): boolean {
  host.add(at, 'held', { kind: 'baseline', text: `Waiting for the baseline. ${text}`, will: 'That is the project\'s set-up, not this slice: Relay checks the project again, and this slice carries on by itself when it passes.', tried: [] });
  host.deps.log.info('pipeline.held', { sliceId: at.sliceId, kind: 'baseline' });
  return false;
}

/**
 * Its agent is out of usage, with nothing else to run on: the slice waits where it is (it has not failed), the
 * limit itself is the one thing in "Needs you" (`stoppedByLimit`), and it carries on by itself when usage is back
 * (`carryOn`). Waited out many times over in one go, Relay has nothing left to try, and asks.
 */
export function holdForUsage(host: PipelineHost, at: At, agent: string, sessionId: string | undefined): boolean | Promise<boolean> {
  const waits = goOf(at.events).filter((event) => event.kind === 'held' && event.data.kind === 'usage').length;
  if (waits >= USAGE_WAITS) {
    return host.askOwner(at, `"${at.begun.data.title}" has waited for ${agent}'s usage ${waits} times, and each time ${agent} ran out again before it finished. Try it again, or stop it?`, [`Waited for ${agent}'s usage to start again, ${waits} times.`]);
  }
  host.triedAt.set(at.sliceId, Date.now());
  host.add(at, 'held', { kind: 'usage', text: `Waiting for usage: ${agent} has none left, and nothing else is set for it to run on.`, will: 'It carries on by itself when its usage starts again.', tried: [], ...(sessionId ? { sessionId } : {}) });
  host.deps.log.info('pipeline.held', { sliceId: at.sliceId, kind: 'usage' });
  return false;
}

/** Something Relay tries again by itself in a minute. */
export function holdToRetry(host: PipelineHost, at: At, text: string): boolean {
  host.triedAt.set(at.sliceId, Date.now());
  host.add(at, 'held', { kind: 'retrying', text, will: 'Relay tries again by itself.', tried: [] });
  host.poke(at.sliceId, (host.deps.timing?.retryMs ?? 60_000) + 5);
  return false;
}

/** Relay has nothing left to try: the one plain question, in the slice's chat, where Needs you shows it. Asked once. */
export function askOwner(host: PipelineHost, at: At, text: string, tried: string[], go: { again?: 'replan'; label?: string; /** Why Lead may re-plan it by itself instead of asking (once per slice). */ why?: string; /** Its builder did not build it, on purpose: "Put it back to Planned" or "Build it again". */ declined?: true } = {}): boolean | Promise<boolean> {
  // (the owner would only choose between "back to to-do" and "let Lead re-plan": Lead re-plans it once, by the same `replanning` the owner's click ends in. "Once" counts any earlier re-plan of the slice, the owner's click or the check's own included: a slice that was re-planned already goes to the owner)
  if (go.again && go.why && !host.log.of(at.sliceId).some((event) => event.kind === 'replan' && event.data.step === 'asked')) {
    return host.askReplan(at, go.why);
  }
  const { sessions, journal } = host.deps;
  const chat = at.run.coordinatorSessionId;
  const open = journal.openQuestions(chat).find((item) => (item.payload.coreHold as { sliceId?: string } | undefined)?.sliceId === at.sliceId);
  const asked = open
    ? ok(open)
    : sessions.askUser(chat, {
        title: [text, tried.length ? `What Relay tried first:\n${tried.map((line) => `- ${line}`).join('\n')}` : ''].filter(Boolean).join('\n\n'),
        options: go.declined
          ? [
              { id: 'planned', label: 'Put it back to Planned' },
              { id: 'again', label: 'Build it again' },
            ]
          : [
              // (the button names what the go-ahead does: from where it is, or from a new plan)
              { id: 'again', label: go.label ?? 'Try again' },
              { id: 'stop', label: 'Stop this slice' },
            ],
        context: { coreHold: { sliceId: at.sliceId } },
      });
  host.at('owner_asked', at.sliceId);
  host.add(at, 'held', { kind: 'owner', text, will: 'It waits for your answer.', tried, ...(go.again ? { again: go.again } : {}), ...(go.declined ? { declined: true as const } : {}), ...(asked.ok ? { questionId: asked.value.itemId } : {}) });
  // (the answer may be days away: what its tests left running in its copy's own containers does not wait with it.
  // tiktok, 2026-11-30: a held slice's test database stayed up after Relay was quit)
  if (at.copy?.path) {
    void host.deps.newCore.containersDown(at.copy.path).catch(() => undefined);
  }
  host.deps.log.info('pipeline.held', { sliceId: at.sliceId, kind: 'owner' });
  return false;
}
