// Loaded first by every mocha process of a test run (scripts/runtime-test.mjs): the runner and, in a parallel run,
// each of its workers.
const fs = require("node:fs");
const path = require("node:path");

// Each process gets a temporary folder of its own, so test files running side by side never share one, whatever
// names they give what they make in it.
const root = process.env.RELAY_TEST_ROOT;
if (root) {
  const tmp = path.join(root, `tmp-${process.pid}`);
  fs.mkdirSync(tmp, { recursive: true });
  process.env.TMPDIR = tmp;
  process.env.TMP = tmp;
  process.env.TEMP = tmp;
}

// A long test file can run in parts, side by side: a part is a small file in out/.parts that sets
// global.relayTestPart and loads the test file afresh, and only every `of`-th of the file's tests, from `index`, is
// added. Every test is in exactly one part.
const { Suite } = require("mocha");
const addTest = Suite.prototype.addTest;
Suite.prototype.addTest = function (test) {
  const part = global.relayTestPart;
  if (part && part.seen++ % part.of !== part.index) {
    return this;
  }
  return addTest.call(this, test);
};
