import type { Item } from './contracts/journal';

/**
 * An agent's own question to the owner (asked with its `ask_user` tool): it can be answered in the owner's own words,
 * and several open at once are answered together. Not a card that guards something (a decision on a job, consent to
 * run a command, "keep these changes?", knowledge upkeep, a workflow's gate, the new core's one question on a held slice, the owner's go Lead asks for): those are settled by their own buttons.
 */
export function ownQuestion(item: Pick<Item, 'payload'>): boolean {
  const { payload } = item;
  // (the card of a question asked in another chat, `linkedTo`, is that question's: not one of this agent's own)
  return payload.origin === 'runtime' && !linkOf(item) && payload.questionKind !== 'permission' && !payload.consent && !payload.changeReview && !payload.upkeep && !payload.workflow && !payload.coreHold && !payload.ownerGo && typeof payload.gateId !== 'string';
}

/** The question another question's card shows, when it is such a card: one question shown in a second chat (`SessionManager.showQuestion`). */
export function linkOf(item: Pick<Item, 'payload'>): { sessionId: string; questionId: string } | undefined {
  const link = item.payload.linkedTo as { sessionId?: unknown; questionId?: unknown } | undefined;
  return link && typeof link.sessionId === 'string' && typeof link.questionId === 'string' ? { sessionId: link.sessionId, questionId: link.questionId } : undefined;
}
