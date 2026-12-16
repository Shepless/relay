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

/** Adds what the project's Preview Browser saw (its screenshot, the tab's errors) to an annotation; `nonce` is the sending tab's `X-Relay-Capture-Nonce`, when it sent one. */
export type Enrich = (projectId: string, input: RpcInput<'preview.annotate'>, nonce: string | undefined) => Promise<RpcInput<'preview.annotate'>>;

const ANNOTATIONS_PER_WINDOW = 12;
const ANNOTATE_WINDOW_MS = 60_000;

/** A sliding-window limit on annotations per project: `allow` is false once `ANNOTATIONS_PER_WINDOW` were let through within the last `ANNOTATE_WINDOW_MS`. */
export class AnnotateLimiter {
  readonly #sent = new Map<string, number[]>();
  constructor(private readonly now: () => number) {}

  allow(projectId: string): boolean {
    const at = this.now();
    const recent = (this.#sent.get(projectId) ?? []).filter((time) => time > at - ANNOTATE_WINDOW_MS);
    const allowed = recent.length < ANNOTATIONS_PER_WINDOW;
    if (allowed) recent.push(at);
    // a project that has gone quiet leaves nothing behind
    if (recent.length > 0) this.#sent.set(projectId, recent);
    else this.#sent.delete(projectId);
    return allowed;
  }
}

/**
 * Answers an annotate POST for `projectId`: refused (403) unless it names the bridge by `X-Relay-Bridge: 1` and comes
 * from the preview's own origin (a custom header alone already needs a CORS preflight, which is never granted), then
 * (429) past the project's rate limit, then (400) a JSON body that is a web `preview.annotate` input (the page's own
 * script could send a console note as if the owner had), at most `MAX_ANNOTATE_BYTES` (413). It is then `enrich`ed.
 */
export async function serveAnnotate(projectId: string, req: IncomingMessage, res: ServerResponse, annotate: Annotate, limiter: AnnotateLimiter, enrich?: Enrich): Promise<void> {
  if (!fromOwnPage(req)) return json(res, 403, { error: 'Forbidden' });
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return json(res, 400, { error: 'The body must be sent as application/json' });
  if (!limiter.allow(projectId)) return json(res, 429, { error: 'Too many annotations; wait a minute and try again' });
  try {
    const body = await readBody(req, MAX_ANNOTATE_BYTES);
    const input = RPC_CATALOG['preview.annotate'].input.parse(parsed(body));
    if (input.kind !== 'web') throw new HttpError(400, 'Only a web annotation can be sent from the preview');
    const header = req.headers['x-relay-capture-nonce'];
    const nonce = typeof header === 'string' ? header : undefined;
    json(res, 200, await annotate(projectId, enrich === undefined ? input : await enrich(projectId, input, nonce)));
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
