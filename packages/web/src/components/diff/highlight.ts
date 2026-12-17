import type { ThemedToken } from 'shiki/core';
import type { DiffLineData } from './diff-state';

export type Syntax = ReadonlyMap<DiffLineData, ThemedToken[]>;

const loaders = {
  typescript: () => import('shiki/langs/typescript.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  shellscript: () => import('shiki/langs/shellscript.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  docker: () => import('shiki/langs/docker.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
};
type Language = keyof typeof loaders;
const aliases = new Map<string, Language>([
  ['ts', 'typescript'], ['mts', 'typescript'], ['cts', 'typescript'],
  ['js', 'javascript'], ['mjs', 'javascript'], ['cjs', 'javascript'],
  ['py', 'python'], ['rs', 'rust'], ['htm', 'html'], ['yml', 'yaml'],
  ['sh', 'shellscript'], ['bash', 'shellscript'], ['zsh', 'shellscript'],
  ['md', 'markdown'], ['dockerfile', 'docker'], ['h', 'c'], ['cc', 'cpp'],
  ['cxx', 'cpp'], ['hpp', 'cpp'], ['rb', 'ruby'], ['gql', 'graphql'], ['svg', 'xml'],
]);

export function languageFor(path: string) {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  if (/^dockerfile(?:\.|$)/.test(name)) return 'docker';
  const ext = name.slice(name.lastIndexOf('.') + 1);
  return aliases.get(ext) ?? (Object.hasOwn(loaders, ext) ? ext as Language : undefined);
}

async function createCore() {
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, theme] = await Promise.all([
    import('shiki/core'), import('shiki/engine/javascript'), import('shiki/themes/dark-plus.mjs'),
  ]);
  return createHighlighterCore({ engine: createJavaScriptRegexEngine(), themes: [theme.default], langs: [] });
}

let core: ReturnType<typeof createCore> | undefined;
const cache = new Map<string, Promise<ThemedToken[][]>>();

async function tokenize(lang: Language, lines: string[]) {
  core ??= createCore().catch(error => { core = undefined; throw error; });
  const [highlighter, grammar] = await Promise.all([core, loaders[lang]()]);
  if (!highlighter.getLoadedLanguages().includes(lang)) await highlighter.loadLanguage(grammar.default);
  const tokens: ThemedToken[][] = [];
  // Carry multiline strings and comments across batches while yielding to input.
  let state;
  for (let start = 0; start < lines.length; start += 80) {
    if (start) await new Promise(resolve => setTimeout(resolve, 0));
    const batch = highlighter.codeToTokens(lines.slice(start, start + 80).join('\n'), {
      lang, theme: 'dark-plus', tokenizeMaxLineLength: 10000, ...(state && { grammarState: state }),
    });
    state = batch.grammarState;
    tokens.push(...batch.tokens);
  }
  return tokens;
}

function boundedText(lines: string[]) {
  if (!lines.length || lines.length > 2500) return;
  const limit = 200 * 1024;
  if (lines.reduce((size, line) => size + line.length + 1, -1) > limit) return;
  const text = lines.join('\n');
  return new TextEncoder().encode(text).length <= limit ? text : undefined;
}

export function highlight(path: string, lines: string[]) {
  const lang = languageFor(path);
  if (!lang) return;
  const text = boundedText(lines);
  if (text === undefined) return;
  const key = lang + '\n' + text;
  const result = cache.get(key) ?? tokenize(lang, lines).catch(error => {
    if (cache.get(key) === result) cache.delete(key);
    throw error;
  });
  cache.delete(key);
  cache.set(key, result);
  if (cache.size > 8) cache.delete(cache.keys().next().value!);
  return result;
}

export async function highlightDiff(path: string, lines: DiffLineData[]): Promise<Syntax | undefined> {
  const hasDeletions = lines.some(line => line.kind === 'del');
  const textOf = (line: DiffLineData) => line.text;
  // The size budget covers the whole displayed diff, even when each side would fit separately.
  if (hasDeletions && boundedText(lines.map(textOf)) === undefined) return;
  const current = hasDeletions ? lines.filter(line => line.kind !== 'del') : lines;
  const previous = hasDeletions ? lines.filter(line => line.kind !== 'add') : [];
  const [after, before] = await Promise.all([
    highlight(path, current.map(textOf)),
    hasDeletions ? highlight(path, previous.map(textOf)) : undefined,
  ]);
  if (!after && !before) return;
  const syntax = new Map<DiffLineData, ThemedToken[]>();
  after?.forEach((tokens, i) => syntax.set(current[i]!, tokens));
  before?.forEach((tokens, i) => {
    const line = previous[i]!;
    if (line.kind === 'del') syntax.set(line, tokens);
  });
  return syntax;
}
