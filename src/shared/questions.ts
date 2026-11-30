import type { Item } from './contracts/journal';

/**
 * An agent's own question to the owner (asked with its `ask_user` tool): it can be answered in the owner's own words,
 * and several open at once are answered together. Not a card that guards something (a decision on a job, consent to
 * run a command, "keep these changes?", knowledge upkeep, a workflow's gate, the new core's one question on a held slice, the owner's go Lead asks for): those are settled by their own buttons.
 */
export function ownQuestion(item: Pick<Item, 'payload'>): boolean {
  const { payload } = item;
  return payload.origin === 'runtime' && payload.questionKind !== 'permission' && !payload.consent && !payload.changeReview && !payload.upkeep && !payload.workflow && !payload.coreHold && !payload.ownerGo && typeof payload.gateId !== 'string';
}
