import { expect, test } from 'vitest';
import { RepoEventBus, type RepoEvent } from './events';

test('unsubscribe and close retire observers independently and permanently', () => {
  const bus = new RepoEventBus();
  const seen: RepoEvent[] = [];
  const stop = bus.on(event => seen.push(event));
  const event = { type: 'branch.moved', branch: 'main' } as const;
  bus.emit(event);
  stop();
  bus.emit(event);
  bus.on(value => seen.push(value));
  bus.close();
  bus.on(value => seen.push(value));
  bus.emit(event);
  expect(seen).toEqual([event]);
});
