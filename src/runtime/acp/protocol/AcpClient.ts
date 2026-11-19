import { RequestError } from '@agentclientprotocol/sdk';
import type { Client, RequestPermissionRequest, RequestPermissionResponse, SessionNotification } from '@agentclientprotocol/sdk';
import type { LogFacts, RuntimeLog } from '../../store/StoreCore';

/**
 * What Relay answers when the runner calls it. Relay offers the runner no file or terminal service
 * of its own: runners use their own tools, and what a run changed is read from git (brief, 10.1).
 */
export class AcpClient implements Client {
  constructor(
    private readonly handlers: {
      update(update: unknown): void;
      permission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>;
      notification(method: string, params: Record<string, unknown>): void;
    },
    private readonly log: RuntimeLog,
    private readonly facts: LogFacts,
  ) {}

  async sessionUpdate(params: SessionNotification): Promise<void> {
    this.handlers.update(params.update);
  }

  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    return this.handlers.permission(params);
  }

  async extNotification(method: string, params: Record<string, unknown>): Promise<void> {
    this.handlers.notification(method, params);
  }

  async extMethod(method: string): Promise<Record<string, unknown>> {
    this.log.info('acp.ext_method_refused', { ...this.facts, method });
    throw RequestError.methodNotFound(method);
  }
}
