// Verbatim output the shared command runner is tested against, kept once so every test reads the same capture.

/** vitest 3.2.7's failing summary, captured from a real run. */
export const VITEST_FAILED = ' Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)\n   Start at  10:19:49\n';

/** pytest 9.2.0: one failing and one passing test. */
export const PYTEST_FAILED = `test_totals.py F.                                                        [100%]

=================================== FAILURES ===================================
________________________________ test_adds_tax _________________________________

    def test_adds_tax():
>       assert 12 == 13
E       assert 12 == 13

test_totals.py:2: AssertionError
=========================== short test summary info ============================
FAILED test_totals.py::test_adds_tax - assert 12 == 13
========================= 1 failed, 1 passed in 0.02s ==========================
`;

/** pytest 9.2.0: a test module whose import is not installed. */
export const PYTEST_NO_MODULE = `test_env.py:1: in <module>
    import nosuchpkg_xyz
E   ModuleNotFoundError: No module named 'nosuchpkg_xyz'
=========================== short test summary info ============================
ERROR test_env.py
!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!
=============================== 1 error in 0.11s ===============================
`;

/** vitest 3.2.7: a passing-looking stderr \`Error:\` line, then the failing test's report. */
export const VITEST_REPORT = `stderr | a.test.js > adds tax
Error: expected rejection from negative path

 FAIL  a.test.js > adds tax
AssertionError: expected 12 to be 13 // Object.is equality

 Test Files  1 failed (1)
      Tests  1 failed | 1 passed (2)
`;

/** go 1.23.4 \`go test -v\`. */
export const GO_FAILED = `=== RUN   TestAddsTax
    t_test.go:3: got 12 want 13
--- FAIL: TestAddsTax (0.00s)
=== RUN   TestOk
--- PASS: TestOk (0.00s)
FAIL
FAIL\texample.com/totals\t0.002s
FAIL
`;

/** cargo test, stable toolchain. */
export const CARGO_FAILED = `running 2 tests
test tests::ok ... ok
test tests::adds_tax ... FAILED

thread 'tests::adds_tax' (1836082) panicked at src/lib.rs:4:21:

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass \`--lib\`
`;

/** node 22 \`node --test --test-reporter=tap\`, its totals. */
export const TAP_FAILED = `1..2
# tests 2
# suites 0
# pass 1
# fail 1
# cancelled 0
`;

/** Each as printed by the tool itself when its environment is missing. */
export const NO_ENVIRONMENT = {
  'a Python module run that is not installed': '/usr/bin/python3: No module named pytest\n',
  'an unreachable Docker daemon': 'failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory\n',
  'no Rust toolchain': "error: rustup could not choose a version of cargo to run, because one wasn't specified explicitly, and no default is configured.\n",
  'a missing cargo subcommand': 'error: no such command: `nextest`\n',
  'a Go toolchain that is too old': 'go: go.mod requires go >= 1.99 (running go 1.23.4; GOTOOLCHAIN=local)\n',
  'a missing venv': 'sh: 1: .: cannot open .venv/bin/activate: No such file\n',
};
