// Reads what the registry says about the watched tag. Only `node:*` modules may be imported here.

export const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const TIMEOUT_MS = 5_000;
const VERSION_ENV = 'RELAY_VERSION=';

type Fetch = typeof fetch;

interface Manifest {
  readonly config?: { readonly digest?: unknown };
  readonly manifests?: readonly { readonly digest?: unknown; readonly platform?: { readonly architecture?: unknown } }[];
}

async function getJson(get: Fetch, url: string, accept: string): Promise<unknown> {
  const answer = await get(url, { headers: { accept }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!answer.ok) throw new Error(`registry answered ${answer.status}`);
  return answer.json();
}

/**
 * The `RELAY_VERSION` baked into the image behind `digest`, read from its config blob (a few KB), or null when the image
 * carries none or the registry cannot say. A multi-arch index is followed to its first real platform's manifest.
 */
export async function registryVersion(get: Fetch, registry: string, image: string, digest: string): Promise<string | null> {
  const base = `http://${registry}/v2/${image}`;
  try {
    let manifest = (await getJson(get, `${base}/manifests/${digest}`, MANIFEST_ACCEPT)) as Manifest;
    // attestation entries in an index have platform "unknown"; the first one with a real architecture is the image
    const entry = manifest.manifests?.find((m) => typeof m.digest === 'string' && m.platform?.architecture !== 'unknown');
    if (entry !== undefined) manifest = (await getJson(get, `${base}/manifests/${entry.digest as string}`, MANIFEST_ACCEPT)) as Manifest;
    const configDigest = manifest.config?.digest;
    if (typeof configDigest !== 'string') return null;
    const config = (await getJson(get, `${base}/blobs/${configDigest}`, 'application/json')) as { config?: { Env?: unknown } };
    const env = Array.isArray(config.config?.Env) ? (config.config.Env as unknown[]) : [];
    const line = env.find((value): value is string => typeof value === 'string' && value.startsWith(VERSION_ENV));
    return line?.slice(VERSION_ENV.length).trim() || null;
  } catch {
    return null;
  }
}
