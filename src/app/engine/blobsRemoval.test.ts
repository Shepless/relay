import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Runtime } from '../../runtime/Runtime';
import { Blobs } from '../../runtime/store/Blobs';
import { JournalStore } from '../../runtime/store/JournalStore';
import { StoreCore } from '../../runtime/store/StoreCore';
import { forgetProjectData, projectHome } from '../projectList';
import { removalOf } from './removal';

/** A project's pictures and long outputs are kept beside its store (`Blobs`): its data, counted and deleted with it. */
suite('Removing a project: the files beside its store', () => {
  let world: { dir: string };
  setup(() => {
    world = { dir: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-blobs-remove-'))) };
  });
  teardown(() => fs.rmSync(world.dir, { recursive: true, force: true }));

  test('deleting Relay\'s data for a project takes its files with it; the drawer counts them in the store', async () => {
    const before = process.env.RELAY_HOME;
    process.env.RELAY_HOME = path.join(world.dir, 'relay-home');
    try {
      const id = 'abcdef012345';
      const home = projectHome(id);
      fs.mkdirSync(home, { recursive: true });
      const core = new StoreCore({ path: path.join(home, 'relay.db') });
      const journal = new JournalStore(core);
      journal.blobs = new Blobs(path.join(home, 'blobs'));
      journal.createSession({ id: 's', agentName: 'Lead', runnerKind: 'fake' });
      journal.upsertItem({ sessionId: 's', kind: 'user_message', payload: { text: 'see', images: [{ mimeType: 'image/png', data: randomBytes(100 * 1024).toString('base64') }] } });
      assert.equal(fs.readdirSync(path.join(home, 'blobs')).length, 1);
      core.close();
      const view = await removalOf({ runtime: { journal: { listSessions: () => [] } } as unknown as Runtime, plan: () => undefined, root: world.dir, home, copiesHome: undefined });
      assert.ok(view.sizes.store >= 100 * 1024, `the store counts its files: ${view.sizes.store}`);
      forgetProjectData(id);
      assert.equal(fs.existsSync(path.join(home, 'blobs')), false);
      assert.equal(fs.existsSync(home), false);
    } finally {
      if (before === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = before;
      }
    }
  });

});
