/** What to tell the owner about a failure of unknown type: an Error's message, else the value as text. */
export const messageOf = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));
