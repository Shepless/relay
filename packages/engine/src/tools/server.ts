// The engine's ToolServer: every agent tool call arrives here (through relay-mcp) and is refused unless the contract's
// default-deny registry gives that tool to the calling session. Sessions are told apart by a token minted for each one
// when it starts; tokens live only in this process, so a restart invalidates every token an old runner holds.
import { ALWAYS_LOAD_META, alwaysLoads, authorizeTool, mcpInstructions, publishedSchema, roleSchema, TOOL_REGISTRY, validateToolArgs, type DispatchId, type JsonSchema, type ToolSession } from '@relay-v3/contract';
import { createHash, randomBytes } from 'node:crypto';

/** The session a token was minted for: its role and the dispatch it runs for. */
export interface ToolCaller extends ToolSession {
  readonly sessionId: string;
  readonly dispatchId: DispatchId | null;
}

/**
 * Runs one tool for `caller`; throws to refuse with a reason the agent is shown. A handler whose tool only some of its
 * audience may use (a verdict, only on a review step) says so in `shownTo`: to the rest it is neither listed nor callable.
 */
export type ToolHandler = ((args: Readonly<Record<string, unknown>>, caller: ToolCaller) => unknown) & {
  readonly shownTo?: (caller: ToolCaller) => boolean;
};

/**
 * What a tool call answers: its value, or why it was refused. `unknownTool` marks a name the session is not offered at all
 * (not in the registry, not its role's, not served here), which MCP answers as invalid params rather than a tool error.
 */
export type ToolOutcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string; readonly unknownTool?: true };

/** One tool as a session is shown it, with the schema its calls are checked against: only the tools it may call are listed. */
export interface ToolListing {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly annotations: {
    readonly title: string;
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
  /** Present only on the role's core tools: asks the runner to load the schema with the session, not lazily. */
  readonly _meta?: typeof ALWAYS_LOAD_META;
}

const TOKEN_BYTES = 32;
/** What a chat being handed over may still ask of its own handover, beside tools that only read. */
const FENCED_CHAT_ACTIONS: ReadonlySet<unknown> = new Set(['handover_status', 'handover_cancel', 'handover_read']);

function allowedWhileFenced(name: string, readOnly: boolean, args: unknown): boolean {
  return readOnly || (name === 'chat' && FENCED_CHAT_ACTIONS.has((args as { action?: unknown } | null)?.action));
}

export class ToolServer {
  /** Callers by the SHA-256 of their token, so a lookup neither keeps raw tokens nor leaks them through timing. */
  private readonly callers = new Map<string, ToolCaller>();
  /** Chats being handed over, which may change nothing meanwhile. */
  private readonly fenced = new Set<string>();

  /** `handlers` may only serve tools the registry names; a registry tool with no handler is neither listed nor callable. */
  constructor(private readonly handlers: Readonly<Record<string, ToolHandler>>) {
    const unknown = Object.keys(handlers).filter((name) => !Object.hasOwn(TOOL_REGISTRY, name));
    if (unknown.length > 0) throw new Error(`Handlers for tools the registry does not name: ${unknown.join(', ')}`);
  }

  /** Mints the token `caller`'s relay-mcp authenticates with. */
  grant(caller: ToolCaller): string {
    const token = randomBytes(TOKEN_BYTES).toString('hex');
    this.callers.set(digest(token), caller);
    return token;
  }

  /** Ends a token when its session ends; calls made with it are refused from now on. */
  revoke(token: string): void {
    this.callers.delete(digest(token));
  }

  /** Refuses every change session `sessionId` asks for until the returned release is called. */
  fence(sessionId: string): () => void {
    this.fenced.add(sessionId);
    return () => this.fenced.delete(sessionId);
  }

  /** Ends every token of session `sessionId`, ahead of its runner exiting. */
  revokeSession(sessionId: string): void {
    for (const [key, caller] of this.callers) if (caller.sessionId === sessionId) this.callers.delete(key);
  }

  /** Whether `token` is one this server minted and has not revoked. */
  has(token: string): boolean {
    return this.caller(token) !== undefined;
  }

  /** The tools the token's session may call (only those this engine serves), or null when the token is not one this server minted. */
  list(token: string): ToolListing[] | null {
    const caller = this.caller(token);
    if (!caller) return null;
    return Object.keys(this.handlers).flatMap((name) => {
      const allowed = authorizeTool(name, caller);
      if (!allowed.ok || !shown(this.handlers[name], caller)) return [];
      const { title, description, annotations } = allowed.tool;
      const inputSchema = publishedSchema(roleSchema(name, caller));
      const listing: ToolListing = { name, description, inputSchema, annotations: { title, ...annotations } };
      return [alwaysLoads(name, caller) ? { ...listing, _meta: ALWAYS_LOAD_META } : listing];
    });
  }

  /** The MCP `instructions` for the token's session role, or null when the token is not one this server minted. */
  instructions(token: string): string | null {
    const caller = this.caller(token);
    return caller ? mcpInstructions(caller) : null;
  }

  /** Calls tool `name` for the token's session, after the registry's default-deny check and its schema's check of `args`. */
  async call(token: string, name: string, args: unknown): Promise<ToolOutcome> {
    const caller = this.caller(token);
    if (!caller) return { ok: false, error: 'this session is not known to the ToolServer' };
    const allowed = authorizeTool(name, caller);
    if (!allowed.ok) return { ok: false, error: allowed.reason, unknownTool: true };
    if (this.fenced.has(caller.sessionId) && !allowedWhileFenced(name, allowed.tool.annotations.readOnlyHint, args)) {
      return { ok: false, error: 'this chat is being handed over to a new one: nothing can be changed until that ends' };
    }
    const handler = Object.hasOwn(this.handlers, name) ? this.handlers[name] : undefined;
    if (!handler) return { ok: false, error: `${name} is not available in this engine`, unknownTool: true };
    if (!shown(handler, caller)) return { ok: false, error: `${name} is not available to this session`, unknownTool: true };
    const given = args ?? {};
    // a call is held to the schema its session is listed, never to fields only another role is shown
    const invalid = validateToolArgs(name, given, roleSchema(name, caller));
    if (invalid !== null) return { ok: false, error: invalid };
    try {
      return { ok: true, value: await handler(given as Record<string, unknown>, caller) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private caller(token: string): ToolCaller | undefined {
    return this.callers.get(digest(token));
  }
}

function shown(handler: ToolHandler | undefined, caller: ToolCaller): boolean {
  return handler?.shownTo?.(caller) ?? true;
}

function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
