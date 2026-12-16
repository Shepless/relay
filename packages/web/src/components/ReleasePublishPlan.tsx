import type { ReactNode } from 'react';
import { useTransport } from '../transport/react';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Switch } from './relay/Form';
import { Icon } from './relay/Icon';
import { CopyButton } from './CodeBlock';
import { useReleaseAction, type Release } from './release-parts';

/**
 * The images a release pushes, in the one place both the Releases screen and Lead Chat's release card show them: before
 * the push, the plan the gate computed (the primary image locked in, each companion the owner may toggle, a registry
 * probe that failed with its retry); once shipped, what was pushed with its digest and what was left out and why.
 * A release with no companion images has neither, so it renders nothing.
 */

type Plan = NonNullable<Release['publishPlan']>;
type PlanItem = Plan['items'][number];
type PublishedImage = NonNullable<Release['publishedImages']>[number];

const REASON_LABEL: Readonly<Record<PlanItem['reason'], string>> = {
  primary: 'Primary', always: 'Always pushed', watch_paths_changed: 'Watched paths changed', no_prior_release: 'First release', missing_on_registry: 'Missing on registry',
  unchanged: 'Unchanged', already_published: 'Already published', manual: 'Manual', probe_failed: 'Registry check failed', owner_override: 'Your choice',
};

/** How much of `sha256:<hex>` the row shows; the copy button carries the whole digest. */
const SHORT_DIGEST = 'sha256:'.length + 12;

/** A pushed digest is a docker `RepoDigests` entry (`<registry>/<image>@sha256:<hex>`), so the short form drops the repository. */
const shortDigest = (digest: string): string => digest.slice(digest.indexOf('@') + 1).slice(0, SHORT_DIGEST);

/** The owner may still change the plan until the release has reached git. */
const editableAt = (release: Release): boolean =>
  (release.state === 'awaiting_gate' || release.state === 'held') && release.publishPhase !== 'git' && release.publishPhase !== 'push';

/** Whether `ReleasePublishPlan` has anything to show, so a caller can skip the row that would hold it. */
export const hasPublishImages = (release: Release): boolean =>
  release.state === 'released' ? (release.publishedImages?.length ?? 0) > 0 : (release.publishPlan?.items.length ?? 0) > 0;

export function ReleasePublishPlan({ projectId, release }: { readonly projectId: string; readonly release: Release }) {
  if (!hasPublishImages(release)) return null;
  const { publishedImages, publishPlan } = release;
  return release.state === 'released' && publishedImages != null
    ? <ShippedImages images={publishedImages} />
    : publishPlan != null ? <PlannedImages projectId={projectId} release={release} plan={publishPlan} /> : null;
}

function PlannedImages({ projectId, release, plan }: { readonly projectId: string; readonly release: Release; readonly plan: Plan }) {
  const socket = useTransport();
  const { busy, error, run } = useReleaseAction();
  const editable = editableAt(release);
  const decide = (input: { readonly decision: 'set_images'; readonly imageOverrides: Readonly<Record<string, boolean>> } | { readonly decision: 'reprobe' }) =>
    void run(() => socket.call('release.decide', { releaseId: release.releaseId, ...input }, projectId));
  const failed = plan.items.filter((item) => item.probeStatus === 'error');
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h4 className="small text-muted-foreground">Images to publish</h4>
      {failed.length > 0 && (
        <div role="alert" className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-warning/35 bg-warning/12 px-3 py-2">
          <Icon name="triangle-alert" size={14} className="text-warning" />
          <span className="small min-w-0 flex-1 break-words">
            {`The registry could not be checked for ${failed.map((item) => item.label).join(', ')}${failed[0]?.probeError ? `: ${failed[0].probeError}` : ''}. Retry it before releasing.`}
          </span>
          {editable && <Button size="sm" icon="refresh-cw" disabled={busy} onClick={() => decide({ decision: 'reprobe' })}>Retry probe</Button>}
        </div>
      )}
      <ul aria-label="Images to publish" className="flex min-w-0 flex-col gap-1.5">
        {plan.items.map((item) => (
          <li key={item.id} className="flex min-w-0 items-center gap-3">
            <Switch
              aria-label={item.locked ? `${item.label} (always published)` : `Publish ${item.label}`}
              checked={item.included}
              disabled={item.locked || !editable || busy}
              onCheckedChange={(included) => decide({ decision: 'set_images', imageOverrides: { [item.id]: included } })}
            />
            <ImageLine label={item.label} image={item.image} tags={item.tags} muted={!item.included}>
              <Badge variant="outline">{REASON_LABEL[item.reason]}</Badge>
              {item.hasVerify && <Badge variant="outline">Verify</Badge>}
            </ImageLine>
          </li>
        ))}
      </ul>
      {error !== null && <p role="alert" className="small text-destructive">{error}</p>}
    </div>
  );
}

function ShippedImages({ images }: { readonly images: readonly PublishedImage[] }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h4 className="small text-muted-foreground">Published images</h4>
      <ul aria-label="Published images" className="flex min-w-0 flex-col gap-1.5">
        {images.map((image) => (
          <li key={image.id} data-status={image.status} className="flex min-w-0 items-center gap-3">
            <ImageLine label={image.label} image={image.image} tags={image.tags} muted={image.status === 'skipped'}>
              {image.status === 'skipped' && <Badge variant="outline">{`Skipped · ${REASON_LABEL[image.reason]}`}</Badge>}
              {image.digest !== null && image.status === 'pushed' && <Digest digest={image.digest} />}
              {image.verified && <Badge>Verified</Badge>}
            </ImageLine>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Digest({ digest }: { readonly digest: string }) {
  return (
    <span className="flex min-w-0 items-center">
      <code title={digest} className="code text-muted-foreground">{shortDigest(digest)}</code>
      <CopyButton text={digest} label="Copy digest" />
    </span>
  );
}

/** One image: its label, `repository:tag` per tag, and whatever the row adds; wraps on a narrow screen. */
function ImageLine({ label, image, tags, muted, children }: { readonly label: string; readonly image: string; readonly tags: readonly string[]; readonly muted: boolean; readonly children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
      <span className={muted ? 'small font-medium text-muted-foreground' : 'small font-medium'}>{label}</span>
      <code className="code min-w-0 break-all text-muted-foreground">{tags.length === 0 ? image : tags.map((tag) => `${image}:${tag}`).join(', ')}</code>
      {children}
    </div>
  );
}
