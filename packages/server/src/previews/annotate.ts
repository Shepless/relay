// `POST /__relay_dev_bridge/annotate`: how a preview opened in a tab of its own (no Relay page around it) sends the owner's
// callouts to Lead Chat. The Dev Bridge's floating pill posts here, same-origin, and the request is dispatched to the
// project's engine as `preview.annotate`. Every guard below keeps another site's page, or the app's own code, from sending one.
import { RPC_CATALOG, SchemaError, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError, json, readBody } from '../http/router';
import { CodedError } from '../ws/project-served';
import { MAX_ANNOTATE_BYTES } from './dev-bridge';
import { isOwnOrigin } from './proxy';

/** Sends one annotation to the project's engine and answers what it did. */
export type Annotate = (projectId: string, input: RpcInput<'preview.annotate'>) => Promise<RpcOutput<'preview.annotate'>>;

/**
 * Answers an annotate POST for `projectId`: refused (403) unless it names the bridge by `X-Relay-Bridge: 1` and comes
 * from the preview's own origin (a custom header alone already needs a CORS preflight, which is never granted), then
 * (400) a JSON body that is a `preview.annotate` input, at most `MAX_ANNOTATE_BYTES` (413).
 */
export async function serveAnnotate(projectId: string, req: IncomingMessage, res: ServerResponse, annotate: Annotate): Promise<void> {
  if (!fromOwnPage(req)) return json(res, 403, { error: 'Forbidden' });
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return json(res, 400, { error: 'The body must be sent as application/json' });
  try {
    const body = await readBody(req, MAX_ANNOTATE_BYTES);
    json(res, 200, await annotate(projectId, RPC_CATALOG['preview.annotate'].input.parse(parsed(body))));
  } catch (error) {
    const { status, message } = failureOf(error);
    if (status === 502) console.error(`relay-server: the annotation of ${projectId}'s preview failed:`, error);
    json(res, status, { error: message });
  }
}

const fromOwnPage = ({ headers }: IncomingMessage): boolean => headers['x-relay-bridge'] === '1' && headers.origin !== undefined && isOwnOrigin(headers.origin, headers.host);

function failureOf(error: unknown): { status: number; message: string } {
  if (error instanceof HttpError) return { status: error.status, message: error.message };
  // the engine's own refusal of what it was sent (no pins, too many) is the sender's fault too
  if (error instanceof SchemaError || (error instanceof CodedError && error.code === 'invalid')) return { status: 400, message: error.message };
  return { status: 502, message: error instanceof Error ? error.message : 'The annotation could not be sent' };
}

function parsed(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, 'The body is not JSON');
  }
}
