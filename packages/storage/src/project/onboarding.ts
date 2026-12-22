// The project's first-run state in `project_settings` (whether legacy `.relay/` files are read, and the onboarding card),
// and the one write of everything the add-project wizard reviewed. All through primary keys.
import type { LegacyRelayMode, ProjectCheck } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { writeProjectChecks } from './checks';

interface OnboardingState {
  /** What the owner chose for a legacy `.relay/` folder while adding the project; null when it had none. */
  readonly legacyChoice: 'modernize' | 'ignore' | 'keep' | null;
  readonly startOnboarding: boolean;
  readonly dismissedAt: number | null;
  readonly completedAt: number | null;
}

const NO_ONBOARDING: OnboardingState = { legacyChoice: null, startOnboarding: false, dismissedAt: null, completedAt: null };

const READ = 'SELECT legacy_relay_mode AS mode, onboarding_state_json AS state FROM project_settings WHERE id = 1';

export function readOnboarding(conn: Pick<SqlConnection, 'prepare'>): { readonly mode: LegacyRelayMode; readonly state: OnboardingState } {
  const row = conn.prepare(READ).get() as { mode: LegacyRelayMode; state: string | null };
  return { mode: row.mode, state: row.state === null ? NO_ONBOARDING : { ...NO_ONBOARDING, ...(JSON.parse(row.state) as Partial<OnboardingState>) } };
}

/** Whether Relay may read the repository's legacy `.relay/rules.md` and `.relay/release.json`. */
export const readsLegacyRelay = (conn: Pick<SqlConnection, 'prepare'>): boolean => readOnboarding(conn).mode === 'keep';

/** Inside the caller's transaction. */
export function writeOnboarding(conn: SqlConnection, change: { readonly mode?: LegacyRelayMode; readonly state?: OnboardingState }): void {
  conn.prepare('UPDATE project_settings SET legacy_relay_mode = coalesce(?, legacy_relay_mode), onboarding_state_json = coalesce(?, onboarding_state_json) WHERE id = 1')
    .run(change.mode ?? null, change.state === undefined ? null : JSON.stringify(change.state));
  conn.changed('project_settings', 1);
}

export interface ProjectSetup {
  readonly targetBranch?: string | undefined;
  readonly checks?: readonly ProjectCheck[] | undefined;
  /** Repository-relative files every slice worktree gets a copy of. */
  readonly copy: readonly string[];
  readonly houseRules?: string | undefined;
  readonly architectureEnabled: boolean;
  readonly legacyRelayMode: LegacyRelayMode;
  readonly onboarding: OnboardingState;
}

/** Writes a new project's reviewed setup in one transaction: all of it, or none. */
export function writeProjectSetup(conn: SqlConnection, setup: ProjectSetup, at: number): void {
  conn.transaction(() => {
    conn.prepare('UPDATE project_settings SET target_branch = ?, house_rules = ?, architecture_enabled = ? WHERE id = 1')
      .run(setup.targetBranch ?? null, setup.houseRules ?? null, setup.architectureEnabled ? 1 : 0);
    if (setup.checks !== undefined) writeProjectChecks(conn, setup.checks);
    if (setup.copy.length > 0) {
      conn.prepare('INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, ?)')
        .run('recipe:build', 'Build recipe', JSON.stringify({ copy: setup.copy }), at);
      conn.changed('standing_consents', 'recipe:build');
    }
    writeOnboarding(conn, { mode: setup.legacyRelayMode, state: setup.onboarding });
  });
}
