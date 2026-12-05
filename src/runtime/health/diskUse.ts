import * as fs from 'node:fs';
import * as path from 'node:path';

/** Sizes are read at most this often. */
export const DISK_READ_EVERY = 30 * 60_000;

export interface DiskReading {
  /** Bytes free and in all on the disk Relay's home is on. */
  free: number;
  total: number;
  /** Relay-owned places and their sizes in bytes, largest first. */
  places: { name: string; bytes: number }[];
}

/** What is read of the file system: replaced by a fake in tests. */
export interface DiskFs {
  statfs(target: string): Promise<{ bsize: number; blocks: number; bavail: number }>;
  readdir(target: string): Promise<{ name: string; isDirectory: boolean; isFile: boolean }[]>;
  size(target: string): Promise<number>;
}

export const realDiskFs: DiskFs = {
  statfs: (target) => fs.promises.statfs(target),
  readdir: async (target) => (await fs.promises.readdir(target, { withFileTypes: true })).map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory(), isFile: entry.isFile() })),
  size: async (target) => (await fs.promises.lstat(target)).size,
};

/** Bytes under a path (a file, or everything below a folder); what cannot be read counts as nothing. */
export async function sizeOf(io: DiskFs, target: string): Promise<number> {
  try {
    const entries = await io.readdir(target);
    const sizes = await Promise.all(entries.map((entry) => (entry.isDirectory ? sizeOf(io, path.join(target, entry.name)) : entry.isFile ? io.size(path.join(target, entry.name)).catch(() => 0) : 0)));
    return sizes.reduce((sum, bytes) => sum + bytes, 0);
  } catch {
    return io.size(target).catch(() => 0);
  }
}

/**
 * The disk Relay lives on and the Relay-owned places on it. A look is started in the background (never
 * waited for by the caller); the last one finished is what `last()` returns. Nothing is read more than
 * once in 30 minutes, and a read that fails is ignored.
 */
export class DiskUse {
  private reading: DiskReading | undefined;
  private startedAt: number | undefined;

  constructor(
    /** Relay's home (for free space) and the named places to size. */
    private readonly paths: { home: string; places: Record<string, string> },
    private readonly io: DiskFs = realDiskFs,
  ) {}

  /** The last reading finished; starts a new read in the background when the last was 30 minutes ago or more. */
  last(now: number): DiskReading | undefined {
    if (this.startedAt === undefined || now - this.startedAt >= DISK_READ_EVERY) {
      this.startedAt = now;
      void this.read().then(
        (reading) => {
          this.reading = reading;
        },
        () => undefined,
      );
    }
    return this.reading;
  }

  /** A look now, waited for. */
  async read(): Promise<DiskReading> {
    const stat = await this.io.statfs(this.paths.home);
    const places = await Promise.all(Object.entries(this.paths.places).map(async ([name, target]) => ({ name, bytes: await sizeOf(this.io, target) })));
    return { free: stat.bavail * stat.bsize, total: stat.blocks * stat.bsize, places: places.sort((a, b) => b.bytes - a.bytes) };
  }
}

const GB = 1024 ** 3;
const gb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;

/** The warning for a reading at 80% used or more (none below), and how bad it is. */
export function diskFinding(reading: DiskReading | undefined): { severity: 'warning' | 'problem'; what: string } | undefined {
  if (!reading || reading.total <= 0) {
    return undefined;
  }
  const used = (reading.total - reading.free) / reading.total;
  if (used < 0.8) {
    return undefined;
  }
  const top = reading.places.filter((place) => place.bytes > 0).slice(0, 3).map((place) => `${place.name} ${gb(place.bytes)}`);
  const largest = top.length ? ` Largest of Relay's own: ${top.join(', ')}.` : '';
  return { severity: used >= 0.9 ? 'problem' : 'warning', what: `Relay's disk is ${Math.round(used * 100)}% full (${gb(reading.free)} free).${largest}` };
}

/**
 * The places of this Relay to size, and the cached reading of them for `Health`. None for a store in
 * memory. Build copies are the shared copies folder (every project's: a job's copy is named by its
 * project, not by the store). Look copies and scratch folders have no single folder to point at, so
 * they are not sized.
 */
export function diskReader(home: string, storePath: string, worktreesHome: string | undefined): (now: number) => DiskReading | undefined {
  const dir = path.dirname(storePath);
  const places: Record<string, string> = storePath === ':memory:' ? {} : { store: storePath, backups: path.join(dir, 'backups'), uploads: path.join(dir, 'uploads'), ...(worktreesHome ? { 'build copies': worktreesHome } : {}) };
  const use = new DiskUse({ home, places });
  return (now) => use.last(now);
}
