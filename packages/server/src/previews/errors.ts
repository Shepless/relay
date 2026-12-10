import { CodedError } from '../ws/project-served';

/** A preview call refused with the IPC error code it is answered with; any other throw is answered `failed`. */
export class PreviewError extends CodedError {}
