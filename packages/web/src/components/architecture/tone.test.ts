import { expect, test } from 'vitest';
import { roleIconOf } from './tone';

test('roleIconOf matches whole words so Client never maps to terminal via cli', () => {
  expect(roleIconOf({ id: 'client', name: 'Client' })).toBe('monitor');
  expect(roleIconOf({ id: 'web_client', name: 'Web Client' })).toBe('monitor');
  expect(roleIconOf({ id: 'my-cli', name: 'My CLI' })).toBe('terminal');
  expect(roleIconOf({ id: 'tools', name: 'Tools' })).toBe('terminal');
  expect(roleIconOf({ id: 'cmd/api', name: 'API (cmd)' })).toBe('server');
  expect(roleIconOf({ id: 'domain', name: 'Domain' })).toBe('package');
});
