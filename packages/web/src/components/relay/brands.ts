// Third-party brand marks, by id: the data the pure functions need. The official artwork is drawn by BrandIcon.tsx.
// Each mark stays its owner's trademark: do not recolour or redraw it. Relay has a fixed handful (no icon-pack dependency).

/** Each brand and what assistive tech calls it. */
export const BRANDS = {
  claude: 'Claude',
  agy: 'Antigravity',
  codex: 'OpenAI',
  acp: 'ACP',
  docker: 'Docker',
  relay: 'Relay',
  github: 'GitHub',
} as const;

export type BrandName = keyof typeof BRANDS;

/** The brands a model subscription (a provider key or a runner id) can wear. */
type ProviderBrand = 'claude' | 'agy' | 'codex' | 'acp';

/** Which brand a provider key or runner id draws: a built-in runner by its id or an id it prefixes (`claude-work`), else the generic ACP glyph. */
export function brandOfProvider(provider: string): ProviderBrand {
  const key = provider.toLowerCase();
  if (key.startsWith('claude')) return 'claude';
  if (key.startsWith('agy') || key.startsWith('antigravity')) return 'agy';
  if (key.startsWith('codex') || key.startsWith('openai')) return 'codex';
  return 'acp';
}

/** The model families a model's name or id gives away, each with the brand whose mark it wears. */
const MODEL_FAMILIES: readonly (readonly [RegExp, ProviderBrand])[] = [
  [/claude/, 'claude'],
  [/\b(gpt|codex|o[13]\b)/, 'codex'],
  [/gemini|\bagy\b|antigravity/, 'agy'],
];

/**
 * The mark a model row wears: its own family's, read from its name or id (`Claude Opus 5.5` hosted by Antigravity still
 * wears Claude's), else its subscription's `fallbackProviderKey`.
 */
export function modelBrandOf(modelLabelOrId: string, fallbackProviderKey: string): ProviderBrand {
  const name = modelLabelOrId.toLowerCase();
  return MODEL_FAMILIES.find(([pattern]) => pattern.test(name))?.[1] ?? brandOfProvider(fallbackProviderKey);
}

/** Antigravity's curved-A swoosh on a 24-unit grid. */
export const AGY_PATH = 'M19.94 20.59c1.09.82 2.73.27 1.23-1.23C16.67 15 17.62 3 12.03 3S7.39 15 2.89 19.36c-1.64 1.64.14 2.05 1.23 1.23c4.23-2.86 3.95-7.91 7.91-7.91s3.68 5.05 7.91 7.91';

/** The colour glows laid over Antigravity's blue swoosh: green on the left shoulder, yellow on the crest, coral red on the right. */
export const AGY_GLOWS = [
  { colour: '#34A853', cx: 6.5, cy: 12, r: 6.5 },
  { colour: '#FBBC04', cx: 12, cy: 3.5, r: 5.5 },
  { colour: '#EA4335', cx: 17.5, cy: 12, r: 6.5 },
] as const;

/** The Docker whale's container blocks, as [x, y] on a 24-unit grid: four on the deck, three above, one on top. */
export const DOCKER_BLOCKS = [[3.6, 8.2], [6.6, 8.2], [9.6, 8.2], [12.6, 8.2], [6.6, 5.5], [9.6, 5.5], [12.6, 5.5], [12.6, 2.8]] as const;

export const DOCKER_WHALE = 'M1.6 11.1h16.6c.5-1.5 1.7-2.3 2.6-2.4.5.4.9 1.1.8 1.9.8-.1 1.6.2 2 .6-.5 1-1.6 1.5-3 1.4-1.4 4.4-5.2 7.7-11 7.7-4.3 0-7.2-2.6-8-6.4-.1-.9-.1-1.9 0-2.8z';

/** GitHub's Invertocat mark, one path on a 24-unit grid (the simple-icons CC0 drawing). */
export const GITHUB_PATH = 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12';
