import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { insideForReal } from './ProductRuns';

suite("A trial run never deletes the owner's data through a linked folder", () => {
  test('a file under a folder of the copy that links to the project is not inside the copy', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-link-'));
    const project = path.join(tmp, 'project');
    const copy = path.join(tmp, 'copy');
    fs.mkdirSync(path.join(project, 'data'), { recursive: true });
    fs.writeFileSync(path.join(project, 'data', 'app.db'), 'the real data');
    fs.mkdirSync(path.join(copy, 'src'), { recursive: true });
    // (worktrees.json `link`: the copy's data folder is the project's own)
    fs.symlinkSync(path.join(project, 'data'), path.join(copy, 'data'));
    assert.equal(insideForReal(copy, path.join(copy, 'data', 'app.db')), false);
    assert.equal(insideForReal(copy, path.join(copy, 'src', 'notes.txt')), true);
    assert.equal(insideForReal(copy, path.join(copy, 'new', 'deep', 'file.txt')), true);
    fs.symlinkSync(path.join(project, 'data', 'app.db'), path.join(copy, 'src', 'db'));
    assert.equal(insideForReal(copy, path.join(copy, 'src', 'db')), false, 'a linked file too');
    assert.equal(fs.readFileSync(path.join(project, 'data', 'app.db'), 'utf8'), 'the real data');
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
