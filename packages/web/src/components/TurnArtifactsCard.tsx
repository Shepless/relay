import { isImageRecordPath, type SessionId } from '@relay-v3/contract';
import type { TurnArtifact } from './chat-exchanges';
import { plainTitle } from './display-subject';
import { ArtifactRow, FileCard } from './FileCard';
import { chatSurface } from './InlineCard';
import { recordIcon } from './records';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';

/** What a turn card's records do, given by the screen that knows the project. */
export interface ArtifactActions {
  /** The file route's URL for a report or design kept in the project's records folder, by its path there. */
  readonly recordUrl: (path: string) => string;
  /** Goes to a Prototype's worktree. */
  readonly openPrototype?: (sessionId: SessionId) => void;
}

interface TurnArtifactsCardProps {
  readonly artifacts: readonly TurnArtifact[];
  /** Each artifact's notice item id, in the same order: the row's key, so the same file shown twice never collides. */
  readonly ids: readonly number[];
  /** The file route's URL for a project file, by its path from the project's root. */
  readonly fileUrl: (path: string) => string;
  /** The file route's URL for a kept record, used for live image thumbnails. */
  readonly recordUrl?: ((path: string) => string) | undefined;
  /** Opens a project file in the viewer, at its line. */
  readonly openFile: (path: string, line: number | null) => void;
  /** Opens a kept doc, report, design, screenshot or upload in the viewer; null where records cannot be opened. */
  readonly openRecord: ((path: string) => void) | null;
  readonly openPrototype?: ArtifactActions['openPrototype'] | undefined;
}

function fileLabels(artifacts: readonly TurnArtifact[]): ReadonlyMap<string, string> {
  // Repeated references to the same file (including different lines) share a label.
  const paths = new Set(artifacts.filter((artifact) => artifact.type === 'file').map((artifact) => artifact.path));
  const suffixCounts = new Map<string, number>();
  const suffixesByPath = new Map<string, string[]>();
  for (const path of paths) {
    const suffixes: string[] = [];
    let suffix = '';
    for (const part of path.split('/').filter(Boolean).reverse()) {
      suffix = suffix === '' ? part : `${part}/${suffix}`;
      suffixes.push(suffix);
      suffixCounts.set(suffix, (suffixCounts.get(suffix) ?? 0) + 1);
    }
    suffixesByPath.set(path, suffixes);
  }
  return new Map(Array.from(suffixesByPath, ([path, suffixes]) => [path, suffixes.find((suffix) => suffixCounts.get(suffix) === 1) ?? path]));
}

function fileRowDetail(path: string): string {
  const slash = path.lastIndexOf('/');
  const dir = slash > 0 ? path.slice(0, slash) : '';
  return dir === '' ? 'File' : `File · ${dir}`;
}

/**
 * One turn's files, reports, designs and proposals as one card: a lone file is its own File card (type, size, Open);
 * several are `Files`, and a turn that kept anything is `Saved & shared`, one full-width 2-line row each.
 */
export function TurnArtifactsCard({ artifacts, ids, fileUrl, recordUrl, openFile, openRecord, openPrototype }: TurnArtifactsCardProps) {
  const [lone] = artifacts;
  if (artifacts.length === 1 && lone?.type === 'file') return <FileCard shown={lone.line === null ? lone.path : `${lone.path}:${lone.line}`} fileUrl={fileUrl} />;
  const onlyFiles = artifacts.every((artifact) => artifact.type === 'file');
  const labels = fileLabels(artifacts);
  return (
    <ul data-slot="card" aria-label={onlyFiles ? 'Files' : 'Saved & shared'} className={`${chatSurface} overflow-hidden divide-y divide-hairline`}>
      {artifacts.map((artifact, index) => (
        <li key={ids[index]} className="min-w-0">
          {artifact.type === 'file' && (
            <ArtifactRow
              icon="file-code"
              title={`${labels.get(artifact.path) ?? artifact.path}${artifact.line === null ? '' : `:${artifact.line}`}`}
              detail={fileRowDetail(artifact.path)}
              hint={artifact.path}
              detailHint={artifact.path}
              actionLabel="Open"
              onOpen={() => openFile(artifact.path, artifact.line)}
            />
          )}
          {isRecord(artifact) && <RecordRow artifact={artifact} recordUrl={recordUrl} openRecord={openRecord} />}
          {artifact.type === 'proposal' && <ProposalRow proposal={artifact} />}
          {artifact.type === 'prototype' && <PrototypeRow prototype={artifact} openPrototype={openPrototype} />}
        </li>
      ))}
    </ul>
  );
}

type RecordArtifact = Exclude<TurnArtifact, { type: 'file' | 'proposal' | 'prototype' }>;
const isRecord = (artifact: TurnArtifact): artifact is RecordArtifact => artifact.type !== 'file' && artifact.type !== 'proposal' && artifact.type !== 'prototype';

const RECORD_LABEL: Readonly<Record<RecordArtifact['type'], string>> = {
  doc: 'Living Doc',
  upload: 'Uploaded file',
  report: 'Report',
  design: 'Design',
  screenshot: 'Visual QA screenshot',
};

/** A kept Living Doc, report, design, Visual QA screenshot or upload; it opens in the viewer where records can be opened. */
export function RecordRow({ artifact, recordUrl, openRecord }: {
  readonly artifact: RecordArtifact;
  readonly recordUrl?: ((path: string) => string) | undefined;
  readonly openRecord: ((path: string) => void) | null;
}) {
  const isImage = isImageRecordPath(artifact.path);
  const basename = artifact.path.split('/').at(-1) ?? artifact.path;
  const title = plainTitle(artifact.title) || basename;
  return (
    <ArtifactRow
      icon={recordIcon(artifact.type, artifact.path)}
      thumbUrl={recordUrl !== undefined && isImage ? recordUrl(artifact.path) : undefined}
      title={title}
      detail={`${RECORD_LABEL[artifact.type]} · ${basename}`}
      detailHint={artifact.path}
      actionLabel={artifact.type === 'design' || artifact.type === 'screenshot' || isImage ? 'Preview' : 'Open'}
      onOpen={openRecord === null ? null : () => openRecord(artifact.path)}
    />
  );
}

/** A Prototype Lead launched: its title and branch, with a button to it. */
function PrototypeRow({ prototype, openPrototype }: {
  readonly prototype: Extract<TurnArtifact, { type: 'prototype' }>;
  readonly openPrototype: ArtifactActions['openPrototype'] | undefined;
}) {
  const { sessionId, title, branch } = prototype;
  return (
    <ArtifactRow
      icon="git-branch"
      title={plainTitle(title) || branch}
      detail={<Badge className="max-w-full" title={branch}><span className="truncate">{branch}</span></Badge>}
      trailing={openPrototype === undefined ? null : <Button size="sm" onClick={() => openPrototype(sessionId)}>Open Prototype</Button>}
      onOpen={null}
    />
  );
}

type ProposalArtifact = Extract<TurnArtifact, { type: 'proposal' }>;

/** A historical knowledge proposal, read-only: what it said and where it went, and how it was answered when it was. */
function ProposalRow({ proposal }: { readonly proposal: ProposalArtifact }) {
  const { answered } = proposal;
  const title = plainTitle(proposal.summary || proposal.file);
  return (
    <ArtifactRow
      icon="lightbulb"
      title={title}
      detail={`${proposal.pack}/${proposal.file}`}
      trailing={answered !== null ? (
        <span className="caption flex shrink-0 items-center gap-1 text-muted-foreground">
          <Icon name={answered === 'Accepted' ? 'check' : 'x'} size={14} /> {answered}
        </span>
      ) : null}
      onOpen={null}
    />
  );
}
