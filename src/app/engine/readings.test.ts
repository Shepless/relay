import * as assert from 'node:assert';
import { MODELS_EVERY_MS, STALE_MS, USAGE_EVERY_MS, watchReadings } from './readings';

suite('Usage and models are read on the timers only while someone looks or something works (performance, item 2)', () => {
  const world = (start: { reader?: boolean; working?: number } = {}) => {
    const at = { reader: start.reader ?? true, working: start.working ?? 0, now: 1_000_000 };
    const read: string[] = [];
    const watch = watchReadings({ reader: () => at.reader, working: () => at.working, readUsage: () => void read.push('usage'), readModels: () => void read.push('models'), now: () => at.now });
    return { at, read, watch };
  };

  test('with the window hidden and nothing at work, the timers read nothing', () => {
    const { read, watch } = world();
    watch.attend(false);
    watch.usageTick();
    watch.modelsTick();
    assert.deepEqual(read, []);
    watch.stop();
  });

  test('while the window shows, or an agent works with it hidden, they read as before', () => {
    const { at, read, watch } = world();
    assert.deepEqual([USAGE_EVERY_MS, MODELS_EVERY_MS], [5 * 60_000, 15 * 60_000]);
    watch.usageTick();
    watch.modelsTick();
    assert.deepEqual(read, ['usage', 'models'], 'the window is taken to be showing until the main process says');
    watch.attend(false);
    at.working = 1;
    watch.usageTick();
    watch.modelsTick();
    assert.deepEqual(read, ['usage', 'models', 'usage', 'models']);
    watch.stop();
  });

  test('a project that does not read for all reads nothing, shown or not', () => {
    const { at, read, watch } = world({ reader: false, working: 2 });
    watch.usageTick();
    watch.modelsTick();
    watch.attend(false);
    at.now += STALE_MS;
    watch.attend(true);
    assert.deepEqual(read, []);
    watch.stop();
  });

  test('coming back to the window reads at once what is over fifteen minutes old, and nothing that is fresh', () => {
    const { at, read, watch } = world();
    watch.usageTick();
    watch.modelsTick();
    watch.attend(false);
    at.now += STALE_MS - 1;
    watch.attend(true);
    assert.deepEqual(read, ['usage', 'models'], 'both were read under fifteen minutes ago');
    watch.attend(false);
    at.now += 60 * 60_000;
    watch.usageTick();
    assert.deepEqual(read, ['usage', 'models'], 'hidden for an hour: nothing read meanwhile');
    watch.attend(true);
    assert.deepEqual(read, ['usage', 'models', 'models', 'usage']);
    // (told again that it shows: nothing more)
    watch.attend(true);
    assert.equal(read.length, 4);
    watch.stop();
  });
});
