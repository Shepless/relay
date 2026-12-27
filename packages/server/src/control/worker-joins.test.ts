import { expect, test, vi } from 'vitest';
import { createJoinRequests } from './worker-joins';

function joins() {
  const time = 1_000;
  const timers = new Map<number, () => void>();
  let next = 0;
  const duringSchedule = vi.fn<() => void>();
  const admit = vi.fn((name: string) => ({ workerId: `w-${name}` as never, credential: 'c' }));
  const requests = createJoinRequests({
    admit,
    now: () => time,
    schedule: (run) => {
      const id = next++;
      timers.set(id, run);
      duringSchedule();
      return () => void timers.delete(id);
    },
    onChange: () => {},
  });
  const knock = (name?: string) => {
    const answer = requests.answer({ op: 'request', ...(name === undefined ? {} : { name }) });
    if (answer.status !== 'waiting') throw new Error('expected a waiting request');
    return answer;
  };
  return { requests, timers, admit, knock, duringSchedule };
}

test('a repeat knock from the same machine replaces its earlier one, even when the queue is full', () => {
  const { requests, timers, knock } = joins();
  const first = knock('  Studio\u0007 ');
  const again = knock('Studio');
  expect(requests.waiting().map((each) => each.requestId)).toEqual([again.requestId]);
  expect(timers.size).toBe(1);
  expect(requests.answer({ op: 'poll', requestId: again.requestId, secret: first.secret })).toEqual({ status: 'expired' });
  expect(requests.answer({ op: 'poll', requestId: first.requestId, secret: first.secret })).toEqual({ status: 'expired' });
  for (let i = 0; i < 7; i++) knock(`box-${i}`);
  expect(requests.waiting()).toHaveLength(8);
  const replaced = knock('Studio');
  expect(requests.waiting()).toHaveLength(8);
  expect(requests.answer({ op: 'poll', requestId: replaced.requestId, secret: replaced.secret })).toEqual({ status: 'pending' });
});

test('different machines wait independently, and an unnamed one is called Remote worker', () => {
  const { requests, knock } = joins();
  knock('Studio');
  knock('Laptop');
  knock();
  knock('\u0007 ');
  expect(requests.waiting().map((each) => each.name)).toEqual(['Studio', 'Laptop', 'Remote worker']);
});

test('approving a machine leaves none of its requests waiting; the approved one stays collectable once while it knocks again', () => {
  const { requests, timers, admit, knock, duringSchedule } = joins();
  const laptop = knock('Laptop');
  // Re-enter before the outer request is stored so approval must handle two waiting requests.
  duringSchedule.mockImplementationOnce(() => { knock(' Studio '); });
  const first = knock('Studio');
  expect(requests.waiting().map((each) => each.name)).toEqual(['Laptop', 'Studio', 'Studio']);
  requests.decide(first.requestId, 'approved');
  expect(timers.size).toBe(2);
  expect(requests.waiting().map((each) => each.requestId)).toEqual([laptop.requestId]);
  const again = knock('Studio');
  requests.decide(again.requestId, 'approved');
  expect(requests.waiting().map((each) => each.requestId)).toEqual([laptop.requestId]);
  expect(requests.answer({ op: 'poll', requestId: first.requestId, secret: first.secret })).toMatchObject({ status: 'approved' });
  expect(requests.answer({ op: 'poll', requestId: first.requestId, secret: first.secret })).toEqual({ status: 'expired' });
  expect(admit).toHaveBeenCalledTimes(1);
});
