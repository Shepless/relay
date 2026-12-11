import { useState, type ReactNode } from 'react';
import { baseName, type TurnArtifact } from './chat-exchanges';
import { FileCard } from './FileCard';
import { cardHead, InlineCard } from './InlineCard';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';

/** What a turn card's records and proposals do, given by the screen that knows the project. */
export interface ArtifactActions {
  /** The file route's URL for a report or design kept in the project's records folder, by its path there. */
  readonly recordUrl: (path: string) => string;
  /** The owner's answer to a knowledge proposal (`knowledge.resolveProposal`). */
  readonly resolveProposal: (id: string, accept: boolean) => Promise<unknown>;
}

interface TurnArtifactsCardProps {
  readonly artifacts: readonly TurnArtifact[];
  /** Each artifact's notice item id, in the same order: the row's key, so the same file shown twice never collides. */
  readonly ids: readonly number[];
  /** The file route's URL for a project file, by its path from the project's root. */
  readonly fileUrl: (path: string) => string;
  /** Opens a project file in the viewer, at its line. */
  readonly openFile: (path: string, line: number | null) => void;
  /** Opens a kept report, design or screenshot in the viewer; null where records cannot be opened. */
  readonly openRecord: ((path: string) => void) | null;
  readonly resolveProposal: ArtifactActions['resolveProposal'] | null;
  /** How the owner answered each proposal here, by its id: a hint until its notice's server state says so. */
  readonly answered: Readonly<Record<string, string>>;
  readonly onAnswered: (id: string, outcome: string) => void;
}

/**
 * One turn's files, reports, designs and proposals as one card: a lone file is its own File card (type, size, Open);
 * several are `Files`, and a turn that kept anything is `Saved & shared`, one row each.
 */
export function TurnArtifactsCard({ artifacts, ids, fileUrl, openFile, openRecord, resolveProposal, answered, onAnswered }: TurnArtifactsCardProps) {
  const [lone] = artifacts;
  if (artifacts.length === 1 && lone?.type === 'file') return <FileCard shown={lone.line === null ? lone.path : `${lone.path}:${lone.line}`} fileUrl={fileUrl} />;
  const onlyFiles = artifacts.every((artifact) => artifact.type === 'file');
  const { tone, badge } = cardHead('secondary', onlyFiles ? 'Files' : 'Saved & shared');
  return (
    <InlineCard icon={<Icon name={onlyFiles ? 'file' : 'package'} />} tone={tone} badge={badge}>
      <ul className="-mx-2 flex min-w-0 flex-col gap-0.5">
        {artifacts.map((artifact, index) => (
          <li key={ids[index]} className="min-w-0">
            {artifact.type === 'file' && (
              <OpenRow icon={<Icon name="file-code" />} title={`${baseName(artifact.path)}${artifact.line === null ? '' : `:${artifact.line}`}`} detail={folderOf(artifact.path)} onOpen={() => openFile(artifact.path, artifact.line)} />
            )}
            {isRecord(artifact) && <RecordRow artifact={artifact} openRecord={openRecord} />}
            {artifact.type === 'proposal' && <ProposalRow proposal={artifact} resolve={resolveProposal} answered={artifact.answered ?? answered[artifact.id]} onAnswered={onAnswered} />}
          </li>
        ))}
      </ul>
    </InlineCard>
  );
}

/** The folder a file is in, as the muted line under its name; the project's top folder has none. */
const folderOf = (path: string): string | null => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null);

const ROW = 'flex min-h-11 w-full min-w-0 items-center gap-3 rounded-md px-2 py-1.5 text-left md:min-h-8 [&>svg]:text-muted-foreground';

function RowText({ title, detail }: { readonly title: string; readonly detail: string | null }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="label truncate" title={title}>
        {title}
      </span>
      {detail !== null && (
        <span className="caption truncate text-muted-foreground" title={detail}>
          {detail}
        </span>
      )}
    </span>
  );
}

/** A row that opens what it names in the viewer; without `onOpen`, it only names it. */
function OpenRow({ icon, title, detail, onOpen }: { readonly icon: ReactNode; readonly title: string; readonly detail: string | null; readonly onOpen: (() => void) | null }) {
  if (onOpen === null) {
    return (
      <div className={ROW}>
        {icon}
        <RowText title={title} detail={detail} />
      </div>
    );
  }
  return (
    <Button variant="ghost" className={`${ROW} h-auto cursor-pointer justify-start font-normal`} onClick={onOpen}>
      {icon}
      <RowText title={title} detail={detail} />
    </Button>
  );
}

type RecordArtifact = Exclude<TurnArtifact, { type: 'file' | 'proposal' }>;
const isRecord = (artifact: TurnArtifact): artifact is RecordArtifact => artifact.type !== 'file' && artifact.type !== 'proposal';

const RECORD_ROW: Readonly<Record<RecordArtifact['type'], { readonly icon: ReactNode; readonly detail: string }>> = {
  report: { icon: <Icon name="file-text" />, detail: 'Saved report' },
  design: { icon: <Icon name="globe" />, detail: 'Saved design' },
  screenshot: { icon: <Icon name="image" />, detail: 'Visual QA screenshot' },
};

/** A kept report, design or Visual QA screenshot; it opens in the viewer where records can be opened. */
export function RecordRow({ artifact, openRecord }: { readonly artifact: RecordArtifact; readonly openRecord: ((path: string) => void) | null }) {
  const { icon, detail } = RECORD_ROW[artifact.type];
  return <OpenRow icon={icon} title={artifact.title} detail={detail} onOpen={openRecord === null ? null : () => openRecord(artifact.path)} />;
}

type ProposalArtifact = Extract<TurnArtifact, { type: 'proposal' }>;

/** A knowledge proposal: what it says and where it goes, with Accept and Dismiss until the owner answers it. */
function ProposalRow({ proposal, resolve, answered, onAnswered }: {
  readonly proposal: ProposalArtifact;
  readonly resolve: ArtifactActions['resolveProposal'] | null;
  readonly answered: string | undefined;
  readonly onAnswered: (id: string, outcome: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = (accept: boolean) => {
    if (resolve === null) return;
    setBusy(true);
    setError(null);
    resolve(proposal.id, accept).then(
      () => onAnswered(proposal.id, accept ? 'Accepted' : 'Dismissed'),
      (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)),
    ).finally(() => setBusy(false));
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className={`${ROW} flex-wrap`}>
        <Icon name="lightbulb" />
        <RowText title={proposal.summary || proposal.file} detail={`${proposal.pack}/${proposal.file}`} />
        {answered !== undefined ? (
          <span className="caption flex shrink-0 items-center gap-1 text-muted-foreground">
            <Icon name={answered === 'Accepted' ? 'check' : 'x'} size={14} /> {answered}
          </span>
        ) : (
          resolve !== null && (
            <span className="flex shrink-0 items-center gap-1.5">
              {busy && (
                <span role="img" aria-label="Answering" className="inline-flex">
                  <Icon name="loader-circle" className="text-muted-foreground motion-safe:animate-spin" />
                </span>
              )}
              <Button variant="primary" size="sm" className="cursor-pointer max-md:h-11" disabled={busy} onClick={() => answer(true)}>
                Accept
              </Button>
              <Button size="sm" className="cursor-pointer max-md:h-11" disabled={busy} onClick={() => answer(false)}>
                Dismiss
              </Button>
            </span>
          )
        )}
      </div>
      {error !== null && (
        <p role="alert" className="caption px-2 text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
