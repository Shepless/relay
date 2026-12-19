import type { ReactNode } from 'react';
import type { TurnArtifact } from './chat-exchanges';
import { AttachmentLine } from './RecordAttachments';
import { FileCard } from './FileCard';
import { chatSurface } from './InlineCard';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';

/** What a turn card's records do, given by the screen that knows the project. */
export interface ArtifactActions {
  /** The file route's URL for a report or design kept in the project's records folder, by its path there. */
  readonly recordUrl: (path: string) => string;
}

interface TurnArtifactsCardProps {
  readonly artifacts: readonly TurnArtifact[];
  /** Each artifact's notice item id, in the same order: the row's key, so the same file shown twice never collides. */
  readonly ids: readonly number[];
  /** The file route's URL for a project file, by its path from the project's root. */
  readonly fileUrl: (path: string) => string;
  /** Opens a project file in the viewer, at its line. */
  readonly openFile: (path: string, line: number | null) => void;
  /** Opens a kept doc, report, design, screenshot or upload in the viewer; null where records cannot be opened. */
  readonly openRecord: ((path: string) => void) | null;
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

/**
 * One turn's files, reports, designs and proposals as one card: a lone file is its own File card (type, size, Open);
 * several are `Files`, and a turn that kept anything is `Saved & shared`, one row each.
 */
export function TurnArtifactsCard({ artifacts, ids, fileUrl, openFile, openRecord }: TurnArtifactsCardProps) {
  const [lone] = artifacts;
  if (artifacts.length === 1 && lone?.type === 'file') return <FileCard shown={lone.line === null ? lone.path : `${lone.path}:${lone.line}`} fileUrl={fileUrl} />;
  const onlyFiles = artifacts.every((artifact) => artifact.type === 'file');
  const labels = fileLabels(artifacts);
  const firstRecord = artifacts.findIndex(isRecord);
  const records = artifacts.filter(isRecord).map(({ type, path, title }) => ({ kind: type, path, title }));
  return (
    <ul data-slot="card" aria-label={onlyFiles ? 'Files' : 'Saved & shared'} className={`${chatSurface} divide-y divide-hairline py-0.5`}>
      {artifacts.map((artifact, index) => isRecord(artifact) && index !== firstRecord ? null : (
        <li key={ids[index]} className="min-w-0">
          {artifact.type === 'file' && (
            <OpenRow icon={<Icon name="file-code" />} title={`${labels.get(artifact.path) ?? artifact.path}${artifact.line === null ? '' : `:${artifact.line}`}`} detail="File" hint={artifact.path} onOpen={() => openFile(artifact.path, artifact.line)} />
          )}
          {index === firstRecord && <AttachmentLine variant="chat" attachments={records} onOpen={openRecord} />}
          {artifact.type === 'proposal' && <ProposalRow proposal={artifact} />}
        </li>
      ))}
    </ul>
  );
}

const ROW = 'flex min-h-11 w-full min-w-0 items-center gap-2 rounded-xl px-3 py-1.5 text-left md:min-h-8 [&>svg]:text-muted-foreground';

function RowText({ title, detail, hint }: { readonly title: string; readonly detail: string; readonly hint?: string | undefined }) {
  return (
    <>
      <span className="label min-w-0 flex-1 truncate text-[13px]" title={hint ?? title}>{title}</span>
      <span className="caption max-w-[45%] truncate text-muted-foreground" title={detail}>{detail}</span>
    </>
  );
}

function OpenRow({ icon, title, detail, hint, onOpen }: { readonly icon: ReactNode; readonly title: string; readonly detail: string; readonly hint?: string; readonly onOpen: (() => void) | null }) {
  const content = <>{icon}<RowText title={title} detail={detail} hint={hint} /></>;
  if (onOpen === null) return <div className={ROW}>{content}</div>;
  return (
    <Button variant="ghost" className={`${ROW} h-auto cursor-pointer justify-start font-normal`} onClick={onOpen}>
      {content}
      <Icon name="chevron-right" />
    </Button>
  );
}

type RecordArtifact = Exclude<TurnArtifact, { type: 'file' | 'proposal' }>;
const isRecord = (artifact: TurnArtifact): artifact is RecordArtifact => artifact.type !== 'file' && artifact.type !== 'proposal';

const RECORD_ROW: Readonly<Record<RecordArtifact['type'], { readonly icon: ReactNode; readonly detail: string }>> = {
  doc: { icon: <Icon name="book-open" />, detail: 'Living Doc' },
  upload: { icon: <Icon name="paperclip" />, detail: 'Uploaded file' },
  report: { icon: <Icon name="file-text" />, detail: 'Report' },
  design: { icon: <Icon name="globe" />, detail: 'Design' },
  screenshot: { icon: <Icon name="image" />, detail: 'Visual QA screenshot' },
};

/** A kept Living Doc, report, design, Visual QA screenshot or upload; it opens in the viewer where records can be opened. */
export function RecordRow({ artifact, openRecord }: { readonly artifact: RecordArtifact; readonly openRecord: ((path: string) => void) | null }) {
  const { icon, detail } = RECORD_ROW[artifact.type];
  return <OpenRow icon={icon} title={artifact.title} detail={detail} onOpen={openRecord === null ? null : () => openRecord(artifact.path)} />;
}

type ProposalArtifact = Extract<TurnArtifact, { type: 'proposal' }>;

/** A historical knowledge proposal, read-only: what it said and where it went, and how it was answered when it was. */
function ProposalRow({ proposal }: { readonly proposal: ProposalArtifact }) {
  const { answered } = proposal;
  return (
    <div className={ROW}>
      <Icon name="lightbulb" />
      <RowText title={proposal.summary || proposal.file} detail={`${proposal.pack}/${proposal.file}`} />
      {answered !== null && (
        <span className="caption flex shrink-0 items-center gap-1 text-muted-foreground">
          <Icon name={answered === 'Accepted' ? 'check' : 'x'} size={14} /> {answered}
        </span>
      )}
    </div>
  );
}
