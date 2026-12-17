import { watch } from 'node:fs';
import { opendir, lstat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { RepoEventBus } from './events';
import { runGit } from './git';

const ignoredFiles = new Set(['.git', 'node_modules', 'dist', '.next']);
type Kind = 'files' | 'git' | 'heads';
const ignored = (kind: Kind, name: string | null) => kind === 'files' && name !== null && ignoredFiles.has(name);
type OpenWatch = (dir: string, change: (event: string, name: string | null) => void) => { close(): void; on(event: 'error', listener: () => void): void };

/** Watch directories so atomic replacements of HEAD and index stay visible. Walk explicitly on
 * Linux and macOS to prune dependencies and object stores before allocating native handles. */
export class RepoWatcher {
  private readonly handles = new Map<string, ReturnType<OpenWatch>>();
  private readonly stop = new AbortController();
  private timer?: NodeJS.Timeout;
  private poll?: NodeJS.Timeout;
  private head = false;
  private replacements = 0;
  private path = '';

  constructor(private readonly bus: RepoEventBus, private readonly open: OpenWatch = (dir, change) => watch(dir, change)) {}

  async start(path: string): Promise<void> {
    this.path = path;
    await Promise.all([this.add(path, 'files'), this.metadata(path)]).catch(() => this.fallback());
  }

  private async metadata(path: string): Promise<void> {
    const dirs = await runGit(path, ['rev-parse', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir'], this.stop.signal);
    const [git, common] = dirs.trimEnd().split('\n');
    if (!git || !common) return this.fallback();
    await this.add(git, 'git');
    await this.add(join(common, 'refs', 'heads'), 'heads');
  }

  private async add(dir: string, kind: Kind): Promise<void> {
    if (this.stop.signal.aborted || this.poll || this.handles.has(dir)) return;
    if (this.handles.size >= 2048) return this.fallback();
    const handle = this.open(dir, (event, name) => this.changed(dir, kind, event, name));
    this.handles.set(dir, handle);
    handle.on('error', () => this.fallback());
    if (kind === 'git') return;
    for await (const entry of await opendir(dir)) {
      if (this.handles.get(dir) !== handle) break;
      if (entry.isDirectory() && !ignored(kind, entry.name)) await this.add(join(dir, entry.name), kind);
    }
  }

  private changed(dir: string, kind: Kind, event: string, name: string | null): void {
    if (this.stop.signal.aborted || ignored(kind, name)) return;
    if (kind === 'git' && name && !['HEAD', 'index', 'packed-refs'].includes(name)) return;
    this.head ||= kind !== 'files';
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.bus.emit({ type: this.head ? 'head.changed' : 'working_tree.dirty', path: this.path });
      this.head = false;
    }, 600);
    if (!name) return this.fallback();
    if (event !== 'rename' || kind === 'git') return;
    if (this.replacements >= 128) return this.fallback();
    this.replacements++;
    void this.replace(join(dir, name), kind).catch(() => this.fallback()).finally(() => this.replacements--);
  }

  private async replace(path: string, kind: Kind): Promise<void> {
    if (this.handles.has(path)) {
      for (const [dir, handle] of this.handles) {
        if (dir === path || dir.startsWith(path + sep)) {
          handle.close();
          this.handles.delete(dir);
        }
      }
    }
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (info?.isDirectory()) await this.add(path, kind);
  }

  /** Unsupported filesystem or watch quota exhausted. Keep one slow refresh per active target. */
  private fallback(): void {
    if (this.stop.signal.aborted || this.poll) return;
    this.release();
    this.poll = setInterval(() => this.bus.emit({ type: 'working_tree.dirty', path: this.path }), 5000);
    this.poll.unref();
  }

  private release(): void {
    for (const handle of this.handles.values()) handle.close();
    this.handles.clear();
  }

  close(): void {
    this.stop.abort();
    clearInterval(this.poll);
    clearTimeout(this.timer);
    this.release();
  }
}
