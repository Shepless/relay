// The one rule for a Docker registry address and an image repository path, shared by the engine (release targets) and the server (`RELAY_REGISTRY`).

/** A registry `host[:port]`: an optional `http(s)://` and trailing slashes are dropped, and the host is lower-cased (hostnames are case-insensitive, so `GHCR.io` is `ghcr.io`). */
const REGISTRY = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/;

/** The registry as `host[:port]`, or why it is not one. */
export function normalizeRegistry(raw: string): string {
  const registry = raw.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  if (!REGISTRY.test(registry)) throw new Error(`The registry must be a host[:port], like docker.io or ghcr.io, not ${JSON.stringify(raw)}`);
  return registry;
}

/** A Docker repository path (`team/app`), lower case, with no tag or digest. */
const IMAGE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/;

/** The image as a repository path, or why it is not one. */
export function normalizeImage(raw: string): string {
  const image = raw.trim().replace(/^\/+|\/+$/g, '');
  if (!IMAGE.test(image)) throw new Error(`The image must be a lower-case repository path with no :tag or @digest, like team/app, not ${JSON.stringify(raw)}`);
  return image;
}
