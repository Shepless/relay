import { expect, test } from 'vitest';
import { AuditProgress } from './audit-progress';

test('only verified answers earn progress, and a settled pass ignores late news', () => {
  const audit = new AuditProgress(['part', 'part', 'connections', 'design'], [0]);
  expect([audit.percent, audit.label]).toEqual([27, 'Waiting for a reviewer']);
  audit.waiting(1);
  audit.granted(1);
  audit.session(1, 'b');
  expect([audit.label, audit.sessionId]).toEqual(['Reviewing 1 part · 1 of 4 done', 'b']);
  audit.finish(1, false);
  audit.granted(1);
  audit.session(1, 'late');
  audit.finish(1, true);
  expect([audit.percent, audit.sessionId]).toEqual([27, null]);
  audit.granted(3);
  audit.session(3, 'd');
  expect(audit.label).toBe('Checking design');
  audit.granted(2);
  audit.session(2, 'c');
  expect([audit.label, audit.sessionId]).toEqual(['Checking connections and design', 'c']);
  audit.session(2, null);
  expect(audit.sessionId).toBe('d');
});
