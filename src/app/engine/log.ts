import * as fs from 'node:fs';
import * as path from 'node:path';

/** The log is kept to 5 MB: past that it is moved to `relay.log.1` (one older log kept) and a new one begun. */
export const LOG_LIMIT = 5 * 1024 * 1024;
/** How often it is checked that the file written to is still the one at the path (it was not deleted or moved away). */
const CHECK_MS = 5000;

/**
 * The engine's log file. It is opened once and kept open, and its size is counted as lines are written: a line costs
 * one write, where looking the file up and opening it for every line cost three calls, hundreds of times a reply.
 */
export function logTo(file: string, limit = LOG_LIMIT, checkMs = CHECK_MS) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let fd: number | undefined;
  let size = 0;
  let checked = 0;
  const shut = () => {
    if (fd !== undefined) {
      const was = fd;
      fd = undefined;
      try {
        fs.closeSync(was);
      } catch {
        // (already closed)
      }
    }
  };
  const open = () => {
    fd = fs.openSync(file, 'a');
    size = fs.fstatSync(fd).size;
    checked = Date.now();
  };
  const write = (level: string) => (event: string, facts?: unknown) => {
    try {
      const now = Date.now();
      // (a log deleted or moved by hand is begun again, not written to where nobody can read it)
      if (fd !== undefined && now - checked >= checkMs) {
        checked = now;
        if (fs.statSync(file, { throwIfNoEntry: false })?.ino !== fs.fstatSync(fd).ino) {
          shut();
        }
      }
      if (fd === undefined) {
        open();
      }
      if (size > limit) {
        shut();
        fs.renameSync(file, `${file}.1`);
        open();
      }
      const line = `${new Date(now).toISOString()} ${level} ${event}${facts ? ' ' + JSON.stringify(facts) : ''}\n`;
      fs.writeSync(fd as number, line);
      size += Buffer.byteLength(line);
    } catch {
      // (a log that can't be written never stops the engine; the next line tries the file again)
      shut();
    }
  };
  return { info: write('info'), warn: write('warn'), close: shut };
}
