// Pure `major.minor.patch` version math shared by the engine (release versions) and the server (update gating).
export type Semver = readonly [number, number, number];

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** `v1.2.3` or `1.2.3` as its three numbers; anything else (a pre-release, a name, a digest) is not a version Relay counts. */
export function parseSemver(version: string): Semver | null {
  const match = SEMVER.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export const compareSemver = (a: Semver, b: Semver): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

export const formatSemver = ([major, minor, patch]: Semver): string => `v${major}.${minor}.${patch}`;

/**
 * Whether `latest` is a newer release than `running`. When either is missing or not semver there is nothing to
 * compare, so the caller's `digestDiffers` (the image digests differ) decides.
 */
export function isNewerVersion(latest: string | null | undefined, running: string | null | undefined, digestDiffers: boolean): boolean {
  const next = latest ? parseSemver(latest) : null;
  const current = running ? parseSemver(running) : null;
  return next && current ? compareSemver(next, current) > 0 : digestDiffers;
}
