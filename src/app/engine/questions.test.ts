import * as assert from 'node:assert';
import { Questions } from './questions';

/** A window that keeps what it was sent. */
const windowFor = () => {
  const sent: any[] = [];
  return { sent, postMessage: (message: unknown) => void sent.push(message) };
};
const quiet = { info: () => undefined };

suite('The app asks the owner in its own dialogs', () => {
  test('a confirmation goes to the window, and its answer comes back', async () => {
    const window = windowFor();
    const questions = new Questions(() => [window], quiet);
    const answer = questions.ask({ kind: 'confirm', message: 'Delete the slice?', action: 'Delete' });
    assert.deepEqual(window.sent[0], { type: 'ask', id: 1, question: { kind: 'confirm', message: 'Delete the slice?', action: 'Delete' } });
    questions.answer(1, true);
    assert.equal(await answer, true);
    assert.deepEqual(window.sent[1], { type: 'settled', id: 1 });
  });

  test('anything but a proper answer counts as cancelled', async () => {
    const window = windowFor();
    const questions = new Questions(() => [window], quiet);
    const confirm = questions.ask({ kind: 'confirm', message: 'Allow?', action: 'Allow' });
    const pick = questions.ask({ kind: 'pick', title: 'Which?', items: [{ label: 'a' }, { label: 'b' }] });
    const text = questions.ask({ kind: 'ask', title: 'Name', prompt: '' });
    questions.answer(1, 'yes');
    questions.answer(2, 5);
    questions.answer(3, 42);
    assert.deepEqual([await confirm, await pick, await text], [false, null, null]);
  });

  test('a pick answers with the place in the list; a line with its text', async () => {
    const window = windowFor();
    const questions = new Questions(() => [window], quiet);
    const pick = questions.ask({ kind: 'pick', title: 'Which?', items: [{ label: 'a' }, { label: 'b' }] });
    const text = questions.ask({ kind: 'ask', title: 'Name', prompt: '' });
    questions.answer(1, 1);
    questions.answer(2, 'npm test');
    assert.deepEqual([await pick, await text], [1, 'npm test']);
  });

  test('with no window, nobody can answer: cancelled at once, and the log says so', async () => {
    const logged: string[] = [];
    const questions = new Questions(() => [], { info: (event) => void logged.push(event) });
    assert.equal(await questions.ask({ kind: 'confirm', message: 'Allow?', action: 'Allow' }), false);
    assert.deepEqual(logged, ['app.question_unasked']);
  });

  test('the first answer counts; a window that connects later is asked what is still open', async () => {
    const first = windowFor();
    const second = windowFor();
    const windows = [first];
    const questions = new Questions(() => windows, quiet);
    const answer = questions.ask({ kind: 'confirm', message: 'Allow?', action: 'Allow' });
    windows.push(second);
    questions.joined(second);
    assert.equal(second.sent[0].type, 'ask');
    questions.answer(1, true);
    questions.answer(1, false);
    assert.equal(await answer, true);
    assert.deepEqual(second.sent[1], { type: 'settled', id: 1 });
  });

  test('a notice is only shown; quitting cancels what is open', async () => {
    const window = windowFor();
    const questions = new Questions(() => [window], quiet);
    questions.notice('Copied.');
    assert.deepEqual(window.sent[0], { type: 'ask', id: 1, question: { kind: 'notice', message: 'Copied.' } });
    const answer = questions.ask({ kind: 'ask', title: 'Name', prompt: '' });
    questions.cancelAll();
    assert.equal(await answer, null);
  });
});
