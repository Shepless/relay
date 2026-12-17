import { EventEmitter } from 'node:events';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { RepoEventBus, type RepoEvent } from './events';
import { tempRepo } from './fixture';
import { RepoWatcher } from './watcher';

afterEach(() => { vi.useRealTimers(); });

test('only active directories emit debounced edits and atomic git changes, until close', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  for (const name of ['src', 'dist', '.next', 'node_modules']) mkdirSync(join(repo, name));
  const bus = new RepoEventBus();
  const seen: RepoEvent[] = [];
  bus.on(event => seen.push(event));
  const dirs = new Map<string, (event: string, name: string) => void>();
  const watcher = new RepoWatcher(bus, (dir, change) => {
    dirs.set(dir, change);
    return Object.assign(new EventEmitter(), { close: () => dirs.delete(dir) });
  });
  expect(dirs.size).toBe(0);
  await watcher.start(repo);
  vi.useFakeTimers();
  const git = join(realpathSync(repo), '.git');
  expect([...dirs.keys()].sort()).toEqual([repo, join(repo, 'src'), git, join(git, 'refs', 'heads')].sort());
  dirs.get(join(repo, 'src'))!('change', 'file');
  vi.advanceTimersByTime(599);
  dirs.get(repo)!('change', 'file');
  vi.advanceTimersByTime(599);
  expect(seen).toEqual([]);
  vi.advanceTimersByTime(1);
  dirs.get(git)!('rename', 'HEAD');
  dirs.get(git)!('rename', 'index');
  vi.advanceTimersByTime(600);
  dirs.get(repo)!('change', 'file');
  watcher.close();
  vi.advanceTimersByTime(600);
  expect(dirs.size).toBe(0);
  expect(seen.map(event => event.type)).toEqual(['working_tree.dirty', 'head.changed']);
});

test('watch quota failure switches to a single stoppable refresh timer', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const bus = new RepoEventBus();
  const seen: RepoEvent[] = [];
  bus.on(event => seen.push(event));
  vi.useFakeTimers();
  const watcher = new RepoWatcher(bus, () => { throw new Error('watch quota'); });
  await watcher.start(repo);
  vi.advanceTimersByTime(5000);
  watcher.close();
  vi.advanceTimersByTime(5000);
  expect(seen).toEqual([{ type: 'working_tree.dirty', path: repo }]);
});
