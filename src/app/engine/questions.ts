import { answerOf, questionSchema, type Question } from '../../shared/contracts/dialogs';
import { validate } from '../../shared/validate';

/** A window the engine can ask: anything with postMessage (a message port). */
export interface Asker {
  postMessage(message: unknown): void;
}

/**
 * The questions the engine has asked the owner and not yet had answered (docs/plans/relay-app.md, A.5). A question
 * goes to every window; the first answer counts, and the others' dialogs close. A window that connects later (one
 * reloaded) is asked what is still open. With no window at all, nobody can answer: it counts as cancelled at once,
 * and the log says so. Notices are only shown, never answered.
 *
 * Only what the owner started in a window asks here. What an agent's action needs of the owner is never a dialog: it
 * is a card in the agent's chat (`OwnerCard` in src/plan/leadActions.ts), which waits for their click with no window,
 * through a reload or a restart (held by src/plan/ownerDialogs.test.ts).
 */
export class Questions {
  private next = 1;
  private readonly open = new Map<number, { question: Question; settle(value: unknown): void }>();

  constructor(
    private readonly windows: () => Asker[],
    private readonly log: { info(event: string, facts?: unknown): void },
  ) {}

  ask(question: Exclude<Question, { kind: 'notice' }>): Promise<boolean | string | number | null> {
    const checked = validate(questionSchema, question);
    const windows = this.windows();
    if (!checked.ok || !windows.length) {
      this.log.info('app.question_unasked', { kind: question.kind, why: checked.ok ? 'no window' : checked.issues });
      return Promise.resolve(answerOf(question, null));
    }
    const id = this.next++;
    return new Promise((resolve) => {
      this.open.set(id, { question: checked.value, settle: (value) => resolve(answerOf(checked.value, value)) });
      windows.forEach((window) => window.postMessage({ type: 'ask', id, question: checked.value }));
    });
  }

  notice(message: string): void {
    if (!message) {
      return;
    }
    const id = this.next++;
    this.windows().forEach((window) => window.postMessage({ type: 'ask', id, question: { kind: 'notice', message } }));
  }

  /** A window's answer. Once answered, the question is closed everywhere. */
  answer(id: number, value: unknown): void {
    const asked = this.open.get(id);
    if (!asked) {
      return;
    }
    this.open.delete(id);
    asked.settle(value);
    this.windows().forEach((window) => window.postMessage({ type: 'settled', id }));
  }

  /** A window that has just connected is asked what is still open. */
  joined(window: Asker): void {
    for (const [id, asked] of this.open) {
      window.postMessage({ type: 'ask', id, question: asked.question });
    }
  }

  /** On quitting: every open question counts as cancelled. */
  cancelAll(): void {
    for (const id of [...this.open.keys()]) {
      this.answer(id, null);
    }
  }
}
