import * as assert from 'node:assert/strict';
import { watchLoopDelay, type DelayMonitor, type LoopDelayReading } from './loopDelay';

/** A monitor whose delays are set by the test (in nanoseconds, as Node's is), and a timer the test fires. */
function fakes() {
  const monitor = { on: false, resets: 0, p90: 0, max: 0 };
  const fake: DelayMonitor = {
    enable: () => (monitor.on = true),
    disable: () => !(monitor.on = false),
    reset: () => void (monitor.resets++, (monitor.p90 = 0), (monitor.max = 0)),
    percentile: (percentile) => (percentile === 90 ? monitor.p90 : -1),
    get max() {
      return monitor.max;
    },
  };
  const timer = { tick: () => undefined as void, every: 0, unrefed: false, cleared: false };
  const handle = { unref: () => (timer.unrefed = true) };
  const timers = {
    setInterval: (callback: () => void, every: number) => ((timer.tick = callback), (timer.every = every), handle),
    clearInterval: (given: unknown) => void (timer.cleared = given === handle),
  };
  const lines: [string, unknown][] = [];
  const readings: LoopDelayReading[] = [];
  const watching = watchLoopDelay({ log: { info: (event, facts) => lines.push([event, facts]) }, onReading: (reading) => readings.push(reading), monitor: fake, timers });
  return { monitor, timer, lines, readings, watching };
}

suite('The engine measuring its own thread', () => {
  test("a minute's reading gives the worst and the 90th-percentile delay in milliseconds, logs one line and resets", () => {
    const { monitor, timer, lines, readings } = fakes();
    assert.equal(monitor.on, true);
    assert.equal(timer.every, 60_000);
    monitor.p90 = 812_400_000;
    monitor.max = 4_400_000_000;
    timer.tick();
    assert.deepEqual(lines, [['engine.loop_delay', { p90: 812, max: 4400 }]]);
    assert.deepEqual(readings, [{ p90: 812, max: 4400 }]);
    assert.equal(monitor.resets, 1);
    // (the next minute is measured on its own)
    timer.tick();
    assert.deepEqual(readings[1], { p90: 0, max: 0 });
  });

  test('its timer does not keep the engine alive, and stopping it clears the timer and the monitor', () => {
    const { monitor, timer, watching } = fakes();
    assert.equal(timer.unrefed, true);
    watching.stop();
    assert.equal(timer.cleared, true);
    assert.equal(monitor.on, false);
  });
});
