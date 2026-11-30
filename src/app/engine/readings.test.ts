import * as assert from 'node:assert';
import { STALE_MS, USAGE_EVERY_MS, watchReadings } from './readings';

suite('Usage is read on its timer only while someone looks or something works; models only when a place that shows them is opened (performance, item 2; the owner\'s morning)', () => {
  const world = (start: { reader?: boolean; working?: number } = {}) => {
    const at = { reader: start.reader ?? true, working: start.working ?? 0, now: 1_000_000, offeredAt: -Infinity };
    const read: string[] = [];
    const watch = watchReadings({ reader: () => at.reader, working: () => at.working, readUsage: () => void read.push('usage'), readModels: () => void read.push('models'), modelsReadAt: () => at.offeredAt, now: () => at.now });
    return { at, read, watch };
  };

  test('with the window hidden and nothing at work, the timer reads nothing', () => {
    const { read, watch } = world();
    watch.attend(false);
    watch.usageTick();
    assert.deepEqual(read, []);
    watch.stop();
  });

  test('while the window shows, or an agent works with it hidden, usage is read on its timer; models never are', () => {
    const { at, read, watch } = world();
    assert.equal(USAGE_EVERY_MS, 5 * 60_000);
    watch.usageTick();
    assert.deepEqual(read, ['usage'], 'the window is taken to be showing until the main process says');
    watch.attend(false);
    at.working = 1;
    watch.usageTick();
    assert.deepEqual(read, ['usage', 'usage']);
    // (made the one that reads for all: the usage a moment later, and no AI tool is started for its models)
    watch.madeReader();
    assert.deepEqual(read, ['usage', 'usage']);
    watch.stop();
  });

  test('opening a place that shows the models reads them when the last reading is over fifteen minutes old, and not again sooner', () => {
    const { at, read, watch } = world();
    watch.modelsWanted();
    assert.deepEqual(read, ['models']);
    at.now += STALE_MS - 1;
    watch.modelsWanted();
    assert.deepEqual(read, ['models'], 'read under fifteen minutes ago: the cached reading stands');
    at.now += 1;
    watch.modelsWanted();
    assert.deepEqual(read, ['models', 'models']);
    watch.stop();
  });

  test('a project that does not read for all reads no usage, shown or not; its models only when the owner opens a place that shows them there', () => {
    const { at, read, watch } = world({ reader: false, working: 2 });
    watch.usageTick();
    watch.attend(false);
    at.now += STALE_MS;
    watch.attend(true);
    assert.deepEqual(read, []);
    watch.modelsWanted();
    assert.deepEqual(read, ['models']);
    watch.stop();
  });

  test('coming back to the window reads at once usage that is over fifteen minutes old, and nothing that is fresh; never the models', () => {
    const { at, read, watch } = world();
    watch.usageTick();
    watch.attend(false);
    at.now += STALE_MS - 1;
    watch.attend(true);
    assert.deepEqual(read, ['usage'], 'read under fifteen minutes ago');
    watch.attend(false);
    at.now += 60 * 60_000;
    watch.usageTick();
    assert.deepEqual(read, ['usage'], 'hidden for an hour: nothing read meanwhile');
    watch.attend(true);
    assert.deepEqual(read, ['usage', 'usage']);
    watch.attend(true);
    assert.equal(read.length, 2);
    watch.stop();
  });

  test('how old the models reading is is one fact for the app: one another project shared, or one kept from before a restart, is not read again for fifteen minutes', () => {
    const { at, read, watch } = world({ reader: false });
    at.offeredAt = at.now - 60_000;
    watch.modelsWanted();
    assert.deepEqual(read, [], 'read a minute ago in another project: not started again here');
    at.now += STALE_MS - 60_000 - 1;
    watch.modelsWanted();
    assert.deepEqual(read, []);
    at.now += 1;
    watch.modelsWanted();
    assert.deepEqual(read, ['models'], 'fifteen minutes on: read');
    // (the reading under way, or one that failed, counts as read here: not started again at each opening)
    watch.modelsWanted();
    assert.deepEqual(read, ['models']);
    watch.stop();
  });
});
