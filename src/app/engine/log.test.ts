import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { logTo } from './log';

suite('The engine\'s log file, kept open (performance, item 6)', () => {
  let dir: string;
  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-log-'));
  });
  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lines = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);

  test('each line is added to the file with its time, level, event and facts; a log already there is carried on', () => {
    const file = path.join(dir, 'deep', 'relay.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'earlier line\n');
    const log = logTo(file);
    log.info('app.engine_started', { project: '/p' });
    log.warn('store.listener_failed');
    const written = lines(file);
    assert.equal(written.length, 3);
    assert.equal(written[0], 'earlier line');
    assert.match(written[1], /^\d{4}-\d\d-\d\dT[\d:.]+Z info app\.engine_started \{"project":"\/p"\}$/);
    assert.match(written[2], /Z warn store\.listener_failed$/);
    log.close();
  });

  test('past its limit the log is moved to relay.log.1 and a new one begun, counted without looking at the file', () => {
    const file = path.join(dir, 'relay.log');
    const log = logTo(file, 200);
    for (let n = 0; n < 12; n++) {
      log.info('line', { n });
    }
    assert.equal(fs.existsSync(`${file}.1`), true);
    const kept = [...lines(`${file}.1`), ...lines(file)].map((line) => Number(/"n":(\d+)/.exec(line)?.[1]));
    // (one older log is kept: the newest lines are all there, in order, none lost at the move)
    assert.deepEqual(kept, kept.slice().sort((a, b) => a - b));
    assert.equal(kept.at(-1), 11);
    assert.ok(fs.statSync(file).size <= 200 + 80);
    log.close();
  });

  test('a log deleted by hand is begun again', () => {
    const file = path.join(dir, 'relay.log');
    const log = logTo(file, undefined, 0);
    log.info('one');
    fs.rmSync(file);
    log.info('two');
    assert.deepEqual(lines(file).map((line) => line.split(' ')[2]), ['two']);
    log.close();
  });
});
