export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB — safe under Cloudflare 100 MiB cap and 100 s timeout on slow uplinks
export const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_MAX_PROJECT_UPLOADS_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB
export const DEFAULT_MIN_FREE_DISK_BYTES = 1024 * 1024 * 1024; // 1 GiB headroom
export const MAX_CONCURRENT_STAGING = 64;
export const MAX_CONCURRENT_CHUNK_STREAMS = 12;
export const STAGING_TTL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_COMPLETED_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
export const UPLOAD_META_FILE = '.meta.json';

export interface StagedUploadMeta {
  uploadId: string;
  name: string;
  path: string;
  size: number;
  sha256: string;
  mimeType: string;
  createdAt: number;
}

export interface ActiveStaging {
  uploadId: string;
  projectId: string;
  projectHome: string;
  safeName: string;
  expectedSize: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  partPath: string;
  state: 'staging' | 'completing' | 'aborted';
  receivedChunks: Set<number>;
  activeChunks: Map<number, AbortController>;
  createdAt: number;
}

export interface UploadManagerOptions {
  resolveProjectHome(projectId: string): string | null;
  listProjectHomes(): string[];
  chunkSize?: number;
  maxUploadBytes?: number;
  maxProjectUploadsBytes?: number;
  minFreeDiskBytes?: number;
  completedTtlMs?: number;
  stagingTtlMs?: number;
  log?(level: 'info' | 'warn', message: string, facts?: Record<string, unknown>): void;
}

export type UploadOpResult<T> = { ok: true; status?: number; value: T } | { ok: false; status: number; error: string; retryAfter?: number };

/** The members of `UploadManager` that its moved sweep and write functions reach. */
export interface UploadManagerHost {
  readonly opts: UploadManagerOptions;
  readonly active: Map<string, ActiveStaging>;
  activeChunkStreams: number;
  readonly completedTtlMs: number;
  readonly stagingTtlMs: number;
}
