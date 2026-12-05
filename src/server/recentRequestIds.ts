/** Deduplicates retried `session.send` mutations across flaky mobile reconnects, replaying the real response. */
export class RecentRequestIds {
  private readonly entries = new Map<
    string,
    { portId: string; reqId?: number; resolved: boolean; response?: unknown; waiters: ((resp: unknown) => void)[] }
  >();
  private readonly inflightByEngineReq = new Map<string, string>();
  private readonly order: string[] = [];
  constructor(private readonly cap = 200) {}

  dedupe(clientReqId: string, reqId: number | undefined, reply: (msg: unknown) => void): boolean {
    const existing = this.entries.get(clientReqId);
    if (!existing) {
      return false;
    }
    if (typeof reqId === 'number') {
      if (existing.resolved) {
        reply({ type: 'response', id: reqId, response: existing.response });
      } else {
        existing.waiters.push((response) => reply({ type: 'response', id: reqId, response }));
      }
    }
    return true;
  }

  track(clientReqId: string, portId: string, reqId: number | undefined): void {
    this.entries.set(clientReqId, { portId, reqId, resolved: false, waiters: [] });
    if (typeof reqId === 'number') {
      this.inflightByEngineReq.set(`${portId}:${reqId}`, clientReqId);
    }
    this.order.push(clientReqId);
    while (this.order.length > this.cap) {
      const oldest = this.order.shift();
      if (oldest) {
        const evicted = this.entries.get(oldest);
        this.entries.delete(oldest);
        if (evicted) {
          if (typeof evicted.reqId === 'number') {
            this.inflightByEngineReq.delete(`${evicted.portId}:${evicted.reqId}`);
          }
          if (!evicted.resolved) {
            const errResp = { ok: false, error: { code: 'evicted', issues: ['Request superseded before responding.'] } };
            for (const waiter of evicted.waiters.splice(0)) {
              waiter(errResp);
            }
          }
        }
      }
    }
  }

  clearPort(portId: string): void {
    const errResp = { ok: false, error: { code: 'engine_disconnected', issues: ['Engine disconnected before responding.'] } };
    for (const [clientReqId, entry] of [...this.entries]) {
      if (entry.portId === portId && !entry.resolved) {
        this.entries.delete(clientReqId);
        if (typeof entry.reqId === 'number') {
          this.inflightByEngineReq.delete(`${portId}:${entry.reqId}`);
        }
        for (const waiter of entry.waiters.splice(0)) {
          waiter(errResp);
        }
      }
    }
  }

  clearPorts(portIds: Iterable<string>): void {
    for (const portId of portIds) {
      this.clearPort(portId);
    }
  }

  recordResponse(portId: string, data: unknown): void {
    if (!data || typeof data !== 'object' || (data as { type?: unknown }).type !== 'response') {
      return;
    }
    const id = (data as { id?: unknown }).id;
    if (typeof id !== 'number') {
      return;
    }
    const key = `${portId}:${id}`;
    const clientReqId = this.inflightByEngineReq.get(key);
    if (!clientReqId) {
      return;
    }
    this.inflightByEngineReq.delete(key);
    const entry = this.entries.get(clientReqId);
    if (!entry) {
      return;
    }
    entry.resolved = true;
    entry.response = (data as { response?: unknown }).response;
    for (const waiter of entry.waiters.splice(0)) {
      waiter(entry.response);
    }
  }
}
