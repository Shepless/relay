// The environment every AI runner (and so every relay-mcp bridge and tool shell it starts) is given: a strict
// allowlist of the engine's own environment, never a copy of it (M42 Decision #2, Gates 2 and 4). A runner's
// `/proc/<pid>/environ` is readable by anything running as its UID, so no Relay secret may ever be in it: the updater
// token, the ToolServer token (handed over in a 0600 file instead, `provider-dirs.ts`), cloud and Docker credentials.
//
// What passes from the host: runtime, locale and PATH variables, the provider variables a runner signs in or is
// configured with, the M43 containment hints, and the M42/02 read-only git keys. What the engine sets itself (the
// launch's env, `readOnlyGitEnv()`, the session's runtime dirs) passes too, but the secret denylist still applies.

/** Host variables a runner may see, by exact name. */
const SAFE_NAMES: ReadonlySet<string> = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TERM', 'TZ', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR',
  'TMPDIR', 'TMP', 'TEMP',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  // M42/02 `readOnlyGitEnv()`'s fixed keys; its numbered GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n match `GIT_CONFIG_ENTRY`
  'GIT_TERMINAL_PROMPT', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT',
]);

/** M43 containment hints (`pipeline/containment.ts` `concurrencyHints`): passed from the host as well as set per lease. */
const CONTAINMENT_HINTS: ReadonlySet<string> = new Set([
  'RELAY_CPU_BUDGET', 'VITEST_MAX_WORKERS', 'JEST_WORKERS', 'PYTEST_XDIST_WORKERS', 'CARGO_BUILD_JOBS', 'RAYON_NUM_THREADS',
  'GOMAXPROCS', 'UV_THREADPOOL_SIZE', 'OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MAKEFLAGS', 'NODE_OPTIONS',
]);

/** Host variable prefixes a runner may see: locale, and the providers' own sign-in and configuration. */
const SAFE_PREFIXES: readonly string[] = [
  'LC_', 'ANTHROPIC_', 'CLAUDE_', 'OPENAI_', 'CODEX_', 'GEMINI_', 'GOOGLE_', 'VERTEX_', 'AGY_', 'ANTIGRAVITY_', 'OPENCODE_',
];

const GIT_CONFIG_ENTRY = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/;

/** Never in a runner's environment, whoever set it. */
const DENIED_NAMES: ReadonlySet<string> = new Set([
  'RELAY_UPDATER_TOKEN', 'UPDATER_TOKEN', 'RELAY_TOOL_TOKEN', 'RELAY_ADMIN_TOKEN',
  'SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN', 'NPM_TOKEN', 'NODE_AUTH_TOKEN',
]);

/** Never in a runner's environment, whoever set it, except the containment hints (`RELAY_CPU_BUDGET`). */
const DENIED_PREFIXES: readonly string[] = ['RELAY_', 'AWS_', 'DOCKER_', 'LD_', 'DYLD_'];

/** Whether `name` may never reach a runner. */
function isDeniedRunnerVar(name: string): boolean {
  if (DENIED_NAMES.has(name)) return true;
  if (CONTAINMENT_HINTS.has(name)) return false;
  return DENIED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** Whether host variable `name` is on the allowlist (and not denied). */
export function isAllowedHostVar(name: string): boolean {
  if (isDeniedRunnerVar(name)) return false;
  return SAFE_NAMES.has(name) || CONTAINMENT_HINTS.has(name) || GIT_CONFIG_ENTRY.test(name)
    || SAFE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * A runner's environment: the allowlisted part of the host's `host` environment, then `set` (what the engine and the
 * launch set: these win), with every denied name dropped from both.
 */
export function runnerEnv(host: NodeJS.ProcessEnv, set: Readonly<Record<string, string>> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(host)) {
    if (value !== undefined && isAllowedHostVar(name)) env[name] = value;
  }
  for (const [name, value] of Object.entries(set)) {
    if (!isDeniedRunnerVar(name)) env[name] = value;
  }
  return env;
}
