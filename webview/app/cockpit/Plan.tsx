import { useState } from 'react';
import { useFeedback, type Said } from '../feedback';
import type { Plan } from '../../../src/shared/contracts/plan';
import { useView } from '../views';
import { hasRecord, layered, starting, withSlice } from '../actions';
import type { Bridge } from '../bridge';

export interface PlanActions {
  /** Each gives back a promise, settled once Relay has answered: its button shows it is working until then. */
  build(specPath: string, agree: boolean): Promise<void> | void;
  review(specPath: string): Promise<void> | void;
  /** Agrees a spec as it stands, without building it. */
  agree(specPath: string): Promise<void> | void;
  tick(specPath: string, checked: boolean): Promise<void> | void;
  open(path: string): void;
  openChat(sessionId: string): void;
  planMilestone(id: string, title: string): void;
  planRoadmap(): void;
  /** Starts every ready slice of a milestone, up to the limit on builds at once. */
  buildReady?(id: string): void;
  /** Adds a built and checked slice's work to the project, or tries again. */
  land?(specPath: string): void;
  /** Hands work that could not be added back to its chat to be fixed. */
  fixLanding?(specPath: string): void;
  /** Asks for the command that runs the project's tests. */
  setCheck?(): void;
  /** Puts away the line about a slice that was built and checked. */
  dismiss?(specPath: string): void;
  /** Closes the question about a spec that is not agreed. */
  cancel(): void;
}

/** A spec that is not agreed is not built without a yes: agree it, have it reviewed, or stop. */
export type Asking = 'draft' | 'drifted';

/** The plan, kept up to date, with everything that can be done to it. */
export function usePlan(bridge: Bridge): { plan: Plan | undefined; asking: { specPath: string; why: Asking } | undefined; said: Said; actions: PlanActions } {
  // (a job starting or ending changes where its slice stands)
  const plan = useView<Plan>(bridge, 'plan');
  const [asking, setAsking] = useState<{ specPath: string; why: Asking } | undefined>();
  // (how the last action went: shown where it was done, on the Plan tab and in the Dashboard's Next)
  const feedback = useFeedback();
  const said = (answer: Parameters<typeof feedback.tell>[0], fallback: string) => feedback.tell(answer, undefined, fallback);
  const actions: PlanActions = {
    // (the slice shows it is starting the moment Build is pressed; the engine's own record replaces that)
    build: (specPath, agree) =>
      layered<Plan>(bridge, 'plan', (now) => withSlice(now, specPath, (slice) => starting(slice)), async () => {
        const answer = await bridge.host('host.plan.build', { specPath, agree });
        said(answer, 'It could not be started.');
        setAsking(answer.ok && answer.value.needsAgreement ? { specPath, why: answer.value.needsAgreement } : undefined);
        return answer.ok && !answer.value.problem && !answer.value.needsAgreement;
      }, (now) => hasRecord(now, specPath)),
    review: async (specPath) => {
      const answer = await bridge.host('host.plan.review', { specPath });
      said(answer, 'The review could not be started.');
      setAsking(undefined);
    },
    agree: (specPath) =>
      layered<Plan>(bridge, 'plan', (now) => withSlice(now, specPath, (slice) => ({ ...slice, status: 'agreed' })), async () => {
        const answer = await bridge.host('host.plan.agree', { specPath });
        feedback.tell(answer, 'Plan agreed. Nothing is built until you start it from the Roadmap.', 'It could not be marked as agreed.');
        setAsking(undefined);
        return answer.ok && !answer.value.problem;
      }),
    tick: (specPath, checked) =>
      layered<Plan>(bridge, 'plan', (now) => withSlice(now, specPath, (slice) => ({ ...slice, checked })), async () => {
        const answer = await bridge.host('host.plan.tick', { specPath, checked });
        said(answer, 'It could not be ticked.');
        return answer.ok && !answer.value.problem;
      }),
    open: (target) => void bridge.host('host.plan.open', { path: target }),
    openChat: (sessionId) => void bridge.host('host.openChat', { sessionId }),
    planMilestone: (id, title) => void bridge.host('host.plan.milestone', { id, title }).then((answer) => said(answer, 'It could not be started.')),
    planRoadmap: () => void bridge.host('host.plan.roadmap', {}).then((answer) => said(answer, 'It could not be started.')),
    buildReady: (id) =>
      void bridge.host('host.plan.buildReady', { id }).then((answer) => {
        said(answer, 'They could not be started.');
      }),
    land: (specPath) => void bridge.host('host.plan.land', { specPath }).then((answer) => said(answer, 'It could not be added.')),
    fixLanding: (specPath) => void bridge.host('host.plan.fixLanding', { specPath }).then((answer) => said(answer, 'The chat could not be told.')),
    setCheck: () => void bridge.host('host.plan.setCheck', {}).then((answer) => said(answer, 'It could not be saved.')),
    dismiss: (specPath) => void bridge.host('host.plan.dismiss', { specPath }),
    cancel: () => setAsking(undefined),
  };
  return { plan, asking, said: feedback.said, actions };
}
