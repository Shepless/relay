/** One model an agent offers (a value of its `model` session option). */
export interface ModelOption {
  id: string;
  name: string;
  description?: string;
}

export interface CatalogEntry extends ModelOption {
  provider: string;
  family: string;
  version: string;
}

const PROVIDERS: Array<[RegExp, string]> = [
  [/claude|opus|sonnet|haiku|fable|anthropic/, 'Anthropic'],
  [/gemini|carbon|argon|hydrogen|flash|orchestrator|google/, 'Google'],
  [/gpt|openai|codex/, 'OpenAI'],
];
// Order matters: 'gemini-pro-orchestrator-argon' is an Orchestrator, not an Argon
const FAMILIES = ['fable', 'opus', 'sonnet', 'haiku', 'orchestrator', 'carbon', 'argon', 'hydrogen', 'flash', 'gpt-oss'];

function title(s: string): string {
  return s === 'gpt-oss' ? 'GPT-OSS' : s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Sort an agent's models into provider → model → version, from their ids and
 * names ("claude-opus-4-8" → Anthropic / Opus / 4.8, "gemini-3.8-flash" →
 * Google / Flash / 3.8, "opus" → Anthropic / Opus / Latest). Ids that match
 * nothing keep their name as the model, under "Other"; an agent's "default"
 * goes under the provider most of its models belong to.
 */
export function buildCatalog(options: ModelOption[]): CatalogEntry[] {
  const providerOf = (o: ModelOption) => {
    const s = `${o.id} ${o.name}`.toLowerCase();
    return PROVIDERS.find(([re]) => re.test(s))?.[1];
  };
  const counts = new Map<string, number>();
  for (const o of options) { const p = providerOf(o); if (p) { counts.set(p, (counts.get(p) ?? 0) + 1); } }
  const main = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'Other';

  const entries = options.map(o => {
    const id = o.id.toLowerCase();
    const family = FAMILIES.find(f => id.includes(f) || o.name.toLowerCase().includes(f));
    // Version: from the name ("Opus 5.5", even for the alias "opus"), else the id's first
    // number group that is not a date ("claude-opus-4-8" → 4.8); none → "Latest"
    const fromName = o.name.match(/\d+(?:\.\d+)*B?/i)?.[0];
    const fromId = (id.match(/\d+(?:[.-]\d+)*b?/g) ?? []).filter(n => !/^\d{8}$/.test(n))[0]?.replace(/-/g, '.');
    const version = (fromName ?? fromId)?.replace(/b$/, 'B') ?? 'Latest';
    return {
      ...o,
      provider: id === 'default' ? main : providerOf(o) ?? 'Other',
      family: family ? title(family) : (id === 'default' ? 'Default' : o.name),
      version,
    };
  });
  // Two entries with the same version in one family (aliases, variants) are told apart by name
  const key = (e: CatalogEntry) => `${e.provider}\n${e.family}\n${e.version}`;
  const seen = new Map<string, number>();
  entries.forEach(e => seen.set(key(e), (seen.get(key(e)) ?? 0) + 1));
  entries.filter(e => seen.get(key(e))! > 1).forEach(e => { e.version = e.name; });
  return entries;
}
