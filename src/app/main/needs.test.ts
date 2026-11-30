import * as assert from 'node:assert/strict';
import { liveNeeds } from './needs';

suite('The Dock count', () => {
  test('counts the needs of engines that are up, and only theirs: one stopped, or not yet said, adds nothing', () => {
    assert.equal(liveNeeds([]), 0);
    assert.equal(liveNeeds([{ up: true, needs: 2 }, { up: true, needs: 3 }]), 5);
    assert.equal(liveNeeds([{ up: true, needs: 2 }, { up: false, needs: 3 }, { up: true, needs: null }]), 2);
    // (a project taken out is no longer among the engines at all)
    const engines = new Map([['a', { up: true, needs: 1 }], ['b', { up: true, needs: 4 }]]);
    engines.delete('b');
    assert.equal(liveNeeds(engines.values()), 1);
  });
});
