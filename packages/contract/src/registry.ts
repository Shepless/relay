// The one rule for a Docker registry address, shared by the engine (release targets) and the server (`RELAY_REGISTRY`).

/** A registry `host[:port]`: an optional `http(s)://` and trailing slashes are dropped. */
const REGISTRY = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/;

/** The registry as `host[:port]`, or why it is not one. */
export function normalizeRegistry(raw: string): string {
  const registry = raw.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!REGISTRY.test(registry)) throw new Error(`The registry must be a host[:port], like docker.io or ghcr.io, not ${JSON.stringify(raw)}`);
  return registry;
}
