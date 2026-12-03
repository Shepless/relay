// Compiles the tests into out/ (`npm run compile-tests`), and with --lint lints at the same time (`npm test`'s
// pretest). Both TypeScript builds are incremental: out/ is kept between runs, so a run after a small change only
// compiles what it touched. What a build leaves behind of a source that is gone (a deleted or renamed test) is
// removed afterwards, so it can never run. Deleting out/ starts from nothing.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "out");
const require = createRequire(import.meta.url);
const tsc = require.resolve("typescript/bin/tsc");
const eslint = path.join(path.dirname(require.resolve("eslint/package.json")), "bin", "eslint.js");

/** Runs one step; its output is printed when it ends, under its name, so steps run side by side stay readable. */
function step(name, args) {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => {
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      if (code !== 0) {
        process.stderr.write(`✗ ${name} failed (${seconds} s)\n${output}`);
      } else if (output.trim()) {
        process.stdout.write(output);
      }
      if (process.env.RELAY_TEST_TIMES) {
        console.log(`  ${name}: ${seconds} s`);
      }
      resolve(code === 0);
    });
  });
}

/** Removes each compiled file under `dir` whose source (under `sources`) no longer exists. */
function prune(dir, sources) {
  if (!fs.existsSync(dir)) {
    return;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (file !== path.join(OUT, "webview-test")) {
        prune(file, path.join(sources, entry.name));
      }
      continue;
    }
    const base = /^(.*)\.js(\.map)?$/.exec(entry.name)?.[1] ?? /^(.*)\.d\.ts$/.exec(entry.name)?.[1];
    if (base !== undefined && ![".ts", ".tsx"].some((ext) => fs.existsSync(path.join(sources, base + ext)))) {
      fs.rmSync(file);
    }
  }
}

const lint = process.argv.includes("--lint");
// (ESLint's cache does not see a change to Relay's own rules in scripts/eslint/: the cache is named after them)
const rules = createHash("sha1");
for (const file of ["eslint.config.mjs", ...fs.readdirSync(path.join(ROOT, "scripts", "eslint")).sort().map((name) => path.join("scripts", "eslint", name))]) {
  rules.update(fs.readFileSync(path.join(ROOT, file)));
}
const lintCache = `out/.eslintcache-${rules.digest("hex").slice(0, 12)}`;
const cores = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
// (use parallel eslint workers only on a cold cache: on an incremental run few files change and worker startup is slower)
const lintConcurrency = !fs.existsSync(path.join(ROOT, lintCache)) ? Math.max(1, Math.min(2, Math.floor((cores - 2) / 2))) : 1;
const lintArgs = [eslint, "src", "webview/app", "--max-warnings", "0", ...(lintConcurrency > 1 ? ["--concurrency", String(lintConcurrency)] : []), "--cache", "--cache-strategy", "content", "--cache-location", lintCache];
const steps = [
  step("tsc (src)", [tsc, "-p", ".", "--outDir", "out", "--sourceMap", "false", "--incremental", "--tsBuildInfoFile", "out/.tsbuildinfo"]),
  step("tsc (webview)", [tsc, "-p", "webview/tsconfig.test.json", "--incremental", "--tsBuildInfoFile", "out/webview-test/.tsbuildinfo"]),
  ...(lint ? [step("lint", lintArgs)] : []),
];
const ok = (await Promise.all(steps)).every(Boolean);
prune(OUT, path.join(ROOT, "src"));
prune(path.join(OUT, "webview-test"), ROOT);
process.exit(ok ? 0 : 1);
