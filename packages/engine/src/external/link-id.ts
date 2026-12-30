// The id of the backlog link a start writes: derived from the start's request id, so the link can be found again from the
// work link that carries the same request (a pairing hand-off moves both) and a repeated request finds the one it made.
import { derivedUuid } from '../pipeline/quick-task';

export const externalLinkId = (requestId: string): string => derivedUuid(`external-link:${requestId}`);
