import type { ChangedFile } from './contracts/git';

/** Past this many lines a file's change is shown as its numbers only (a lock file, a generated file). */
export const BIG_FILE_LINES = 1500;

const unquote = (name: string) => (name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1).replace(/\\(["\\])/g, '$1').replace(/\\t/g, '\t').replace(/\\n/g, '\n') : name);
const strip = (name: string) => {
  const plain = unquote(name.trim());
  return plain === '/dev/null' ? null : plain.replace(/^[ab]\//, '');
};

/**
 * Reads git's own diff (`git diff --patch`) into files, each with its hunks and their lines numbered before and
 * after: nothing here decides what changed, git did. Who changed each file, and why, is filled in by the caller.
 */
export function parsePatch(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let file: ChangedFile | undefined;
  let hunk: ChangedFile['hunks'][number] | undefined;
  let oldAt = 0;
  let newAt = 0;
  let lines = 0;
  const done = () => {
    if (file && lines > BIG_FILE_LINES) {
      file.big = true;
      file.hunks = [];
    }
  };
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      done();
      // (the path from this line only when no ---/+++ or rename line says it better: a binary file, a mode change)
      const both = line.slice('diff --git '.length);
      const half = both.startsWith('"') ? both.slice(0, both.indexOf('"', 1) + 1) : both.slice(0, Math.floor(both.length / 2));
      const name = strip(half) ?? '';
      file = { path: name, from: null, status: 'changed', added: 0, removed: 0, binary: false, big: false, who: null, why: null, hunks: [] };
      files.push(file);
      hunk = undefined;
      lines = 0;
      continue;
    }
    if (!file) {
      continue;
    }
    if (!hunk) {
      if (line.startsWith('new file mode')) {
        file.status = 'added';
      } else if (line.startsWith('deleted file mode')) {
        file.status = 'removed';
      } else if (line.startsWith('rename from ')) {
        file.from = unquote(line.slice('rename from '.length));
        file.status = 'moved';
      } else if (line.startsWith('rename to ')) {
        file.path = unquote(line.slice('rename to '.length));
      } else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        file.binary = true;
      } else if (line.startsWith('--- ')) {
        const before = strip(line.slice(4));
        if (before === null) {
          file.status = 'added';
        }
      } else if (line.startsWith('+++ ')) {
        const after = strip(line.slice(4));
        if (after === null) {
          file.status = 'removed';
        } else {
          file.path = after;
        }
      }
    }
    const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (at) {
      oldAt = Number(at[1]);
      newAt = Number(at[2]);
      hunk = { header: (at[3] ?? '').trim(), lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      continue;
    }
    const kind = line[0];
    if (kind === '+') {
      file.added += 1;
      lines += 1;
      hunk.lines.push({ kind: '+', old: null, new: newAt++, text: line.slice(1) });
    } else if (kind === '-') {
      file.removed += 1;
      lines += 1;
      hunk.lines.push({ kind: '-', old: oldAt++, new: null, text: line.slice(1) });
    } else if (kind === ' ') {
      lines += 1;
      hunk.lines.push({ kind: ' ', old: oldAt++, new: newAt++, text: line.slice(1) });
    }
    // ("\ No newline at end of file", and the empty last line: not lines of the file)
  }
  done();
  return files;
}
