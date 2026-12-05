import * as assert from 'node:assert/strict';
import { DISK_READ_EVERY, DiskUse, diskReader, diskFinding, type DiskFs, type DiskReading } from './diskUse';

const GB = 1024 ** 3;
/** A fake disk: files with sizes, and a disk of `total` bytes with `free` of them free. */
const fakeFs = (files: Record<string, number>, total: number, free: number, counts = { statfs: 0 }): DiskFs => ({
  statfs: async () => {
    counts.statfs++;
    return { bsize: 1, blocks: total, bavail: free };
  },
  readdir: async (target) => {
    const prefix = `${target}/`;
    const names = new Map<string, boolean>();
    for (const file of Object.keys(files).filter((name) => name.startsWith(prefix))) {
      const rest = file.slice(prefix.length);
      names.set(rest.split('/')[0], rest.includes('/'));
    }
    if (!names.size) {
      throw new Error('not a folder');
    }
    return [...names].map(([name, isDirectory]) => ({ name, isDirectory, isFile: !isDirectory }));
  },
  size: async (target) => files[target] ?? 0,
});
const reading = (usedPercent: number): DiskReading => ({ total: 100 * GB, free: (100 - usedPercent) * GB, places: [] });
const later = () => new Promise((resolve) => setImmediate(resolve));

suite('Relay disk use', () => {
  test('nothing below 80% used, a warning at 80%, a problem at 90%', () => {
    assert.equal(diskFinding(reading(79)), undefined);
    assert.equal(diskFinding(reading(80))?.severity, 'warning');
    assert.equal(diskFinding(reading(89))?.severity, 'warning');
    assert.equal(diskFinding(reading(90))?.severity, 'problem');
    assert.equal(diskFinding(undefined), undefined);
  });

  test('the line names percent used, free space and the three largest places', async () => {
    const files = { '/a/x': 5 * GB, '/b/y': 3 * GB, '/b/z/w': 2 * GB, '/c/q': 1 * GB, '/d/q': 0.5 * GB };
    const use = new DiskUse({ home: '/', places: { 'build copies': '/a', backups: '/b', uploads: '/c', store: '/d' } }, fakeFs(files, 100 * GB, 15 * GB));
    const found = diskFinding(await use.read());
    assert.equal(found?.severity, 'warning');
    assert.equal(found?.what, "Relay's disk is 85% full (15.0 GB free). Largest of Relay's own: build copies 5.0 GB, backups 5.0 GB, uploads 1.0 GB.");
  });

  test('sizes are read once in 30 minutes, in the background; a failed read adds nothing and breaks nothing', async () => {
    const counts = { statfs: 0 };
    const use = new DiskUse({ home: '/', places: { a: '/a' } }, fakeFs({ '/a/x': 10 }, 100, 5, counts));
    assert.equal(use.last(1000), undefined);
    await later();
    assert.equal(use.last(2000)?.places[0].bytes, 10);
    use.last(1000 + DISK_READ_EVERY - 1);
    await later();
    assert.equal(counts.statfs, 1);
    use.last(1000 + DISK_READ_EVERY);
    await later();
    assert.equal(counts.statfs, 2);

    const broken = new DiskUse({ home: '/', places: {} }, { ...fakeFs({}, 1, 1), statfs: () => Promise.reject(new Error('no')) });
    assert.equal(broken.last(1), undefined);
    await later();
    assert.equal(broken.last(2), undefined);
  });

  test('a store in memory gives no places and the real disk is still read', async () => {
    const read = diskReader(process.cwd(), ':memory:', undefined);
    assert.equal(read(1), undefined);
    for (let tries = 0; tries < 200 && !read(2); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const found = read(2);
    assert.deepEqual(found?.places, []);
    assert.ok(found && found.total > 0);
  });
});
