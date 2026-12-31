// How a release is published through each integration that serves the `deployment` Area: one handler per integration key
// (`DEPLOYMENT_HANDLERS`), so a release never asks which integration is built in. `ProjectIntegrationsStore` keeps the
// project's binding in `project_integrations`, falling back to the `release_target` a v2 import or an older save left.
import { INTEGRATION_AREAS, integrationByKey, integrationsForArea, normalizeImage, companionImagesSchema, normalizeRegistry, validateCompanionImages, type CompanionImage, type DeploymentTarget, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { readsLegacyRelay, type SqlConnection } from '@relay-v3/storage';
import { detectReleaseRecipe, insideRepo, type Recipe } from '../release/detect';
import { commandPublisher, gitTagPublisher, registryPublisher, type PublishAdapter } from '../release/publish';
import { ReleaseStore } from '../release/store';
import { runCommand } from '../pipeline/run-command';
import type { Worktrees } from '../git/worktrees';
import { withCleanTree } from '../release/clean-tree';
import type { HostBridge } from '../tools/preview';

type DeploymentKey = DeploymentTarget['integrationKey'];
type Area = (typeof INTEGRATION_AREAS)[number];
type AreaBinding = RpcOutput<'integrations.bindings'>['events'];
/** An Area's binding as `integrations.bindings` saves it: the Area, its integration and (for a deployment) how it publishes. */
export type BindingSave = Extract<RpcInput<'integrations.bindings'>, { op: 'save' }>['binding'];

/** What a handler needs to publish: the repository, the hop to `relay-docker` and how often its jobs are polled. */
export interface DeploymentDeps {
  readonly worktrees: Pick<Worktrees, 'project' | 'mainHead' | 'createReplay' | 'remove'>;
  readonly bridge?: Pick<HostBridge, 'host'>;
  readonly releasePollMs?: number;
}

export interface DeploymentHandler<K extends DeploymentKey = DeploymentKey> {
  /** Whether a release through this target is cut from one pinned commit (so a resume publishes the same one). */
  readonly pinsCommit: (target: Extract<DeploymentTarget, { integrationKey: K }>) => boolean;
  readonly publisher: (deps: DeploymentDeps, target: Extract<DeploymentTarget, { integrationKey: K }>) => PublishAdapter;
}

/** Both registry integrations publish the same way, companion images included; only a stored connection's id differs, and it travels as an id alone. */
function ociPublisher({ worktrees, bridge, releasePollMs }: DeploymentDeps, target: Extract<DeploymentTarget, { registry: string }>): PublishAdapter {
  if (!bridge) return { publish: () => Promise.reject(new Error('A registry release is built by relay-docker, which this engine cannot reach')) };
  const { registry, image, dockerfile, context, companions, githubRelease } = target;
  const connectionId = target.integrationKey === 'docker-registry' ? target.connectionId : undefined;
  return registryPublisher((input) => bridge.host('host.release.job', input), { ...worktrees.project, worktrees },
    { registry, image, ...(dockerfile ? { dockerfile } : {}), ...(context ? { context } : {}), ...(connectionId ? { connectionId } : {}), ...(companions ? { companions } : {}), ...(githubRelease ? { githubRelease } : {}) }, releasePollMs);
}

export const DEPLOYMENT_HANDLERS: { readonly [K in DeploymentKey]: DeploymentHandler<K> } = {
  relay: {
    pinsCommit: (target) => target.mode !== 'none',
    publisher: ({ worktrees }, target) => {
      if (target.mode === 'none') return { publish: async ({ version, commitId }) => ({ version, commitId: commitId ?? await worktrees.mainHead() }) };
      if (target.mode === 'tag') return gitTagPublisher(worktrees.project, target.githubRelease);
      // The command runs in a clean checkout of the release's commit (with its dependencies installed), not the repository folder.
      return commandPublisher(async (command, env, signal, { commitId, runId }) =>
        withCleanTree(worktrees, runId ?? null, commitId ?? await worktrees.mainHead(), true, async (tree) => {
          const ran = await runCommand({ command, cwd: tree.path, env, signal });
          return { exitCode: ran.exitCode ?? 1, output: ran.outputTail };
        }), target.command);
    },
  },
  'local-docker': { pinsCommit: () => true, publisher: ociPublisher },
  'docker-registry': { pinsCommit: () => true, publisher: ociPublisher },
};

/** The handler for `target`'s integration: the one place the key-to-handler pairing, which the map's type already guarantees, is asserted. */
export const handlerFor = (target: DeploymentTarget): DeploymentHandler => DEPLOYMENT_HANDLERS[target.integrationKey] as DeploymentHandler;

const NONE: DeploymentTarget = { integrationKey: 'relay', mode: 'none' };

/** The target of a legacy recipe; a registry recipe is the local registry's, which is what it always published to. */
function deploymentFromRecipe(recipe: Recipe): DeploymentTarget {
  switch (recipe.kind) {
    case 'none': return NONE;
    case 'tag': return { integrationKey: 'relay', mode: 'tag' };
    case 'command': return { integrationKey: 'relay', mode: 'command', command: recipe.command };
    case 'registry': {
      const { registry, image, dockerfile, context } = recipe;
      return { integrationKey: 'local-docker', registry, image, ...(dockerfile ? { dockerfile } : {}), ...(context ? { context } : {}) };
    }
  }
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value : undefined);

type Fields = Readonly<Record<string, unknown>>;

function relayTarget(fields: Fields): DeploymentTarget | undefined {
  const { mode } = fields;
  if (mode === 'none') return { integrationKey: 'relay', mode };
  if (mode === 'tag') return { integrationKey: 'relay', mode, ...githubReleaseOf(fields) };
  const command = text(fields['command']);
  return mode === 'command' && command !== undefined ? { integrationKey: 'relay', mode, command } : undefined;
}

/** The GitHub Release flag as a target carries it: present only when it is on. */
const githubReleaseOf = (fields: Fields): { readonly githubRelease?: true } => (fields['githubRelease'] === true ? { githubRelease: true } : {});

/**
 * The companions a stored or pinned target carries, or none: a row an older build wrote has no `companions`, and one that
 * is not a whole valid list (a hand edit, a rule since tightened) must not stop the project's single image shipping.
 */
function companionsOf(raw: unknown): readonly CompanionImage[] {
  if (!Array.isArray(raw)) return [];
  const checked = companionImagesSchema.safeParse(raw);
  return checked.ok ? checked.value : [];
}

function registryTarget(key: 'local-docker' | 'docker-registry', fields: Fields): DeploymentTarget | undefined {
  const registry = text(fields['registry']);
  const image = text(fields['image']);
  if (registry === undefined || image === undefined) return undefined;
  const dockerfile = text(fields['dockerfile']);
  const context = text(fields['context']);
  const companions = companionsOf(fields['companions']);
  const build = { registry, image, ...(dockerfile ? { dockerfile } : {}), ...(context ? { context } : {}), ...(companions.length > 0 ? { companions } : {}), ...githubReleaseOf(fields) };
  if (key === 'local-docker') return { integrationKey: key, ...build };
  const connectionId = text(fields['connectionId']);
  return connectionId === undefined ? undefined : { integrationKey: key, connectionId, ...build };
}

/** A deployment target from its fields (`integrationKey` and the rest), or undefined when they are not a whole one. */
function targetFrom(key: unknown, fields: Fields): DeploymentTarget | undefined {
  if (key === 'relay') return relayTarget(fields);
  return key === 'local-docker' || key === 'docker-registry' ? registryTarget(key, fields) : undefined;
}

/** A deployment target from a binding the owner or Lead saves, or what it still needs. */
function targetOrThrow(key: string, fields: Fields): DeploymentTarget {
  const target = targetFrom(key, fields);
  if (target) return target;
  const needs = key === 'relay' ? 'a mode (and a command for "command")' : key === 'docker-registry' ? 'a connectionId, registry and image' : 'a registry and image';
  throw new Error(`A ${key} deployment needs ${needs}`);
}

/**
 * A publish target that was saved or pinned but is no longer a whole one. It is never read as "handled externally": a
 * release would be marked released with nothing published, so it fails and is held for the owner instead.
 */
export class UnreadableTargetError extends Error {
  constructor() {
    super('The saved publish settings cannot be read, so nothing was published. In Project settings → Pipeline → Builds & Releases, '
      + 'press "Reset to detected" or choose a publisher and save, then retry the release.');
    this.name = 'UnreadableTargetError';
  }
}

/** Fields as a JSON object, or none when `raw` is anything else. */
function fieldsFrom(raw: string): Fields | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Fields : undefined;
  } catch {
    return undefined;
  }
}

/** A stored JSON target: the current `{ integrationKey, ... }` form or a historical `{ kind, ... }` recipe. */
function storedTarget(raw: string): DeploymentTarget {
  const fields = fieldsFrom(raw);
  // A historical recipe's `kind` is Relay's own mode, or (`registry`) the local registry it always published to.
  const target = fields && ('integrationKey' in fields ? targetFrom(fields['integrationKey'], fields)
    : targetFrom(fields['kind'] === 'registry' ? 'local-docker' : 'relay', { ...fields, mode: fields['kind'] }));
  if (!target) throw new UnreadableTargetError();
  return target;
}

/**
 * The target a release pinned (a historical recipe reads too, so an in-flight release outlives the change). A release that
 * pinned nothing publishes nothing beyond its version; a JSON target that is not a whole one throws `UnreadableTargetError`.
 */
export function parsePinnedDeployment(raw: string | null): DeploymentTarget {
  return raw?.startsWith('{') ? storedTarget(raw) : NONE;
}

/** A `release_target` as a v2 import or an earlier setting kept it: a typed recipe, a bare kind, or a plain command. */
function parseLegacyTarget(stored: string): DeploymentTarget {
  if (stored === '' || stored === 'none') return NONE;
  if (stored === 'tag') return { integrationKey: 'relay', mode: 'tag' };
  return stored.startsWith('{') ? storedTarget(stored) : { integrationKey: 'relay', mode: 'command', command: stored };
}

function assertServes(area: Area, key: string): void {
  if (!integrationsForArea(area).some((integration) => integration.key === key)) throw new Error(`${key} does not serve ${area}`);
}

/** The target as it is saved: a registry normalized to `host[:port]`, an image to a repository path, and build paths kept inside the repository. */
function validDeployment(target: DeploymentTarget): DeploymentTarget {
  assertServes(DEPLOYMENT, target.integrationKey);
  if (!('registry' in target)) return target;
  for (const path of [target.dockerfile, target.context]) {
    if (path !== undefined && !insideRepo(path)) throw new Error(`${path} is not inside the repository`);
  }
  const image = normalizeImage(target.image);
  const { companions, ...single } = target;
  const checked = validateCompanionImages(companions ?? [], image);
  if (!checked.ok) throw new Error(checked.reason);
  return { ...single, registry: normalizeRegistry(target.registry), image, ...(checked.companions.length > 0 ? { companions: checked.companions } : {}) };
}

const DEPLOYMENT = 'deployment' satisfies Area;
const BOUND = 'SELECT integration_key AS key, connection_id AS connectionId, config_json AS config FROM project_integrations WHERE area = ?';
const SAVE = `INSERT INTO project_integrations (area, integration_key, connection_id, config_json, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
  ON CONFLICT (area) DO UPDATE SET integration_key = ?2, connection_id = ?3, config_json = ?4, updated_at = ?5`;
// Saving an Area's own integration again keeps the settings stored beside it; only a different integration starts clean.
const SAVE_AREA = `INSERT INTO project_integrations (area, integration_key, connection_id, config_json, updated_at) VALUES (?1, ?2, NULL, '{}', ?3)
  ON CONFLICT (area) DO UPDATE SET
    config_json = CASE WHEN integration_key = ?2 THEN config_json ELSE '{}' END,
    connection_id = CASE WHEN integration_key = ?2 THEN connection_id END,
    integration_key = ?2, updated_at = ?3`;
/** What serves each Area other than deployment while the owner has saved nothing: stated, never inferred from catalog order. */
const AREA_DEFAULTS = { preview: 'local-docker', events: 'relay', work: 'relay-local' } as const;
const UNBIND = 'DELETE FROM project_integrations WHERE area = ?';
const LEGACY = 'SELECT release_target AS value FROM project_settings WHERE id = 1';
const CLEAR_LEGACY = 'UPDATE project_settings SET release_target = NULL WHERE id = 1';

/** Where a deployment target came from: the owner's binding, or what the repository suggests while none is saved. */
interface DeploymentFound {
  readonly target: DeploymentTarget;
  readonly source: 'saved' | 'detected';
}

export class ProjectIntegrationsStore {
  constructor(private readonly conn: SqlConnection) {}

  /**
   * The saved deployment: the `project_integrations` binding, else the legacy `release_target`; null when neither is saved.
   * Throws `UnreadableTargetError` when what is saved is not a whole target.
   */
  saved(): DeploymentTarget | null {
    const row = this.conn.prepare(BOUND).get(DEPLOYMENT) as { key: string; connectionId: string | null; config: string } | undefined;
    if (row) {
      const config = fieldsFrom(row.config);
      const target = config && targetFrom(row.key, { ...config, ...(row.connectionId === null ? {} : { connectionId: row.connectionId }) });
      if (!target) throw new UnreadableTargetError();
      return target;
    }
    const legacy = (this.conn.prepare(LEGACY).get() as { value: string | null }).value;
    return legacy === null ? null : parseLegacyTarget(legacy);
  }

  /** The saved deployment, else the one the repository suggests (read-only, nothing is written). */
  async getDeployment(repoDir: string | undefined, env: Readonly<Record<string, string | undefined>>): Promise<DeploymentFound> {
    const saved = this.saved();
    if (saved) return { target: saved, source: 'saved' };
    return { target: repoDir === undefined ? NONE : deploymentFromRecipe(await detectReleaseRecipe(repoDir, env, readsLegacyRelay(this.conn))), source: 'detected' };
  }

  /**
   * Binds the deployment Area to `target` and hands it to every open release not yet publishing. Inside a transaction,
   * so the binding and the releases change together. Answers the target as saved.
   */
  saveDeployment(target: DeploymentTarget, at: number): DeploymentTarget {
    const valid = validDeployment(target);
    // The row names the integration and connection; `config_json` holds the rest.
    const config = Object.fromEntries(Object.entries(valid).filter(([field]) => field !== 'integrationKey' && field !== 'connectionId'));
    this.conn.prepare(SAVE).run(DEPLOYMENT, valid.integrationKey, 'connectionId' in valid ? valid.connectionId : null, JSON.stringify(config), at);
    new ReleaseStore(this.conn).refreshOpenTargets(JSON.stringify(valid), at);
    return valid;
  }

  /**
   * The integration serving `area`: the saved binding, else the Area's default. A saved choice Relay no longer offers is
   * answered as stored with a `problem`, never swapped for the default, and without failing the other Areas' read.
   */
  areaBinding(area: Exclude<Area, 'deployment'>): AreaBinding {
    const row = this.conn.prepare(BOUND).get(area) as { key: string; connectionId: string | null } | undefined;
    if (!row) return { integrationKey: AREA_DEFAULTS[area], connectionId: null, source: 'default' };
    const saved = integrationByKey(row.key);
    const binding = { integrationKey: row.key, connectionId: row.connectionId, source: 'saved' } as const;
    if (saved && integrationsForArea(area).includes(saved)) return binding;
    return { ...binding, problem: `The saved ${area} choice "${row.key}" is not available. Choose another or reset it to use ${AREA_DEFAULTS[area]}.` };
  }

  /** Binds an Area to `binding`'s integration (a deployment to its whole target); throws when the integration does not serve it. Inside a transaction. */
  saveBinding(binding: BindingSave, at: number): void {
    const { area, ...fields } = binding;
    assertServes(area, fields.integrationKey);
    if (area === DEPLOYMENT) {
      this.saveDeployment(targetOrThrow(fields.integrationKey, fields), at);
      return;
    }
    this.conn.prepare(SAVE_AREA).run(area, fields.integrationKey, at);
  }

  /**
   * Drops the Area's saved binding, so it is served by its default again (a deployment by what the repository
   * suggests: the legacy `release_target` is cleared too, else `saved()` would fall back to it). Every open release not yet
   * publishing lets go of the recipe it pinned, as `saveDeployment` hands it a new one. Inside a transaction.
   */
  reset(area: Area, at: number): void {
    this.conn.prepare(UNBIND).run(area);
    if (area !== DEPLOYMENT) return;
    this.conn.prepare(CLEAR_LEGACY).run();
    new ReleaseStore(this.conn).unpinOpenTargets(at);
  }
}
