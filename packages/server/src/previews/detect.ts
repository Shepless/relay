// The stack auto-detector: reads a checkout's manifests (package.json, Compose files, pyproject.toml, go.mod, ...) for
// what it runs, tags each find with a brand icon, and synthesizes the `PreviewConfig` that would run it. A pure,
// deterministic scan with no running processes; First-Run onboarding and Lead's `preview_read detect` share it.
import type { PreviewConfig, RpcOutput } from '@relay-v3/contract';
import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

type Detection = RpcOutput<'preview.detect'>;
type Item = Detection['items'][number];
type Icon = Item['stackIcon'];
type Role = Item['role'];

/** The most subdirectories scanned besides the root, and the largest manifest read: a scan costs the same however big the repo. */
const MAX_SUBDIRS = 24;
const MAX_MANIFEST_BYTES = 64 * 1024;
const SKIPPED = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'target', 'venv', '.venv']);
/** Folders whose children are workspace packages, and folders that are themselves one service. */
const CONTAINERS = new Set(['apps', 'packages', 'services']);
const SERVICE_DIRS = new Set(['web', 'api', 'frontend', 'backend', 'server', 'client']);
/** Dedicated preview files come first: they are written to be booted for a preview, so they win over the project's own Compose file. */
const PREVIEW_COMPOSE_FILES = ['compose.preview.yml', 'compose.preview.yaml', 'docker-compose.preview.yml', 'docker-compose.preview.yaml'];
const COMPOSE_FILES = [...PREVIEW_COMPOSE_FILES, 'compose.yml', 'compose.yaml', 'docker-compose.yml', 'docker-compose.yaml'];
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** The icons of what a visitor sees first: the entry of a suggested preview is the first of these. */
const FRONTENDS = new Set<Icon>(['nextjs', 'vite', 'astro', 'svelte', 'vue', 'angular', 'react', 'expo', 'flutter']);
/** The icons of stacks Relay's own Node container runs: any other web stack beside a Compose file is better booted by Compose. */
const NODE_RUNTIMES = new Set<Icon>(['nodejs', 'express', 'nextjs', 'react', 'vite', 'vue', 'svelte', 'astro', 'angular', 'typescript', 'bun', 'deno', 'graphql', 'tailwind', 'electron', 'expo', 'react-native']);
const SERVICES_MAX = 8;
const DETAIL_NAMES = 8;

/** One find before ids are made unique: where it came from and whether a browser or console preview can run it. */
interface Found {
  readonly manifest: string;
  readonly item: Omit<Item, 'id'>;
  readonly runnable: boolean;
  readonly compose?: { readonly file: string; readonly primary: string | null; /** Whether the file is a dedicated preview Compose file. */ readonly preview: boolean };
}
type Entry = Found & { readonly item: Item };

/** One scanned directory: its entries, and a bounded read of its manifests. */
interface Folder {
  readonly root: string;
  /** Relative to the checkout; empty for the root. */
  readonly rel: string;
  readonly files: ReadonlySet<string>;
  readonly dirs: ReadonlySet<string>;
  /** Whether a bun lockfile marks this package (or its workspace root) as run with bun. */
  readonly bun: boolean;
}

const join2 = (rel: string, name: string): string => (rel === '' ? name : `${rel}/${name}`);

async function openFolder(root: string, rel: string, bun = false): Promise<Folder | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(join(root, rel), { withFileTypes: true });
  } catch {
    return null; // a folder that vanished or cannot be read has nothing to detect
  }
  // a symlink is neither: the scan never follows one out of the checkout
  const named = (keep: (entry: Dirent) => boolean): Set<string> => new Set(entries.filter(keep).map((entry) => entry.name));
  const files = named((entry) => entry.isFile());
  return { root, rel, files, dirs: named((entry) => entry.isDirectory() && !SKIPPED.has(entry.name)), bun: bun || files.has('bun.lock') || files.has('bun.lockb') };
}

/** A manifest's text, or null when it is absent, not a plain file, unreadable or over the size bound. */
async function readText(folder: Folder, name: string): Promise<string | null> {
  if (!folder.files.has(name)) return null;
  const path = join(folder.root, folder.rel, name);
  try {
    const info = await lstat(path);
    return info.isFile() && info.size <= MAX_MANIFEST_BYTES ? await readFile(path, 'utf8') : null;
  } catch {
    return null;
  }
}

async function readJson(folder: Folder, name: string): Promise<Record<string, unknown> | null> {
  const text = await readText(folder, name);
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null; // a manifest that is not JSON says nothing about the stack
  }
}

/** The root, then the workspace folders: each service folder itself and each child of `apps`/`packages`/`services`, at most 24. */
async function workspaceFolders(root: Folder): Promise<Folder[]> {
  const rels: string[] = [];
  for (const name of [...root.dirs].sort()) {
    if (SERVICE_DIRS.has(name)) rels.push(name);
    else if (CONTAINERS.has(name)) {
      const container = await openFolder(root.root, name);
      rels.push(...[...(container?.dirs ?? [])].filter((child) => !child.startsWith('.')).sort().map((child) => `${name}/${child}`));
    }
  }
  const opened = await Promise.all(rels.slice(0, MAX_SUBDIRS).map((rel) => openFolder(root.root, rel, root.bun)));
  return [root, ...opened.filter((folder): folder is Folder => folder !== null)];
}

function found(folder: Folder, manifest: string, item: Omit<Item, 'id' | 'cwd'>, extra: Partial<Pick<Found, 'runnable' | 'compose'>> = {}): Found {
  return { manifest: join2(folder.rel, manifest), item: { ...item, cwd: folder.rel }, runnable: true, ...extra };
}

/** The checkout folder's own name, or `app` for the root. */
const folderName = (folder: Folder): string => folder.rel.split('/').pop() || 'app';

const has = (text: string, word: string): boolean => new RegExp(`(?<![\\w-])${word}(?![\\w-])`, 'i').test(text);

// ---- Node ------------------------------------------------------------------------------------------------------

/** A Node stack told by a dependency; the first rule whose dependency is present names the package. */
interface NodeRule {
  readonly icon: Icon;
  readonly framework: string;
  readonly deps: readonly string[];
  readonly role: Role;
  /** Arguments that make a dev server listen on `$PORT` where it does not read the variable itself. */
  readonly args?: string;
  /** Replaces the package's own script. */
  readonly command?: string;
  /** False for what runs on a device or in a desktop window, which no browser or console preview shows. */
  readonly shown?: boolean;
}
const BIND = '--port $PORT --host 127.0.0.1';
const NODE_RULES: readonly NodeRule[] = [
  { icon: 'expo', framework: 'Expo', deps: ['expo'], role: 'http_entry', command: 'npx expo start --web --port $PORT' },
  { icon: 'react-native', framework: 'React Native', deps: ['react-native'], role: 'process', shown: false },
  { icon: 'electron', framework: 'Electron', deps: ['electron'], role: 'process', shown: false },
  { icon: 'nextjs', framework: 'Next.js', deps: ['next'], role: 'http_entry' },
  { icon: 'astro', framework: 'Astro', deps: ['astro'], role: 'http_entry', args: BIND },
  { icon: 'svelte', framework: 'Svelte', deps: ['svelte', '@sveltejs/kit'], role: 'http_entry', args: BIND },
  { icon: 'vue', framework: 'Nuxt', deps: ['nuxt'], role: 'http_entry' },
  { icon: 'vue', framework: 'Vue', deps: ['vue'], role: 'http_entry', args: BIND },
  { icon: 'angular', framework: 'Angular', deps: ['@angular/core'], role: 'http_entry', args: BIND },
  { icon: 'vite', framework: 'Vite', deps: ['vite'], role: 'http_entry', args: BIND },
  { icon: 'react', framework: 'React', deps: ['react'], role: 'http_entry' },
  { icon: 'express', framework: 'Express', deps: ['express'], role: 'http_entry' },
  { icon: 'graphql', framework: 'GraphQL', deps: ['graphql-yoga', '@apollo/server', 'apollo-server'], role: 'http_entry' },
  { icon: 'tailwind', framework: 'Tailwind CSS', deps: ['tailwindcss'], role: 'process' },
  { icon: 'typescript', framework: 'TypeScript', deps: ['typescript'], role: 'process' },
];
/** Scripts named for development, then the ones that may serve either way. */
const DEV_SCRIPTS = ['dev', 'start:dev'] as const;
const SERVE_SCRIPTS = ['start', 'serve'] as const;
/** What a script that reloads on change runs. */
const HOT_RELOADS = /\b(vite(?!\s+(build|preview))|(next|astro|nuxt) dev|ng serve|tsx watch|nodemon|nest start\b[^&|;]*--watch|node\b[^&|;]*--watch|uvicorn\b[^&|;]*--reload|webpack(-dev-server| serve)|react-scripts start)(?![\w.-])/;
/** A script with a build step before what it serves. */
const BUILDS_FIRST = /\bbuild\b[^&;]*(&&|;)/;

/** The script to serve with: a development one, else one that hot reloads, else a plain one; building first, without hot reload after, only when nothing else serves. */
function serveScript(packageScripts: unknown): string | undefined {
  const scripts: Readonly<Record<string, unknown>> = Object.fromEntries(Object.entries(packageScripts ?? {}));
  const text = (name: string): string => String(scripts[name]);
  const hot = (name: string): boolean => name in scripts && HOT_RELOADS.test(text(name));
  const direct = (name: string): boolean => hot(name) || (name in scripts && !BUILDS_FIRST.test(text(name)));
  return DEV_SCRIPTS.find(direct)
    ?? ['watch', ...SERVE_SCRIPTS].find(hot)
    ?? SERVE_SCRIPTS.find(direct)
    ?? [...DEV_SCRIPTS, ...SERVE_SCRIPTS].find((name) => name in scripts);
}

const stringKeys = (value: unknown): string[] => (typeof value === 'object' && value !== null ? Object.keys(value) : []);

/** The command that runs package script `script`, with `args` passed through to it. */
function scriptCommand(bun: boolean, script: string, args: string | undefined): string {
  const run = `${bun ? 'bun' : 'npm'} run ${script}`;
  if (args === undefined) return run;
  return bun ? `${run} ${args}` : `${run} -- ${args}`;
}

/** The first path a package.json `bin` names, when it is a command-line tool. */
function binOf(bin: unknown): string | null {
  if (typeof bin === 'string') return bin;
  const [first] = typeof bin === 'object' && bin !== null ? Object.values(bin) : [];
  return typeof first === 'string' ? first : null;
}

const FALLBACKS = {
  bun: { icon: 'bun', framework: 'Bun', deps: [], role: 'process' },
  node: { icon: 'nodejs', framework: 'Node.js', deps: [], role: 'process' },
} as const satisfies Record<string, NodeRule>;

async function detectNode(folder: Folder): Promise<Found[]> {
  const pkg = await readJson(folder, 'package.json');
  if (pkg === null) return [];
  const deps = new Set([...stringKeys(pkg.dependencies), ...stringKeys(pkg.devDependencies)]);
  const scripts = new Set(stringKeys(pkg.scripts));
  const name = typeof pkg.name === 'string' && pkg.name !== '' ? pkg.name : folderName(folder);
  const rule: NodeRule = NODE_RULES.find((each) => each.deps.some((dep) => deps.has(dep))) ?? (folder.bun ? FALLBACKS.bun : FALLBACKS.node);
  const item = (command: string, role: Role, detail: string, icon: Icon = rule.icon, framework = rule.framework): Found[] =>
    [found(folder, 'package.json', { name, framework, stackIcon: icon, command, port: role === 'console' ? null : 'auto', role, detail }, { runnable: rule.shown !== false })];
  const script = serveScript(pkg.scripts);
  const bin = binOf(pkg.bin);
  const cli = (): Found[] => item(`${folder.bun ? 'bun' : 'node'} ${bin}`, 'console', 'bin in package.json', 'terminal', 'CLI');
  if (rule.command !== undefined) return item(rule.command, rule.role, 'Expo web preview on $PORT');
  // A package that ships a `bin` and names no HTTP framework is a command-line tool, even when it has a `start` script.
  if (bin !== null && rule.role !== 'http_entry') return cli();
  if (script !== undefined) return item(scriptCommand(folder.bun, script, rule.args), rule.role, `scripts.${script} in package.json`);
  if (scripts.has('worker')) return item(scriptCommand(folder.bun, 'worker', undefined), 'console', 'scripts.worker in package.json', 'terminal', 'Worker');
  return bin === null ? [] : cli();
}

async function detectDeno(folder: Folder): Promise<Found[]> {
  const name = ['deno.json', 'deno.jsonc'].find((each) => folder.files.has(each));
  const task = name === undefined ? undefined : /"(dev|start|serve)"\s*:/.exec((await readText(folder, name)) ?? '')?.[1];
  if (name === undefined || task === undefined) return [];
  return [found(folder, name, { name: folderName(folder), framework: 'Deno', stackIcon: 'deno', command: `deno task ${task}`, port: 'auto', role: 'process', detail: `tasks.${task} in ${name}` })];
}

// ---- Docker Compose -------------------------------------------------------------------------------------------

interface ComposeService { readonly name: string; image: string; ports: boolean }
const STORE_HINTS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'postgres', pattern: /postgres/i }, { label: 'redis', pattern: /redis/i }, { label: 'mongodb', pattern: /mongo/i },
];
const storeOf = (service: ComposeService): string | undefined => STORE_HINTS.find(({ pattern }) => pattern.test(service.name) || pattern.test(service.image))?.label;

/** A service's key line (`  web:`) starts a service; null for any other line at that indent. */
function serviceStart(line: string): ComposeService | null {
  const name = /^\s*["']?([\w.-]+)["']?:\s*$/.exec(line)?.[1];
  return name === undefined ? null : { name, image: '', ports: false };
}

/** What a line inside a service says of it: its image, and whether it publishes ports. */
function noteService(service: ComposeService, line: string): void {
  service.image = /^\s*image:\s*["']?([^\s"']+)/.exec(line)?.[1] ?? service.image;
  service.ports ||= /^\s*ports:/.test(line);
}

/** The top-level `services:` entries of a Compose file, line by line (no YAML dependency): each key at the block's first indent. */
function composeServices(text: string): ComposeService[] {
  const services: ComposeService[] = [];
  let inServices = false;
  let indent: number | null = null;
  let current: ComposeService | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '');
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const lead = line.length - line.trimStart().length;
    if (lead === 0) {
      inServices = /^services:\s*$/.test(line);
      indent = null;
      current = null;
    } else if (inServices) {
      indent ??= lead;
      if (lead !== indent) {
        if (current) noteService(current, line);
      } else {
        current = serviceStart(line);
        if (current) services.push(current);
      }
    }
  }
  return services;
}

async function detectCompose(folder: Folder): Promise<Found[]> {
  const file = COMPOSE_FILES.find((each) => folder.files.has(each));
  const services = file === undefined ? [] : composeServices((await readText(folder, file)) ?? '');
  if (file === undefined || services.length === 0) return [];
  const apps = services.filter((service) => storeOf(service) === undefined);
  const primary = (apps.find((service) => service.ports) ?? apps[0])?.name ?? null;
  const stores = [...new Set(services.flatMap((service) => storeOf(service) ?? []))];
  const names = services.slice(0, DETAIL_NAMES).map((service) => service.name).join(', ');
  const detail = `${services.length} service${services.length === 1 ? '' : 's'}: ${names}${stores.length > 0 ? ` · ${stores.join(', ')}` : ''}`;
  const path = join2(folder.rel, file);
  return [found(folder, file, { name: path, framework: 'Docker Compose', stackIcon: 'docker', command: `docker compose -f ${path} up`, port: null, role: 'compose', detail }, { compose: { file: path, primary, preview: PREVIEW_COMPOSE_FILES.includes(file) } })];
}

// ---- Other ecosystems -------------------------------------------------------------------------------------------

async function detectPython(folder: Folder): Promise<Found[]> {
  const manifests = ['pyproject.toml', 'requirements.txt'].filter((each) => folder.files.has(each));
  const text = (await Promise.all(manifests.map((each) => readText(folder, each)))).join('\n');
  const manifest = folder.files.has('manage.py') ? 'manage.py' : manifests[0];
  const entry = ['main.py', 'app.py'].find((each) => folder.files.has(each));
  const python = (framework: string, icon: Icon, command: string, role: Role): Found[] =>
    manifest === undefined ? [] : [found(folder, manifest, { name: folderName(folder), framework, stackIcon: icon, command, port: role === 'console' ? null : 'auto', role, detail: `${framework} in ${manifest}` })];
  if (folder.files.has('manage.py')) return python('Django', 'django', 'python manage.py runserver 127.0.0.1:$PORT', 'http_entry');
  if (has(text, 'fastapi')) {
    const module = !folder.files.has('main.py') && folder.dirs.has('app') ? 'app.main:app' : 'main:app';
    return python('FastAPI', 'fastapi', `python -m uvicorn ${module} --host 127.0.0.1 --port $PORT --reload`, 'http_entry');
  }
  if (has(text, 'flask')) return python('Flask', 'flask', 'python -m flask run --host 127.0.0.1 --port $PORT', 'http_entry');
  return entry === undefined ? [] : python('Python', 'python', `python ${entry}`, 'console');
}

const GO_SERVERS = /gin-gonic|labstack\/echo|gofiber|go-chi|gorilla\/mux/;
async function detectGo(folder: Folder): Promise<Found[]> {
  const text = await readText(folder, 'go.mod');
  if (text === null) return [];
  const cmd = folder.dirs.has('cmd') ? await openFolder(folder.root, join2(folder.rel, 'cmd')) : null;
  const first = [...(cmd?.dirs ?? [])].sort()[0];
  const target = folder.files.has('main.go') ? '.' : first === undefined ? null : `./cmd/${first}`;
  if (target === null) return [];
  const role: Role = GO_SERVERS.test(text) ? 'http_entry' : 'console';
  return [found(folder, 'go.mod', { name: folderName(folder), framework: 'Go', stackIcon: 'go', command: `go run ${target}`, port: role === 'console' ? null : 'auto', role, detail: `go.mod, main package at ${target}` })];
}

const RUST_SERVERS = /^\s*(axum|actix-web|rocket|warp|poem|tide)\s*=/m;
async function detectRust(folder: Folder): Promise<Found[]> {
  const text = await readText(folder, 'Cargo.toml');
  // a bare workspace manifest has no default binary to run
  if (text === null || !/^\[package\]/m.test(text)) return [];
  const role: Role = RUST_SERVERS.test(text) ? 'http_entry' : 'console';
  return [found(folder, 'Cargo.toml', { name: folderName(folder), framework: 'Rust', stackIcon: 'rust', command: 'cargo run', port: role === 'console' ? null : 'auto', role, detail: 'Cargo.toml package' })];
}

async function detectRuby(folder: Folder): Promise<Found[]> {
  const text = await readText(folder, 'Gemfile');
  if (text === null) return [];
  const item = (framework: string, icon: Icon, command: string): Found[] =>
    [found(folder, 'Gemfile', { name: folderName(folder), framework, stackIcon: icon, command, port: 'auto', role: 'http_entry', detail: `${framework} in Gemfile` })];
  if (has(text, 'rails')) return item('Rails', 'rails', 'bin/rails server -b 127.0.0.1 -p $PORT');
  return folder.files.has('config.ru') ? item('Ruby (Rack)', 'ruby', 'bundle exec rackup -o 127.0.0.1 -p $PORT') : [];
}

async function detectPhp(folder: Folder): Promise<Found[]> {
  const text = await readText(folder, 'composer.json');
  if (text === null) return [];
  const item = (framework: string, icon: Icon, command: string): Found[] =>
    [found(folder, 'composer.json', { name: folderName(folder), framework, stackIcon: icon, command, port: 'auto', role: 'http_entry', detail: `${framework} in composer.json` })];
  if (text.includes('laravel/framework')) return item('Laravel', 'laravel', 'php artisan serve --host=127.0.0.1 --port=$PORT');
  if (folder.dirs.has('public')) return item('PHP', 'php', 'php -S 127.0.0.1:$PORT -t public');
  return folder.files.has('index.php') ? item('PHP', 'php', 'php -S 127.0.0.1:$PORT') : [];
}

async function detectJava(folder: Folder): Promise<Found[]> {
  const gradle = ['build.gradle', 'build.gradle.kts'].find((each) => folder.files.has(each));
  const [manifest, command] = folder.files.has('pom.xml')
    ? ['pom.xml', 'mvn spring-boot:run -Dspring-boot.run.arguments="--server.port=$PORT"']
    : [gradle, './gradlew bootRun --args="--server.port=$PORT"'];
  if (manifest === undefined || command === undefined || !(await readText(folder, manifest))?.includes('spring-boot')) return [];
  return [found(folder, manifest, { name: folderName(folder), framework: 'Spring Boot', stackIcon: 'java', command, port: 'auto', role: 'http_entry', detail: `spring-boot in ${manifest}` })];
}

function detectDotnet(folder: Folder): Found[] {
  const project = [...folder.files].sort().find((each) => each.endsWith('.csproj'));
  return project === undefined ? [] : [found(folder, project, { name: project.slice(0, -'.csproj'.length), framework: '.NET', stackIcon: 'dotnet', command: 'dotnet run --urls http://127.0.0.1:$PORT', port: 'auto', role: 'process', detail: project })];
}

async function detectFlutter(folder: Folder): Promise<Found[]> {
  const text = await readText(folder, 'pubspec.yaml');
  if (text === null || !/^\s*sdk:\s*flutter\b|^flutter:/m.test(text)) return [];
  return [found(folder, 'pubspec.yaml', { name: folderName(folder), framework: 'Flutter', stackIcon: 'flutter', command: 'flutter run -d web-server --web-hostname 127.0.0.1 --web-port $PORT', port: 'auto', role: 'http_entry', detail: 'Flutter web on $PORT' })];
}

/** Desktop and device shells: found so the owner sees them, never suggested, as no browser or console preview shows them. */
function detectNative(folder: Folder): Found[] {
  const native = (manifest: string, framework: string, icon: Icon, command: string): Found =>
    found(folder, manifest, { name: folderName(folder), framework, stackIcon: icon, command, port: null, role: 'process', detail: `${framework} app — no browser preview` }, { runnable: false });
  const results: Found[] = [];
  if (folder.dirs.has('src-tauri')) results.push(native('src-tauri', 'Tauri', 'tauri', 'cargo tauri dev'));
  // a JS or Flutter project's android/ios folders belong to its own framework, found above
  const owned = folder.files.has('package.json') || folder.files.has('pubspec.yaml');
  if (!owned && folder.dirs.has('android')) results.push(native('android', 'Android', 'android', './gradlew installDebug'));
  if (!owned && (folder.dirs.has('ios') || [...folder.dirs].some((each) => each.endsWith('.xcodeproj')))) results.push(native('ios', 'iOS', 'ios', 'xcodebuild build'));
  return results;
}

const DETECTORS: readonly ((folder: Folder) => Found[] | Promise<Found[]>)[] = [
  detectNode, detectDeno, detectCompose, detectPython, detectGo, detectRust, detectRuby, detectPhp, detectJava, detectDotnet, detectFlutter, detectNative,
];

// ---- Suggestion -------------------------------------------------------------------------------------------------

/** A service name the preview config accepts, unique among `taken`. */
function uniqueId(base: string, icon: Icon, taken: Set<string>): string {
  const clean = base.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 48);
  const stem = SERVICE_NAME.test(clean) ? clean : 'app';
  let id = stem;
  for (let n = 2; taken.has(id); n++) id = `${stem}-${n === 2 ? icon : n}`.slice(0, 64);
  taken.add(id);
  return id;
}

function webProcess(web: readonly Entry[]): PreviewConfig {
  const entry = web.find((each) => each.item.role === 'http_entry' && FRONTENDS.has(each.item.stackIcon)) ?? web.find((each) => each.item.role === 'http_entry') ?? web[0] as Entry;
  const services = [entry, ...web.filter((each) => each !== entry)].slice(0, SERVICES_MAX).map((each) => ({
    name: each.item.id, command: each.item.command, port: 'auto' as const, ...(each.item.cwd === '' ? {} : { cwd: each.item.cwd }), ...(each === entry ? { entry: true } : {}),
  }));
  return { kind: 'web-process', services, devBridge: true };
}

function webCompose(compose: NonNullable<Found['compose']>): PreviewConfig {
  return { kind: 'web-compose', composeFile: compose.file, ...(compose.primary === null ? {} : { primaryService: compose.primary }), devBridge: true };
}

/**
 * What would run the finds: a dedicated preview Compose file, else web services (unless a Compose file sits beside only
 * non-Node stacks, whose runtimes the Node container lacks), else a Compose file, else the first command-line program.
 */
function suggest(entries: readonly Entry[]): PreviewConfig | null {
  const composes = entries.flatMap((each) => each.compose ?? []);
  const preview = composes.find((each) => each.preview);
  if (preview !== undefined) return webCompose(preview);
  const web = entries.filter((each) => each.runnable && (each.item.role === 'http_entry' || each.item.role === 'process'));
  const nodeFree = !web.some((each) => NODE_RUNTIMES.has(each.item.stackIcon));
  if (web.length > 0 && !(composes.length > 0 && nodeFree)) return webProcess(web);
  if (composes[0] !== undefined) return webCompose(composes[0]);
  const cli = entries.find((each) => each.runnable && each.item.role === 'console');
  return cli === undefined ? null : { kind: 'console', name: cli.item.id, command: cli.item.command, ...(cli.item.cwd === '' ? {} : { cwd: cli.item.cwd }) };
}

/**
 * What the checkout at `folder` runs: its root and up to 24 workspace folders (`apps/*`, `packages/*`, `services/*`
 * and `web`, `api`, `frontend`, `backend`, `server`, `client`) are read, each manifest at most 64 KB, never entering
 * `node_modules`, `.git` or a build output. Reads files only and runs nothing.
 */
export async function detectProjectStack(folder: string, now: () => number = Date.now): Promise<Detection> {
  const root = await openFolder(folder, '');
  const folders = root === null ? [] : await workspaceFolders(root);
  const finds = (await Promise.all(folders.map(async (each) => (await Promise.all(DETECTORS.map((detect) => detect(each)))).flat()))).flat();
  const taken = new Set<string>();
  const entries: Entry[] = finds.map((each) => ({ ...each, item: { ...each.item, id: uniqueId(each.item.cwd.split('/').pop() || 'app', each.item.stackIcon, taken) } }));
  return { source: entries[0]?.manifest ?? 'none', detectedAt: now(), items: entries.map((each) => each.item), suggested: suggest(entries) };
}
