/** A preview call refused with the IPC error code it is answered with; any other throw is answered `failed`. */
export class PreviewError extends Error {
  constructor(
    readonly code: 'invalid' | 'notFound' | 'conflict' | 'failed',
    message: string,
  ) {
    super(message);
  }
}
