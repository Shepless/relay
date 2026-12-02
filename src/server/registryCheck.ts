/**
 * Lightweight Docker Registry HTTP API v2 client (zero npm dependencies).
 * Used by `relay-server` and reusable `app-updater` sidecars to check whether a newer
 * image digest or version tag has been published to the local bridge registry (`10.99.0.1:5000` / `127.0.0.1:5000`).
 */

export interface RegistryUpdateStatus {
  registry: string;
  image: string;
  runningDigest: string | null;
  latestDigest: string | null;
  latestTag: string | null;
  updateAvailable: boolean;
  checkedAt: number;
  error?: string;
}

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

function normalizeBaseUrl(registry: string): string {
  const trimmed = registry.trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

/** Picks the highest semver `vX.Y.Z` (or `X.Y.Z`) tag from a registry tags list, if any. */
export function pickLatestSemverTag(tags: readonly string[]): string | null {
  const parsed: { raw: string; nums: [number, number, number] }[] = [];
  for (const tag of tags) {
    const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
    if (m) {
      parsed.push({ raw: tag.trim(), nums: [Number(m[1]), Number(m[2]), Number(m[3])] });
    }
  }
  parsed.sort((a, b) => b.nums[0] - a.nums[0] || b.nums[1] - a.nums[1] || b.nums[2] - a.nums[2]);
  return parsed[0]?.raw ?? null;
}

/** Queries `<registry>/v2/<image>/manifests/latest` and `/tags/list` to detect whether an update is available. */
export async function checkRegistryUpdate(options: {
  registry: string;
  image: string;
  runningDigest?: string | null;
  tag?: string;
  fetchImpl?: typeof fetch;
}): Promise<RegistryUpdateStatus> {
  const checkedAt = Date.now();
  const base = normalizeBaseUrl(options.registry);
  const image = options.image.trim().replace(/^\/+|\/+$/g, '');
  const tag = options.tag ?? 'latest';
  const runningDigest = options.runningDigest?.trim() || null;
  const doFetch = options.fetchImpl ?? fetch;

  try {
    const manifestRes = await doFetch(`${base}/v2/${image}/manifests/${encodeURIComponent(tag)}`, {
      method: 'HEAD',
      headers: { Accept: MANIFEST_ACCEPT },
      signal: AbortSignal.timeout(5000),
    });
    if (!manifestRes.ok) {
      return {
        registry: options.registry,
        image,
        runningDigest,
        latestDigest: null,
        latestTag: null,
        updateAvailable: false,
        checkedAt,
        error: `Registry returned HTTP ${manifestRes.status}`,
      };
    }
    const latestDigest = manifestRes.headers.get('docker-content-digest')?.trim() || null;

    let latestTag: string | null = null;
    try {
      const tagsRes = await doFetch(`${base}/v2/${image}/tags/list`, { signal: AbortSignal.timeout(5000) });
      if (tagsRes.ok) {
        const body = (await tagsRes.json()) as { tags?: unknown };
        if (Array.isArray(body.tags)) {
          latestTag = pickLatestSemverTag(body.tags.filter((t): t is string => typeof t === 'string'));
        }
      }
    } catch {
      // (tags list is optional metadata)
    }

    const updateAvailable = Boolean(latestDigest && runningDigest && latestDigest !== runningDigest);
    return {
      registry: options.registry,
      image,
      runningDigest,
      latestDigest,
      latestTag,
      updateAvailable,
      checkedAt,
    };
  } catch (err) {
    return {
      registry: options.registry,
      image,
      runningDigest,
      latestDigest: null,
      latestTag: null,
      updateAvailable: false,
      checkedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
