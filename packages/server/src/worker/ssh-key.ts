import { execFile } from 'node:child_process';
import * as files from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

type KeyFiles = Pick<typeof files, 'mkdir' | 'chmod' | 'lstat' | 'readFile'>;
interface KeyOptions {
  readonly home?: string;
  readonly fs?: KeyFiles;
  readonly run?: (args: readonly string[]) => Promise<string>;
}

const execute = promisify(execFile);
async function keygen(args: readonly string[]): Promise<string> {
  const result = execute('ssh-keygen', args, { timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 8192 });
  result.child.stdin?.end(); // Never confirm an overwrite, even if another setup won the race.
  return (await result).stdout;
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

function publicLine(text: string): string {
  const line = text.trim();
  if (!/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}(?: [^\r\n\0]*)?$/.test(line)) {
    throw new Error('Expected a single Ed25519 SSH public key');
  }
  return line;
}

async function readPublic(fs: KeyFiles, path: string): Promise<string | null> {
  try {
    const stat = await fs.lstat(path);
    if (!stat.isFile() || stat.size > 8192) throw new Error('Invalid SSH public key file');
    return publicLine(await fs.readFile(path, 'utf8'));
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function hasPrivateKey(fs: KeyFiles, path: string): Promise<boolean> {
  try {
    if (!(await fs.lstat(path)).isFile()) throw new Error('Invalid SSH private key file');
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

/** Read the default OpenSSH identity, deriving a missing public half without replacing a private key. */
export async function ensureRelaySshPublicKey({ home = homedir(), fs = files, run = keygen }: KeyOptions = {}): Promise<string | null> {
  const dir = join(home, '.ssh');
  const key = join(dir, 'id_ed25519');
  const pub = key + '.pub';
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Expected .ssh to be a directory');
  const existing = await readPublic(fs, pub);
  if (existing) return existing;

  const hasPrivate = await hasPrivateKey(fs, key);
  await fs.chmod(dir, 0o700);
  try {
    if (hasPrivate) return publicLine(await run(['-y', '-P', '', '-f', key]));
    await run(['-t', 'ed25519', '-N', '', '-f', key, '-C', 'relay-server']);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  const generated = await readPublic(fs, pub);
  if (!generated) throw new Error('ssh-keygen did not create a public key');
  return generated;
}
