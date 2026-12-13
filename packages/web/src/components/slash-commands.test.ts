import { expect, test } from 'vitest';
import { insertCommand, insertPlaybook, readSlash, slashHint, slashTrigger } from './slash-commands';

test('a command opens only at column 0 before any space or second slash; a slug after /workflow opens the playbooks, an @ there is a mention', () => {
  expect(slashTrigger('/', 1)).toEqual({ kind: 'command', query: '' });
  expect(slashTrigger('/Sta', 4)).toEqual({ kind: 'command', query: 'sta' });
  expect(slashTrigger('/home/foo', 9)).toBeNull();
  expect(slashTrigger('see /status', 11)).toBeNull();
  expect(slashTrigger('/status now', 11)).toBeNull();
  expect(slashTrigger('/workflow re', 12)).toEqual({ kind: 'playbook', query: 're', from: 10, to: 12 });
  expect(slashTrigger('/workflow @M3', 13)).toBeNull();
  expect(slashTrigger('/workflow research brief', 24)).toBeNull();

  expect(insertCommand('/wo', 'workflow')).toEqual({ text: '/workflow ', caret: 10 });
  expect(insertCommand('/st then', 'status')).toEqual({ text: '/status then', caret: 7 });
  expect(insertCommand('/ab', 'abtest')).toEqual({ text: '/abtest', caret: 7 });
  expect(insertPlaybook('/workflow re', { from: 10, to: 12 }, 'research')).toEqual({ text: '/workflow research ', caret: 19 });
});

test('a message reads as a command, a path or plain text, and says why a command cannot run', () => {
  expect(readSlash('Plan the release', false)).toBeNull();
  expect(readSlash('/home/me/notes.md is broken', false)).toBeNull();
  expect(readSlash('/deploy now', false)).toEqual({ ok: false, error: 'No command /deploy. Type / to see the commands.' });
  expect(readSlash('/workflow research  Design @M36 cleanly ', false)).toEqual({ ok: true, command: { name: 'workflow', slug: 'research', objective: 'Design @M36 cleanly' } });
  expect(readSlash('/workflow research', false)).toEqual({ ok: false, error: 'Add a brief for research: what should it work on?' });
  expect(readSlash('/workflow', false)).toEqual({ ok: false, error: 'Pick a playbook after /workflow.' });
  expect(readSlash('/btw why\nso slow?', true)).toEqual({ ok: true, command: { name: 'btw', question: 'why\nso slow?' } });
  expect(readSlash('/btw', false)).toEqual({ ok: false, error: 'Ask your question after /btw.' });
  expect(readSlash('/compact', true)).toEqual({ ok: false, error: 'Lead is replying — compact once it finishes' });
  expect(readSlash('/compact', false)).toEqual({ ok: true, command: { name: 'compact' } });
  // what follows /abtest is the slices @-mentioned, read from the mentions picked, so any of it is accepted
  expect(readSlash('/abtest @M48/01 @M48/02', true)).toEqual({ ok: true, command: { name: 'abtest' } });
  expect(readSlash('/status please', false)).toEqual({ ok: false, error: '/status takes nothing after it.' });
  expect(readSlash('/usage', true)).toEqual({ ok: true, command: { name: 'usage' } });
  expect(readSlash('/usage now', false)).toEqual({ ok: false, error: '/usage takes nothing after it.' });
});

test('the hint lights the argument being typed; the last one takes the rest, and a command without arguments has none', () => {
  const states = (text: string) => slashHint(text)?.args.map((arg) => `${arg.name}:${arg.state}`) ?? null;
  expect(states('/workflow')).toEqual(['playbook:current', 'brief:todo']);
  expect(states('/workflow resea')).toEqual(['playbook:current', 'brief:todo']);
  expect(states('/workflow research Design it')).toEqual(['playbook:done', 'brief:current']);
  expect(states('/btw why is it')).toEqual(['question:current']);
  expect(states('/status')).toBeNull();
  expect(states('/usage')).toBeNull();
  expect(states('/nope x')).toBeNull();
});
