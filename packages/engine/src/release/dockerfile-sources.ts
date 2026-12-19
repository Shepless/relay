import { posix } from 'node:path';

function* heredocDelimiters(instruction: string): Generator<string> {
  // Consume escapes and quoted arguments whole so only an unquoted << can start a body.
  const tokens = /\\.|'[^']*'|"(?:[^"\\]|\\.)*"|\s<<-?\s*(['"]?)([^\s'"]+)\1/g;
  for (const token of instruction.matchAll(tokens)) {
    if (token[2] !== undefined) yield token[2];
  }
}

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
      for (const delimiter of heredocDelimiters(instruction)) {
        for (const body of lines) {
          if (body.trim() === delimiter) break;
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
      // Normalize from a synthetic root while retaining explicit directory slashes.
      sources.add(posix.normalize('/' + source).slice(1) || '.');
    }
  }
  return [...sources];
}
