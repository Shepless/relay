import type { TestSlots } from '../../runtime/core/testSlots';

/** What an engine and the main process say to each other about test slots (the app's one limit, `SlotQueue` in the main process). */
export type TestSlotMessage =
  /** Engine → main: a run of Relay's wants a slot; give it back when it ends. */
  | { type: 'testSlot'; op: 'take'; id: number; label: string }
  | { type: 'testSlot'; op: 'give'; id: number }
  /** Main → engine: it has its slot; or it waits, behind this run. */
  | { type: 'testSlot'; id: number; granted: true }
  | { type: 'testSlot'; id: number; behind: string };

/**
 * An engine's side of the app-wide test slots (`TestSlots`): it asks the main process for each, which keeps the one
 * queue for every project open (as it keeps the one warm-chat limit), and is told when it has one, or what it waits for.
 */
export class EngineTestSlots implements TestSlots {
  private n = 0;
  private readonly asked = new Map<number, { granted: () => void; waiting?: (behind: string) => void }>();

  constructor(private readonly post: (message: TestSlotMessage) => void) {}

  take(label: string, waiting?: (behind: string) => void): Promise<() => void> {
    const id = ++this.n;
    return new Promise((resolve) => {
      let given = false;
      this.asked.set(id, {
        granted: () => {
          this.asked.delete(id);
          resolve(() => {
            if (!given) {
              given = true;
              this.post({ type: 'testSlot', op: 'give', id });
            }
          });
        },
        waiting,
      });
      this.post({ type: 'testSlot', op: 'take', id, label });
    });
  }

  /** What the main process said. */
  told(message: { id?: unknown; granted?: unknown; behind?: unknown }): void {
    const asked = typeof message.id === 'number' ? this.asked.get(message.id) : undefined;
    if (!asked) {
      return;
    }
    if (message.granted === true) {
      asked.granted();
    } else if (typeof message.behind === 'string') {
      asked.waiting?.(message.behind);
    }
  }
}
