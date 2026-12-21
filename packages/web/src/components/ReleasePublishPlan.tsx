import { useState, type ReactNode } from 'react';
import { useTransport } from '../transport/react';
import { unwatchedSourcesWarning } from './unwatched-sources-warning';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Switch } from './relay/Form';
import { Icon } from './relay/Icon';
import { CopyButton } from './CodeBlock';
import { runReleaseAction, type Release, type ReleaseActionState } from './release-parts';

/**
 * The images a release pushes, in the one place both the Releases screen and Lead Chat's release card show them: before
 * the push, the plan the gate computed (the primary image locked in, each companion the owner may toggle, a registry
 * probe that failed with its retry), each image already pushed by a publish still in flight showing its digest; once shipped,
 * what was pushed with its digest and what was left out and why. A release whose plan was dropped (a recipe saved or reset
 * since) shows a `Reprobe` in its place. A release with no companion images has none of these, so it renders nothing.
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
  release.state === 'released'
    ? (release.publishedImages?.length ?? 0) > 0
    : (release.publishPlan?.items.length ?? 0) > 0 || (release.publishedImages?.length ?? 0) > 0 || release.imagesUnchecked === true;

export function ReleasePublishPlan({ projectId, release }: { readonly projectId: string; readonly release: Release }) {
  const [state, setState] = useState<ReleaseActionState & { reprobing: boolean }>({ busy: false, error: null, reprobing: false });
  const actions = useImageDecisions(projectId, release, {
    ...state,
    run: (decision, call) => runReleaseAction(call, (result) => setState({ ...result, reprobing: result.busy && decision === 'reprobe' })),
  });
  return (
    <>
      <PublishImages release={release} actions={actions} />
      {actions.error !== null && <p role="alert" className="small text-destructive">{actions.error}</p>}
    </>
  );
}

type ImageActions = ReturnType<typeof useImageDecisions>;

export function PublishImages({ release, actions }: { readonly release: Release; readonly actions: ImageActions }) {
  if (!hasPublishImages(release)) return null;
  const { publishedImages, publishPlan } = release;
  if (release.state === 'released') return publishedImages != null ? <ShippedImages title="Published images" images={publishedImages} plan={publishPlan} /> : null;
  if (publishPlan != null) return <PlannedImages actions={actions} release={release} plan={publishPlan} pushed={publishedImages ?? []} />;
  if (release.imagesUnchecked === true) return <UncheckedImages actions={actions} />;
  return publishedImages != null ? <ShippedImages title="Pushed so far" images={publishedImages} /> : null;
}

type ImageDecision = { readonly decision: 'set_images'; readonly imageOverrides: Readonly<Record<string, boolean>> } | { readonly decision: 'reprobe' };

interface ImageActionState extends ReleaseActionState {
  readonly reprobing: boolean;
  readonly run: (decision: ImageDecision['decision'], call: () => Promise<unknown>) => void;
}

/** The owner's decisions about a release's images (`release.decide`), with whether one is in flight and why it failed. */
export function useImageDecisions(projectId: string, release: Release, action: ImageActionState) {
  const socket = useTransport();
  const { busy, error, reprobing, run } = action;
  const decide = (input: ImageDecision) =>
    run(input.decision, () => socket.call('release.decide', { releaseId: release.releaseId, ...input }, projectId));
  return { busy, error, reprobing, decide };
}

function ImageWarning({ message, children }: { readonly message: string; readonly children?: ReactNode }) {
  return (
    <div role="alert" className="flex min-w-0 items-start gap-2">
      <Icon name="triangle-alert" size={14} className="mt-0.5 text-warning" />
      <span className="small min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">{message}</span>
      {children}
    </div>
  );
}

function existingTagMessage(item: PlanItem, baseCommitId: string | null): string {
  const tags = item.tags.length === 0 ? item.image : item.tags.map((tag) => `${item.image}:${tag}`).join(', ');
  const since = baseCommitId ? ` since ${baseCommitId.slice(0, 7)}` : '';
  return item.included
    ? `${item.label} source changed${since} and ${tags} already exists on the registry; publishing will overwrite that tag.`
    : `${item.label} source changed${since} and ${tags} already exists on the registry; skipping it will leave that tag stale.`;
}

function ExistingTagWarning({ item, planBaseCommitId }: { readonly item: PlanItem; readonly planBaseCommitId: string | null }) {
  if (!item.overwritesExistingTag) return null;
  return <ImageWarning message={existingTagMessage(item, item.baseCommitId ?? planBaseCommitId)} />;
}

function UnwatchedSourcesWarning({ item }: { readonly item: PlanItem | undefined }) {
  if (!item?.unwatchedSources?.length) return null;
  return <ImageWarning message={unwatchedSourcesWarning(item.label, item.unwatchedSources)} />;
}

/** A recipe saved or reset dropped the plan, and companion images may be among what the release pushes: they are asked about again before it can go. */
function UncheckedImages({ actions }: { readonly actions: ImageActions }) {
  const { busy, decide } = actions;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h4 className="small text-muted-foreground">Images to publish</h4>
      <ImageWarning message="The deployment changed, so the images this release pushes have not been checked. Reprobe it before releasing.">
        <Button size="sm" icon="refresh-cw" loading={actions.reprobing} disabled={busy} onClick={() => decide({ decision: 'reprobe' })}>Reprobe</Button>
      </ImageWarning>
    </div>
  );
}

function PlannedImages({ actions, release, plan, pushed }: { readonly actions: ImageActions; readonly release: Release; readonly plan: Plan; readonly pushed: readonly PublishedImage[] }) {
  const { busy, decide } = actions;
  const editable = editableAt(release);
  const failed = plan.items.filter((item) => item.probeStatus === 'error');
  const digests = new Map(pushed.flatMap((image) => (image.status === 'pushed' ? [[image.id, image] as const] : [])));
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h4 className="small text-muted-foreground">Images to publish</h4>
      {failed.length > 0 && (
        <ImageWarning message={`The registry could not be checked for ${failed.map((item) => item.label).join(', ')}${failed[0]?.probeError ? `: ${failed[0].probeError}` : ''}. Retry it before releasing.`}>
          {editable && <Button size="sm" icon="refresh-cw" loading={actions.reprobing} disabled={busy} onClick={() => decide({ decision: 'reprobe' })}>Retry probe</Button>}
        </ImageWarning>
      )}
      <ul aria-label="Images to publish" className="flex min-w-0 flex-col gap-1.5">
        {plan.items.map((item) => (
          <li key={item.id} className="flex min-w-0 flex-col gap-1">
            <div className="flex min-w-0 items-center gap-3">
              <Switch
                aria-label={item.locked ? `${item.label} (always published)` : `Publish ${item.label}`}
                checked={item.included}
                disabled={item.locked || !editable || busy}
                onCheckedChange={(included) => decide({ decision: 'set_images', imageOverrides: { [item.id]: included } })}
              />
              <ImageLine label={item.label} image={item.image} tags={item.tags} muted={!item.included}>
                <Badge variant="outline">{REASON_LABEL[item.reason]}</Badge>
                {item.hasVerify && <Badge variant="outline">Verify</Badge>}
                <PushedMark image={digests.get(item.id)} />
              </ImageLine>
            </div>
            <ExistingTagWarning item={item} planBaseCommitId={plan.baseCommitId} />
            <UnwatchedSourcesWarning item={item} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** An image a publish has already pushed: its digest, so a retry after a partial push shows how far the last attempt got. */
function PushedMark({ image }: { readonly image: PublishedImage | undefined }) {
  if (image === undefined) return null;
  return (
    <>
      <Badge>Pushed</Badge>
      {image.digest !== null && <Digest digest={image.digest} />}
    </>
  );
}

function ShippedImages({ title, images, plan }: { readonly title: string; readonly images: readonly PublishedImage[]; readonly plan?: Release['publishPlan'] }) {
  const itemsById = new Map(plan?.items.map((item) => [item.id, item]));
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h4 className="small text-muted-foreground">{title}</h4>
      <ul aria-label={title} className="flex min-w-0 flex-col gap-1.5">
        {images.map((image) => (
          <li key={image.id} data-status={image.status} className="flex min-w-0 flex-col gap-1">
            <ImageLine label={image.label} image={image.image} tags={image.tags} muted={image.status === 'skipped'}>
              {image.status === 'skipped' && <Badge variant="outline">{`Skipped · ${REASON_LABEL[image.reason]}`}</Badge>}
              {image.digest !== null && image.status === 'pushed' && <Digest digest={image.digest} />}
              {image.verified && <Badge>Verified</Badge>}
            </ImageLine>
            <UnwatchedSourcesWarning item={itemsById.get(image.id)} />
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
