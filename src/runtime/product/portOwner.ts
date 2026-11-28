import { execFile } from 'node:child_process';

/**
 * What program listens on a TCP port of this computer, read with lsof (macOS and Linux). Undefined when nothing does,
 * or when it cannot be told (no lsof): a product is then started as before.
 */
export function portOwner(port: number): Promise<{ pid: string; command: string } | undefined> {
  return new Promise((resolve) => {
    execFile('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { timeout: 10_000 }, (_error, stdout) => {
      const pid = /^p(\d+)$/m.exec(String(stdout ?? ''))?.[1];
      resolve(pid ? { pid, command: /^c(.+)$/m.exec(String(stdout))?.[1] ?? 'unknown' } : undefined);
    });
  });
}
