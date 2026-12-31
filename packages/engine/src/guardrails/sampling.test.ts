import { expect, test } from 'vitest';
import { spreadAcrossFolders as scannerSample } from '../architecture/scanner';
import { spreadAcrossFolders } from './sampling';

test('each round starts with local files, then sorted siblings at every depth', () => {
  const paths = ['z/1', 'a/z/1', 'b', 'a/a/1', 'a/local', 'z/2', 'a/a/2', 'a', 'a/local2'];
  expect(scannerSample(paths)).toEqual([
    'b', 'a/local', 'z/1', 'a', 'a/a/1', 'z/2', 'a/z/1', 'a/local2', 'a/a/2',
  ]);
});

test('one busy folder drains after thousands of singleton folders drop out', () => {
  const busy = Array.from({ length: 25_000 }, (_, i) => 'busy/' + i);
  const singletons = busy.map((_, i) => 'single' + i + '/file');
  const nested = singletons.map(path => 'busy/' + path);
  const paths = [...busy, ...singletons, ...nested];
  const visits = [0, 0];
  const result = spreadAcrossFolders(paths, depth => {
    visits[depth] = visits[depth]! + 1;
    if (visits[depth]! > paths.length) throw new Error(`Too many queue inspections at depth ${depth}`);
  });
  expect(visits).toEqual([paths.length, busy.length + nested.length]);
  expect(result).toEqual([busy[0], ...singletons.sort(), ...nested.sort(), ...busy.slice(1)]);
});

test('very deep shared prefixes do not consume the call stack', () => {
  const prefix = 'dir/'.repeat(20_000);
  const paths = [prefix + 'z/file', prefix + 'a/file', prefix + 'own'];
  expect(spreadAcrossFolders(paths)).toEqual(paths.toReversed());
});
