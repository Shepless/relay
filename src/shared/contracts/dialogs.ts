import { z } from 'zod';

/**
 * What Relay asks the owner in the app (docs/plans/relay-app.md, A.5): the engine sends a question to the window,
 * the window shows it in Relay's own dialog, and sends back the answer. In VS Code, VS Code's own dialogs do this.
 *
 * - confirm: one thing to agree to; the answer is true only when they chose `action`.
 * - ask: a line of text; the answer is the text, or null when they cancel.
 * - pick: one of a list; the answer is its place in the list, or null when they cancel.
 * - notice: a short message that goes by itself; nothing is answered.
 */
export const questionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('confirm'), message: z.string().min(1), detail: z.string().optional(), action: z.string().min(1) }),
  z.object({ kind: z.literal('ask'), title: z.string().min(1), prompt: z.string(), placeHolder: z.string().optional(), value: z.string().optional() }),
  z.object({
    kind: z.literal('pick'),
    title: z.string().min(1),
    placeHolder: z.string().optional(),
    items: z.array(z.object({ label: z.string(), description: z.string().optional(), detail: z.string().optional() })),
  }),
  z.object({ kind: z.literal('notice'), message: z.string().min(1) }),
]);
export type Question = z.infer<typeof questionSchema>;

/** What an answer to each kind of question may be; anything else counts as cancelled. */
export function answerOf(question: Question, value: unknown): boolean | string | number | null {
  if (question.kind === 'confirm') {
    return value === true;
  }
  if (question.kind === 'ask') {
    return typeof value === 'string' ? value : null;
  }
  if (question.kind === 'pick') {
    return Number.isInteger(value) && (value as number) >= 0 && (value as number) < question.items.length ? (value as number) : null;
  }
  return null;
}
