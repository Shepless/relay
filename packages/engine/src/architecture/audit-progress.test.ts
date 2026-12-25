import { expect, test } from 'vitest';
import { AuditProgress, type AuditPass } from './audit-progress';

const reader = (folder: string, files = 2): AuditPass => ({ kind: 'reader', folder, files });

const run = (audit: AuditProgress, index: number): void => {
  audit.waiting(index);
  audit.granted(index);
  audit.session(index, `s${index}`);
};

test('25 groups finishing out of order advance from 5 to 95, then 96 while saving and 100 on commit', () => {
  const audit = new AuditProgress(Array.from({ length: 25 }, (_, at) => reader(`web/${at}`)));
  const shown = [audit.percent];
  for (let step = 0; step < 25; step += 1) {
    const index = (step * 7) % 25;
    run(audit, index);
    audit.finish(index, true);
    shown.push(audit.percent);
  }
  expect(shown).toEqual(Array.from({ length: 26 }, (_, done) => 5 + Math.floor((90 * done) / 25)));
  expect(audit.audit).toMatchObject({ chunks: 25, completedChunks: 25, covered: 50, files: 50 });
  audit.committed();
  expect(audit.percent).toBe(95);
  audit.publishing();
  expect([audit.percent, audit.label]).toEqual([96, 'Saving review…']);
  audit.committed();
  audit.halt();
  expect(audit.percent).toBe(100);
});

test('a retry starts at its saved share and names the folder, counts and role as passes change', () => {
  const audit = new AuditProgress(
    [{ kind: 'map' }, reader('web/screens', 3), reader('web/ui', 4), reader('engine/acp', 5), { kind: 'seams' },
      { kind: 'structure' }, { kind: 'synthesis' }],
    [0, 1],
  );
  expect([audit.percent, audit.label]).toEqual([30, 'Waiting for a reviewer']);
  expect(audit.audit).toEqual({ chunks: 3, completedChunks: 1, activeReaders: 0, covered: 3, files: 12, role: 'reader' });

  audit.granted(2);
  run(audit, 3);
  expect([audit.label, audit.sessionId]).toEqual(['Reading engine/acp (3 of 3)…', 's3']);
  audit.session(2, 's2');
  expect([audit.label, audit.sessionId]).toEqual(['Reading web/ui (2 of 3)…', 's2']);
  expect(audit.audit).toMatchObject({ activeReaders: 2, role: 'reader' });
  audit.finish(2, true);
  audit.finish(3, true);
  expect(audit.audit).toMatchObject({ completedChunks: 3, activeReaders: 0, covered: 12, role: 'architect' });

  run(audit, 5);
  expect(audit.label).toBe('Checking design…');
  run(audit, 4);
  expect([audit.label, audit.audit.role]).toEqual(['Checking connections…', 'architect']);
  audit.finish(4, true);
  audit.finish(5, true);
  run(audit, 6);
  expect(audit.label).toBe('Combining findings…');
});

test('a failed pass or a halted run holds the percentage and ignores late news', () => {
  const audit = new AuditProgress([{ kind: 'map' }, reader('web'), reader('engine'), reader('server')]);
  run(audit, 0);
  expect([audit.label, audit.audit.role]).toEqual(['Drawing the system map…', 'architect']);
  audit.finish(0, true);
  run(audit, 1);
  audit.finish(1, false);
  audit.granted(1);
  audit.session(1, 'late');
  audit.finish(1, true);
  expect([audit.percent, audit.sessionId]).toEqual([27, null]);

  audit.granted(2);
  run(audit, 3);
  audit.halt();
  expect(audit.label).toBe('Reading server (3 of 3)…');
  audit.finish(2, true);
  audit.session(3, 'late');
  audit.granted(3);
  audit.publishing();
  expect([audit.percent, audit.sessionId, audit.audit.completedChunks]).toEqual([27, null, 0]);
});

test('a run halted while saving holds 96 and its label, and never commits', () => {
  const audit = new AuditProgress([{ kind: 'map' }, reader('web')], [0]);
  run(audit, 1);
  audit.finish(1, true);
  audit.publishing();
  audit.halt();
  audit.committed();
  audit.finish(1, false);
  expect([audit.percent, audit.label, audit.audit.role]).toEqual([96, 'Saving review…', 'architect']);
});
