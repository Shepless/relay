import type { CompanionImage, DeploymentTarget } from '@relay-v3/contract';
import { computePublishPlan, type PublishPlan } from '../../src/release/publish-plan';
import type { RegistryTarget } from '../../src/release/publish';

/** A release-tagged companion with a verify command, a companion pinned to a fixed tag, and one the owner publishes by hand. */
const COMPANIONS: readonly CompanionImage[] = [
  { id: 'updater', label: 'Updater', image: 'acme/updater', tagMode: 'release', publishPolicy: 'always', verifyCommand: 'docker run --rm {{image}} --selftest' },
  { id: 'signer', label: 'Signer', image: 'acme/signer', tagMode: 'fixed', fixedTag: '46.2.3', publishPolicy: 'always' },
  { id: 'docs', label: 'Docs', image: 'acme/docs', tagMode: 'release', publishPolicy: 'manual' },
];

const BUILD = { registry: 'ghcr.io', image: 'acme/app', connectionId: 'conn-1', companions: COMPANIONS };
export const COMPANION_TARGET: RegistryTarget = BUILD;
export const COMPANION_DEPLOYMENT: DeploymentTarget = { integrationKey: 'docker-registry', ...BUILD };

/** The plan the gate makes for `COMPANION_TARGET`: the primary, `updater` and `signer` pushed, `docs` left out. */
export async function companionPlan(): Promise<PublishPlan> {
  const plan = await computePublishPlan({
    target: COMPANION_DEPLOYMENT, version: 'v1.0.0', headCommitId: 'head', baseCommitId: null,
    changedFiles: () => Promise.resolve([]), probe: () => Promise.resolve([]), overrides: {}, now: 1,
  });
  if (plan === null) throw new Error('the fixture target has companions');
  return plan;
}
