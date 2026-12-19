import { posix } from 'node:path';

function* instructions(text: string): Generator<string> {
  const lines = text.split(/\r?\n/).values();
  let pending = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.endsWith('\\')) {
      pending += line.slice(0, -1);
      continue;
    }
    const instruction = pending + line;
    pending = '';
    // Heredoc bodies (including RUN scripts) can themselves contain Dockerfile instructions.
    if (/^(COPY|ADD|RUN)\s/i.test(instruction)) {
      for (const marker of instruction.matchAll(/(?:^|\s)<<-?\s*['"]?([^\s'"]+)/g)) {
        for (const body of lines) {
          if (body.trim() === marker[1]) break;
        }
      }
    }
    yield instruction;
  }
}

function operands(args: string): string[] {
  if (!args.startsWith('[')) return args.split(/\s+/);
  try {
    const parsed: unknown = JSON.parse(args);
    return Array.isArray(parsed) && parsed.every((value: unknown) => typeof value === 'string') ? parsed : [];
  } catch {
    // An invalid JSON instruction gives no reliable evidence for a warning.
    return [];
  }
}

/** Literal local sources, rooted at the build context as Docker treats leading slashes and parent traversal. */
export function dockerfileSources(text: string): string[] {
  const sources = new Set<string>();
  for (const instruction of instructions(text)) {
    const match = /^(?:COPY|ADD)\s+((?:--\S+\s+)*)(.+)$/i.exec(instruction);
    if (!match || /--from=/i.test(match[1] ?? '')) continue;
    for (const source of operands(match[2] ?? '').slice(0, -1)) {
      if (!source || /^(?:<<|[a-z][\w+.-]*:\/\/|git@)/i.test(source)) continue;
      sources.add(posix.relative('/', posix.resolve('/', source)) || '.');
    }
  }
  return [...sources];
}
