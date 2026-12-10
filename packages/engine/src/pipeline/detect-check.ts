// The check command a repository suggests, found read-only (nothing is run, written or saved) and offered as advice
// only while the owner decides. Precedence, first match wins: a package.json script -> Rust -> Go -> Python -> Makefile.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectPackageManager, readJson } from '../release/detect';

/** The package.json scripts that check a project, most thorough first. */
const NODE_SCRIPTS = ['check', 'ci', 'verify', 'test', 'typecheck', 'lint', 'build'] as const;
/** What `npm init` writes as the `test` script: it fails by design, so it is no check. */
const NPM_TEST_STUB = /no test specified/i;

const readText = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};

function nodeCheck(repoDir: string): string | undefined {
  const manifest = readJson(join(repoDir, 'package.json'));
  if (!manifest || typeof manifest !== 'object') return undefined;
  const record = manifest as Record<string, unknown>;
  const scripts = record['scripts'];
  if (!scripts || typeof scripts !== 'object') return undefined;
  const found = NODE_SCRIPTS.find((name) => {
    const body = (scripts as Record<string, unknown>)[name];
    return typeof body === 'string' && body.trim() !== '' && !NPM_TEST_STUB.test(body);
  });
  return found === undefined ? undefined : `${detectPackageManager(repoDir, record)} run ${found}`;
}

function pythonCheck(repoDir: string): string | undefined {
  const pyproject = readText(join(repoDir, 'pyproject.toml'));
  const configured = pyproject !== undefined || ['pytest.ini', 'tox.ini', 'setup.cfg'].some((file) => existsSync(join(repoDir, file)));
  if (!configured) return undefined;
  if (existsSync(join(repoDir, 'uv.lock'))) return 'uv run pytest';
  if (existsSync(join(repoDir, 'poetry.lock')) || /^\[tool\.poetry\]/m.test(pyproject ?? '')) return 'poetry run pytest';
  return 'pytest';
}

function makeCheck(repoDir: string): string | undefined {
  const makefile = readText(join(repoDir, 'Makefile'));
  const target = ['check', 'test'].find((name) => new RegExp(`^${name}\\s*:`, 'm').test(makefile ?? ''));
  return target === undefined ? undefined : `make ${target}`;
}

/** The command that checks the repository, or undefined when it shows none. */
export function detectCheckCommand(repoDir: string): string | undefined {
  return nodeCheck(repoDir)
    ?? (existsSync(join(repoDir, 'Cargo.toml')) ? 'cargo test' : undefined)
    ?? (existsSync(join(repoDir, 'go.mod')) ? 'go test ./...' : undefined)
    ?? pythonCheck(repoDir)
    ?? makeCheck(repoDir);
}
