import { object, oneOf, optional, string, type Infer } from './schema';

/** Two honest states: the box is enforced here, or it is not (with the reason in plain words). */
export const SANDBOX_LEVELS = ['available', 'unavailable'] as const;
export const SANDBOX_MECHANISMS = ['landlock', 'seatbelt'] as const;

export const sandboxCapability = object({
  level: oneOf(SANDBOX_LEVELS),
  mechanism: optional(oneOf(SANDBOX_MECHANISMS)),
  note: optional(string()),
  problem: optional(string()),
});
export type SandboxCapability = Infer<typeof sandboxCapability>;

export interface SandboxPolicy {
  /** Hidden subtrees. */
  readonly protect: readonly string[];
  /** Readable (not writable) even inside a protected subtree. */
  readonly read: readonly string[];
  /** Fully usable, even inside a protected subtree. */
  readonly write: readonly string[];
}
export type SandboxAccess = 'none' | 'read' | 'write';

function within(root: string, path: string): boolean {
  const base = root.length > 1 && root.endsWith('/') ? root.slice(0, -1) : root;
  return base === '/' || path === base || path.startsWith(`${base}/`);
}

/** What the box lets a job do at an absolute POSIX `path`; roots match whole path segments only. */
export function accessOf(policy: SandboxPolicy, path: string): SandboxAccess {
  if (policy.write.some((root) => within(root, path))) return 'write';
  if (policy.read.some((root) => within(root, path))) return 'read';
  return policy.protect.some((root) => within(root, path)) ? 'none' : 'read';
}

/** Where each AI tool keeps its sign-in under Home (live-verified), and the variable that moves it. */
export const PROVIDER_HOME_ENTRIES: Readonly<Record<'claude' | 'codex' | 'agy', { readonly entries: readonly string[]; readonly darwinEntries?: readonly string[]; readonly envVar?: string }>> = {
  claude: { entries: ['.claude', '.claude.json'], envVar: 'CLAUDE_CONFIG_DIR' },
  codex: { entries: ['.codex'], envVar: 'CODEX_HOME' },
  agy: { entries: ['.gemini', '.config/antigravity'], darwinEntries: ['.gemini', 'Library/Application Support/Antigravity'] },
};
