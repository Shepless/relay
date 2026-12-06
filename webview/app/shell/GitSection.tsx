import { useClock } from '../ui';
import { useContext, useState } from 'react';
import type { Bridge } from '../bridge';
import { useView } from '../views';
import type { RuntimeResult } from '../../../src/shared/contracts/runtimeApi';
import { Button } from '../Button';
import { GitGraph } from '../next/GitGraph';
import { leftBehind, gitLog, movedFrom, type GitActions } from '../next/GitPanel';
import type { GitActivityView, GitCommit } from '../../../src/shared/contracts/git';
import { useQuery } from '../query';
import { Panel } from '../kit/Panel';
import { About, Code, Delta, Disclosure, Empty, FileRow, Label, Line, SlideOver, Tabs } from '../kit';
import { InsideRelay, PageTitle } from '../inside';
import { agoOf } from './model';

/**
 * Git: the project's branches as a picture (main, each milestone's branch, each slice's, and where they
 * merged), what was left behind for the owner to decide, then everything Relay did, folded.
 */
export function GitSection({ bridge, git, act, now: given, selected, onPick, onCommits }: { bridge: Bridge; git: GitActivityView | undefined; act: GitActions; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; selected?: string; onPick?(hash: string): void; onCommits?(commits: GitCommit[]): void }) {
  const now = useClock(given);
  const inside = useContext(InsideRelay);
  const [tab, setTab] = useState<'branches' | 'worktrees'>('branches');
  const [localPick, setLocalPick] = useState<string | undefined>(selected);
  const pickedHash = onPick ? selected : localPick;
  const handlePick = (hash: string) => {
    if (onPick) {
      onPick(hash);
      return;
    }
    setLocalPick((prev) => (prev === hash ? undefined : hash));
  };
  const closeDrawer = () => {
    setLocalPick(undefined);
  };
  const worktrees = useView<RuntimeResult<'worktrees.list'>>(bridge, 'worktrees');
  return (
    <>
      <PageTitle>Git</PageTitle>
      <About>{git?.branch ? `Your branch is ${git.branch}. Relay never commits your own work, and never pushes.` : 'Relay never commits your own work, and never pushes.'}</About>
      {!git ? (
        <p className="rl-muted">Loading…</p>
      ) : !git.repoRoot ? (
        <p className="rl-muted">This project is not in git, so Relay does nothing with git here.</p>
      ) : (
        <>
          {git.leftovers.length ? <div className="rl-subject">{leftBehind(git, act)}</div> : null}
          {/* (two tabs: the branches as a picture, and the folders the work is built in, moved here from Settings: the owner, 2026-11-28) */}
          <Tabs<'branches' | 'worktrees'> label="Git" tabs={[{ id: 'branches', label: 'Branches' }, { id: 'worktrees', label: 'Worktrees', n: worktrees?.length || undefined }]} value={tab} onChange={setTab} />
          {tab === 'branches' ? (
            <>
              <p className="rl-muted">Click a commit to see what it changed.</p>
              <GitGraph bridge={bridge} now={now} selected={pickedHash} onPick={handlePick} onCommits={onCommits} />
              <Disclosure label="Everything Relay did with git, step by step">
                <div className="rl-subject">{gitLog(git, now)}</div>
              </Disclosure>
            </>
          ) : (
            <Worktrees worktrees={worktrees} />
          )}
          {!onPick && tab === 'branches' && pickedHash ? (
            <SlideOver label="Commit" auto onClose={closeDrawer}>
              {({ title, actions }) => (
                <InsideRelay.Provider value={{ ...inside, title, actions }}>
                  <PageTitle>Commit</PageTitle>
                  <CommitSide bridge={bridge} hash={pickedHash} now={now} />
                </InsideRelay.Provider>
              )}
            </SlideOver>
          ) : null}
        </>
      )}
    </>
  );
}

/** The folders each slice and milestone is built in, while they are kept: the Git page's second tab. */
function Worktrees({ worktrees }: { worktrees: RuntimeResult<'worktrees.list'> | undefined }) {
  return (
    <div className="k-stack rl-narrowcol" style={{ minWidth: 0, maxWidth: '100%', marginTop: 12 }}>
      {worktrees?.length ? (
        <div className="rl-rows" style={{ minWidth: 0 }}>
          {worktrees.map((worktree) => (
            <div key={worktree.id} className="rl-rowline rl-rowline-top" style={{ minWidth: 0, flexWrap: 'wrap', gap: 8 }}>
              <span className="codicon codicon-folder rl-muted" aria-hidden="true" />
              <span className="k-grow rl-rowtext" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                <b>
                  <code style={{ overflowWrap: 'anywhere' }}>{worktree.branch}</code>
                </b>
                <span className="rl-muted rl-path" style={{ overflowWrap: 'anywhere', wordBreak: 'break-all' }}>
                  {worktree.path}
                </span>
              </span>
              <span className={`k-chip ${worktree.state === 'ready' ? 'k-chip-work' : 'k-chip-quiet'}`}>{worktree.state === 'ready' ? 'In use' : worktree.state}</span>
            </div>
          ))}
        </div>
      ) : (
        <Empty>No active worktrees: nothing is being built.</Empty>
      )}
      <Disclosure label="How worktrees work">
        <p className="rl-muted">Each slice and each milestone is built in a folder of its own, on its own branch, so nothing touches your project until it is merged. They are removed automatically once merged.</p>
      </Disclosure>
    </div>
  );
}

/**
 * Beside the picture of the branches: what the commit that was clicked changed, file by file, and the
 * slice or milestone it belongs to, one click away.
 */
export function CommitSide({ bridge, hash, owner, now: given }: { bridge: Bridge; hash: string; owner?: { label: string; open(): void }; /** The time now; left out, the shared clock's (`useClock`). */ now?: number }) {
  const now = useClock(given);
  const detail = useQuery(bridge, async () => {
    const answer = await bridge.host('host.git.commit', { hash });
    return answer.ok ? answer.value : null;
  }, { key: [hash] }).value;
  if (detail === undefined) {
    return (
      <section>
        <p className="k-empty">Reading it…</p>
      </section>
    );
  }
  if (detail === null) {
    return (
      <section>
        <p className="k-empty">This commit could not be read.</p>
      </section>
    );
  }
  const added = detail.files.reduce((sum, file) => sum + (file.added ?? 0), 0);
  const removed = detail.files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
  return (
    <div className="k-stack" style={{ minWidth: 0, maxWidth: '100%' }}>
      <section style={{ minWidth: 0 }}>
        <Label end={agoOf(detail.at, now)}>{detail.merge ? 'A merge' : 'A commit'}</Label>
        <b className="rl-commit-subject" style={{ overflowWrap: 'anywhere', display: 'block' }}>{detail.subject}</b>
        <Line>
          <Code>{detail.hash.slice(0, 7)}</Code>
        </Line>
        {detail.body ? (
          <p className="rl-commit-body" style={{ overflowWrap: 'anywhere' }}>
            {detail.body}
          </p>
        ) : null}
        {owner ? (
          <Line>
            <Button to onClick={owner.open}>
              {owner.label}
            </Button>
          </Line>
        ) : null}
      </section>
      <section style={{ minWidth: 0 }}>
        {/* (lines added and taken away are green and red, here as everywhere) */}
        <Label end={detail.files.length ? <Delta added={added} removed={removed} /> : undefined}>
          {detail.merge ? 'What it brought in' : 'What it changed'}
          {detail.files.length ? ` · ${detail.files.length} file${detail.files.length === 1 ? '' : 's'}` : ''}
        </Label>
        {detail.files.length ? (
          <Panel title="Files" open>
            {detail.files.slice(0, 60).map((file) => {
              const where = movedFrom(file.path);
              return <FileRow key={file.path} path={where.path} from={where.from} added={file.added ?? null} removed={file.removed ?? null} />;
            })}
          </Panel>
        ) : null}
        {detail.files.length > 60 ? <p className="k-empty">and {detail.files.length - 60} more</p> : null}
        {!detail.files.length ? <p className="k-empty">No file was changed by it.</p> : null}
      </section>
    </div>
  );
}
