// Machines asking to join (`relay worker join`). Anyone who can reach the server may ask, so a request does nothing
// until the owner approves it: it lives ten minutes, in this process's memory only, and only so many wait at once.
import type { WorkerId, WorkerJoinAnswer, WorkerJoinRequest } from '@relay-v3/contract';
import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../http/router';
import { CodedError } from '../ws/project-served';

const REQUEST_TTL_MS = 10 * 60_000;
/** Requests awaiting the owner, and answered ones their machine has yet to collect. */
const MAX_PENDING = 8;
const MAX_DECIDED = 8;
/** No 0/O or 1/I/L: the owner compares it by eye across two screens. */
const CHECK_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

interface Waiting {
  readonly name: string;
  readonly secret: string;
  readonly checkCode: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  decision: 'pending' | 'approved' | 'denied';
  cancel(): void;
}

interface JoinRequestsOptions {
  /** Makes the approved machine's identity; called once, when it collects it. */
  readonly admit: (name: string) => { workerId: WorkerId; credential: string };
  readonly now: () => number;
  /** Runs `run` once after `ms`; returns the call that cancels it. */
  readonly schedule: (run: () => void, ms: number) => () => void;
  /** The waiting requests changed, so whatever lists them must read again. */
  readonly onChange: () => void;
}

const sameSecret = (a: string, b: string): boolean => {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
};

export function createJoinRequests({ admit, now, schedule, onChange }: JoinRequestsOptions) {
  const requests = new Map<string, Waiting>();

  const forget = (requestId: string): void => {
    requests.get(requestId)?.cancel();
    if (requests.delete(requestId)) onChange();
  };

  /** Drops the requests still awaiting the owner from this machine; answered ones stay for it to collect. */
  const forgetPending = (name: string): void => {
    for (const [requestId, each] of [...requests]) if (each.decision === 'pending' && each.name === name) forget(requestId);
  };

  const live = (requestId: string): Waiting | undefined => {
    const found = requests.get(requestId);
    if (found && found.expiresAt <= now()) return void forget(requestId);
    return found;
  };

  const request = (name: string): WorkerJoinAnswer => {
    for (const requestId of [...requests.keys()]) live(requestId);
    const machine = name.replace(/\p{C}/gu, '').trim() || 'Remote worker';
    // a machine that asks again replaces its earlier knock, so retries never pile up
    forgetPending(machine);
    // refused, not evicted: a flood must not push out the request the owner is about to approve
    if ([...requests.values()].filter((each) => each.decision === 'pending').length >= MAX_PENDING) throw new HttpError(429, 'Too many machines are waiting to join; approve or deny some first');
    const requestId = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const checkCode = Array.from({ length: 6 }, () => CHECK_ALPHABET[randomInt(CHECK_ALPHABET.length)]).join('');
    const expiresAt = now() + REQUEST_TTL_MS;
    requests.set(requestId, {
      name: machine,
      secret, checkCode, expiresAt, requestedAt: now(), decision: 'pending',
      cancel: schedule(() => forget(requestId), REQUEST_TTL_MS),
    });
    onChange();
    return { status: 'waiting', requestId, secret, checkCode, expiresAt };
  };

  /** What the asking machine is told; only the one holding the request's secret learns anything. */
  const poll = (requestId: string, secret: string): WorkerJoinAnswer => {
    const found = live(requestId);
    if (!found || !sameSecret(found.secret, secret)) return { status: 'expired' };
    if (found.decision === 'pending') return { status: 'pending' };
    forget(requestId);
    return found.decision === 'denied' ? { status: 'denied' } : { status: 'approved', ...admit(found.name) };
  };

  return {
    answer: (input: WorkerJoinRequest): WorkerJoinAnswer => (input.op === 'request' ? request(input.name ?? '') : poll(input.requestId, input.secret)),
    decide(requestId: string, decision: 'approved' | 'denied'): void {
      const found = live(requestId);
      if (!found || found.decision !== 'pending') throw new CodedError('conflict', 'That join request is no longer waiting');
      const decided = [...requests].filter(([, each]) => each.decision !== 'pending');
      // a forgotten denial costs its machine nothing; a forgotten approval would have to be asked for again
      const dropped = decided.find(([, each]) => each.decision === 'denied') ?? decided[0];
      if (decided.length >= MAX_DECIDED && dropped) forget(dropped[0]);
      found.decision = decision;
      if (decision === 'approved') forgetPending(found.name);
      onChange();
    },
    /** The requests still awaiting the owner, oldest first. */
    waiting() {
      return [...requests.keys()].flatMap((requestId) => {
        const found = live(requestId);
        if (found?.decision !== 'pending') return [];
        const { name, checkCode, requestedAt, expiresAt } = found;
        return [{ requestId, name, checkCode, requestedAt, expiresAt }];
      });
    },
    close(): void {
      for (const found of requests.values()) found.cancel();
      requests.clear();
    },
  };
}
