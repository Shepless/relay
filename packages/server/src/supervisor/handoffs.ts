import type { ServerToEngine } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import type { BridgeOptions } from './ipc-bridge';
import type { EngineSupervisor } from './supervisor';

type Delivery = Extract<ServerToEngine, { type: 'handoff.previews' | 'handoff.pull' }>;

interface Options {
  readonly pending: GlobalStore['pendingHandoffs'];
  readonly engines: Pick<EngineSupervisor, 'wake' | 'send'>;
  readonly diagnose: (message: string) => void;
}

/** One bounded pass of the host scheduler. Never wait for reconciliation to send a sibling request. */
export class Handoffs {
  constructor(private readonly options: Options) {}

  readonly receiveHandoff: NonNullable<BridgeOptions['receiveHandoff']> = (projectId, ack) => {
    const { pending, diagnose } = this.options;
    if (ack.type === 'handoff.previewsAck') {
      pending.acknowledgePreviews(projectId, ack.through);
      return;
    }
    // A newer terminal observation may have replaced this reservation during the engine read.
    if (!pending.acknowledgePull(projectId, ack)) return;
    if (ack.outcome === 'pending') {
      diagnose(`Project ${projectId} still needs pull #${ack.prNumber} generation ${ack.generation}`);
    }
  };

  async sweep(): Promise<void> {
    const { pending, diagnose } = this.options;
    const batches = new Map<string, Delivery[]>();
    const page = pending.claimPreviews();
    if (page) {
      if (page.attempt > 1) diagnose(`Project ${page.projectId} retrying preview ${page.failures[0]!.sequence} (attempt ${page.attempt})`);
      batches.set(page.projectId, [{ type: 'handoff.previews', failures: page.failures }]);
    }
    for (const { projectId, ...pull } of pending.claimPulls()) {
      const messages = batches.get(projectId) ?? [];
      messages.push({ type: 'handoff.pull', ...pull });
      batches.set(projectId, messages);
    }
    await Promise.all(Array.from(batches, ([projectId, messages]) => this.deliver(projectId, messages)));
  }

  private async deliver(projectId: string, messages: Delivery[]): Promise<void> {
    const { engines, diagnose } = this.options;
    // A child that never reports ready must not hold the scheduler past the next retry.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([engines.wake(projectId), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Engine wake timed out')), 10_000);
      })]);
    } catch {
      diagnose(`Could not wake project ${projectId} for pending handoffs`);
      return;
    } finally {
      clearTimeout(timer);
    }
    for (const message of messages) {
      try {
        if (engines.send(projectId, message)) continue;
      } catch {
        // A closed channel can throw or reject the write. Neither acknowledges the reservation.
      }
      const item = message.type === 'handoff.pull' ? `pull #${message.prNumber}` : `preview ${message.failures[0]!.sequence}`;
      diagnose(`Could not send ${item} to project ${projectId}`);
    }
  }
}
