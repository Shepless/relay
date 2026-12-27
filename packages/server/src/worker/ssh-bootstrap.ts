// Sets a Linux or macOS machine up as a worker over SSH, from this computer: the same installer and `relay worker` commands the
// owner would type there. The pairing code goes down the connection's standard input, never into a command line.
import { spawn } from 'node:child_process';

const INSTALLER = 'https://raw.githubusercontent.com/Shepless/relay/main/install.sh';
/** `user@host` or an alias. A leading `-` would be read by ssh as an option. */
const TARGET = /^(?!-)[A-Za-z0-9._-]+(@(?!-)[A-Za-z0-9._:-]+)?$/;
const ORIGIN = /^https?:\/\/[A-Za-z0-9.\-_[\]:]+$/;
/** Enough of a failed command's output to say why. */
const MAX_OUTPUT = 4000;
const ONLINE_ATTEMPTS = 30;
const ONLINE_EVERY_MS = 1000;
const MINUTE = 60_000;

export const SSH_STEPS = [
  'Connect over SSH',
  'Install the Relay worker',
  'Pair with this server',
  'Start the background service',
  'Wait for the worker to come online',
] as const;

interface SshResult {
  readonly code: number;
  /** The end of standard output and error together. */
  readonly output: string;
}

export interface SshOptions {
  readonly input?: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

/** Runs `ssh` with `args`; never through a local shell. */
export type RunSsh = (args: readonly string[], options: SshOptions) => Promise<SshResult>;

export const runSsh: RunSsh = (args, { input, timeoutMs, signal }) =>
  new Promise((done) => {
    const child = spawn('ssh', [...args], { stdio: ['pipe', 'pipe', 'pipe'], signal, timeout: timeoutMs, killSignal: 'SIGKILL' });
    let output = '';
    const keep = (chunk: Buffer): void => void (output = (output + chunk.toString('utf8')).slice(-MAX_OUTPUT));
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.stdin.on('error', () => undefined); // a command that ends early closes its end first
    child.stdin.end(input ?? '');
    child.once('error', (error: NodeJS.ErrnoException) => done({ code: 127, output: error.code === 'ENOENT' ? 'ssh is not installed on the Relay computer' : error.message }));
    child.once('close', (code) => done({ code: code ?? 124, output: output || (code === null ? 'It took too long' : '') }));
  });

/** The address the worker is given: an origin with nothing a shell would read into it, or null. */
export function workerOrigin(serverUrl: string): string | null {
  const origin = URL.canParse(serverUrl) ? new URL(serverUrl).origin : '';
  return ORIGIN.test(origin) ? origin : null;
}

export const isSshTarget = (host: string): boolean => host.length <= 255 && TARGET.test(host);

const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** `script` as the remote login shell will run it, with a POSIX `sh` whatever that shell is. */
const remote = (script: string): string =>
  `sh -lc ${quote(`set -e\nPATH="$HOME/.relay/node/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"\n[ "$(uname -s)" != Linux ] || export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"\n${script}`)}`;

/** A Mac's LaunchAgent can only load into a graphical login session, so that is checked before a pairing code is spent. */
const CHECK = `case "$(uname -s)" in Linux|Darwin) ;; *) echo "A Relay worker runs on Linux or macOS only" >&2; exit 1 ;; esac
if [ "$(uname -s)" = Darwin ] && ! launchctl print "gui/$(id -u)" >/dev/null 2>&1; then
  echo "No one is logged in to that Mac's desktop. Log in there as this SSH user (on screen or by Screen Sharing), then try again" >&2
  exit 1
fi`;
const RELAY = '"$HOME/.relay/bin/relay"';

/** The Node put on a Linux machine that has none new enough for Relay (`engines.node`), in the user's home so no sudo. */
const NODE_VERSION = 'v22.22.0';
const NODE_DIST = `https://nodejs.org/dist/${NODE_VERSION}`;

/** Unpacked beside its final place and moved in only once verified and seen to run, so a failure leaves nothing half-done. */
const ENSURE_NODE = `node_ok() {
  command -v node >/dev/null 2>&1 && node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=20)?0:1)'
}
if [ "$(uname -s)" = Linux ] && ! node_ok; then
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) echo "No Node.js download for $(uname -m). Install Node.js 22.20 or later on that machine, then try again" >&2; exit 1 ;;
  esac
  mkdir -p "$HOME/.relay"
  (
    staging=$(mktemp -d "$HOME/.relay/.node-XXXXXX")
    trap 'rm -rf "$staging"' EXIT
    name=node-${NODE_VERSION}-linux-$arch
    curl -fsSL ${NODE_DIST}/$name.tar.gz -o "$staging/$name.tar.gz"
    curl -fsSL ${NODE_DIST}/SHASUMS256.txt -o "$staging/SHASUMS256.txt"
    (cd "$staging" && grep " $name.tar.gz\\$" SHASUMS256.txt | sha256sum -c - >/dev/null) || { echo "The Node.js download did not match its SHA-256 checksum" >&2; exit 1; }
    tar -xzf "$staging/$name.tar.gz" -C "$staging"
    "$staging/$name/bin/node" -v >/dev/null || { echo "The downloaded Node.js does not run on that machine. Install Node.js 22.20 or later there, then try again" >&2; exit 1; }
    rm -rf "$HOME/.relay/node"
    mv "$staging/$name" "$HOME/.relay/node"
  )
  PATH="$HOME/.relay/node/bin:$PATH"
fi`;

/** Installs the server's own release when it is one, else the latest. */
const install = (version: string): string => `${ENSURE_NODE}
file=$(mktemp)
trap 'rm -f "$file"' EXIT
curl -fsSL ${INSTALLER} -o "$file"
${/^\d+\.\d+\.\d+$/.test(version) ? `RELAY_VERSION=${version} ` : ''}sh "$file" --no-service`;

/**
 * Without linger a Linux machine stops the service soon after this SSH session closes. It is switched on here when the user is
 * root or has password-less sudo; otherwise the setup fails with what to run.
 */
const START = `${RELAY} worker service install
if [ "$(uname -s)" = Linux ]; then
  user=$(id -un)
  lingers() { loginctl show-user "$user" -p Linger | grep -qx Linger=yes; }
  if ! lingers; then
    if [ "$(id -u)" = 0 ]; then loginctl enable-linger "$user" || true; else sudo -n loginctl enable-linger "$user" || true; fi
    lingers || {
      echo "The worker would stop when SSH disconnects. On that machine run: sudo loginctl enable-linger $user - then try again" >&2
      exit 1
    }
  fi
fi`;

export interface BootstrapOptions {
  readonly host: string;
  /** Checked with {@link workerOrigin}. */
  readonly origin: string;
  readonly version: string;
  /** A fresh single-use pairing code, and whether the worker it made has connected. */
  readonly pairing: () => { readonly code: string; readonly online: () => boolean };
  readonly run: RunSsh;
  readonly sleep: (ms: number) => Promise<void>;
  readonly signal: AbortSignal;
  /** Called as each step of {@link SSH_STEPS} starts. */
  readonly onStep: (index: number) => void;
}

/** Runs every step in order; throws with the machine's own words at the first that fails. */
export async function bootstrapOverSsh(options: BootstrapOptions): Promise<void> {
  const { host, origin, version, run, signal, onStep } = options;
  if (!isSshTarget(host)) throw new Error('Give the machine as user@host or an SSH alias');
  // no password prompts (nothing could answer them); a new host key is trusted once, a changed one still refused
  const flags = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new', '--', host];
  const step = async (index: number, script: string, timeoutMs: number, input?: string): Promise<void> => {
    onStep(index);
    const { code, output } = await run([...flags, remote(script)], { timeoutMs, signal, ...(input === undefined ? {} : { input }) });
    if (code !== 0) throw new Error(`${SSH_STEPS[index]} failed: ${output.trim().slice(-500) || `exit code ${code}`}`);
  };
  await step(0, CHECK, MINUTE);
  await step(1, install(version), 10 * MINUTE);
  // issued only now, so the install does not eat into the code's life
  const pairing = options.pairing();
  await step(2, `${RELAY} worker pair ${origin}`, 2 * MINUTE, `${pairing.code}\n`);
  await step(3, START, 2 * MINUTE);
  onStep(4);
  for (let attempt = 0; !pairing.online(); attempt += 1) {
    if (attempt >= ONLINE_ATTEMPTS || signal.aborted) throw new Error(`${SSH_STEPS[4]} failed: check that ${host} can reach ${origin}`);
    await options.sleep(ONLINE_EVERY_MS);
  }
}
