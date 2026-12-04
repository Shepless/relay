import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { sizeSaid, type RemovalView, type RemoveData, type RemoveWork } from '../../../src/shared/removal';
import type { Bridge } from '../bridge';
import { hostAdapter } from '../hostAdapter';
import { Button, Label, SlideOver } from '../kit';

/**
 * Removing a project from Relay (the owner, 2026-11-30, docs/design/mockups/question-cards.html, B2): before anything
 * happens, what will. What is never touched (the folder's files; what is merged), what is stopped first and what
 * becomes of unfinished work, what goes either way (the build copies), and Relay's own data, kept unless the owner
 * deletes it by typing the project's name. Opened from the "…" of a project in the project menu, and from the last
 * row of Settings › General.
 */
export function RemoveDrawer({ bridge, name, onClose, onDone }: { bridge: Bridge; name: string; onClose(): void; /** Done: the line that says what was. */ onDone(said: string): void }) {
  const [view, setView] = useState<RemovalView | null | undefined>(undefined);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    void bridge.host('host.project.removal', {}).then((answer) => (answer.ok ? setView(answer.value) : setProblem(answer.error.issues[0] ?? 'Relay could not read what removing it would do.')));
  }, [bridge]);
  return view ? (
    <RemoveChoices view={view} problem={problem} onClose={onClose} onGo={(work, data, typed) => bridge.host('host.project.remove', { work, data, name: typed }).then((answer) => (!answer.ok ? setProblem(answer.error.issues[0] ?? 'It could not be removed.') : answer.value.problem ? setProblem(answer.value.problem) : onDone(answer.value.said ?? `${view.name} was removed from Relay.`)))} />
  ) : (
    <SlideOver label={`Remove ${name} from Relay`} auto onClose={onClose}>
      {(slots) => (
        <>
          {slots.title ? createPortal(<h2>Remove {name} from Relay</h2>, slots.title) : null}
          <p className="k-hint">{problem ?? 'Reading what removing it would do…'}</p>
        </>
      )}
    </SlideOver>
  );
}

const CHECK = (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 8.5l3.2 3.2L13 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const tags = (list: string[]) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : (list[0] ?? ''));
const SAYS: Record<RemovalView['unfinished'][number]['kind'], string> = {
  building: 'Being built. It stops where it is. It is not finished, so there is nothing of it to merge.',
  built: 'Built and tested, not merged yet.',
  stopped: 'Stopped, with its work kept. It is not finished, so there is nothing of it to merge.',
};

/** One of a few choices, as the kit draws a choice (`k-choice`), its words in bold. */
function Choice({ on, title, says, onPick }: { on: boolean; title: string; says: string; onPick(): void }) {
  return (
    <button type="button" role="radio" className="k-choice" aria-checked={on} onClick={onPick}>
      <span className="k-choice-dot" aria-hidden="true" />
      <b>{title}</b>
      <span>{says}</span>
    </button>
  );
}

function Item({ title, small, size, n }: { title: string; small?: string; size?: string; n?: string }) {
  return (
    <div className="rm-li">
      <span>
        {n ? <span className="rm-n">{n}</span> : null}
        {title}
      </span>
      {size ? <span className="rm-size">{size}</span> : null}
      {small ? <small>{small}</small> : null}
    </div>
  );
}

/** The drawer itself, drawn from what the engine read (a test, the gallery: as it is). */
export function RemoveChoices({ view, problem, onClose, onGo, initial }: { view: RemovalView; problem?: string | null; onClose(): void; onGo(work: RemoveWork, data: RemoveData, typed: string): unknown; initial?: { work?: RemoveWork; data?: RemoveData; typed?: string } }) {
  const [work, setWork] = useState<RemoveWork>(initial?.work ?? 'later');
  const [data, setData] = useState<RemoveData>(initial?.data ?? 'keep');
  const [typed, setTyped] = useState(initial?.typed ?? '');
  const [busy, setBusy] = useState(false);
  const typeBox = useRef<HTMLDivElement>(null);
  const typeInput = useRef<HTMLInputElement>(null);
  const del = data === 'delete';
  useEffect(() => {
    if (del) {
      typeBox.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      typeInput.current?.focus({ preventScroll: true });
    }
  }, [del]);
  const built = view.unfinished.filter((one) => one.kind === 'built').map((one) => one.where);
  const all = view.unfinished.map((one) => one.where);
  const rest = view.unfinished.filter((one) => one.kind !== 'built').map((one) => one.where);
  const many = all.length > 1;
  const pickData = (to: RemoveData) => {
    setData(to);
    // (kept for later only while Relay's data is kept: deleting it falls back to merging what is finished)
    setWork(to === 'keep' ? 'later' : built.length ? 'merge' : 'discard');
  };
  const goRemove = () => {
    if (busy) {
      return;
    }
    const out = onGo(work, data, typed);
    if (out && typeof (out as Promise<unknown>).then === 'function') {
      setBusy(true);
      void (out as Promise<unknown>).finally(() => setBusy(false));
    }
  };
  const sizes = view.sizes;
  const foot = (
    <>
      <span className="k-slide-foot-says">{problem ?? (del ? `Deletes ${sizeSaid(sizes.total)}. Nothing in the folder’s files changes.` : `Kept in ${view.kept}. Nothing in the folder’s files changes.`)}</span>
      <span className="k-grow" />
      <Button disabled={busy} onClick={onClose}>Cancel</Button>
      <Button variant={del ? 'danger' : 'primary'} disabled={busy || (del && typed.trim() !== view.name)} onClick={goRemove}>
        {busy ? (del ? 'Deleting…' : 'Removing…') : del ? 'Remove and delete Relay’s data' : 'Remove from Relay'}
      </Button>
    </>
  );
  return (
    <SlideOver label={`Remove ${view.name} from Relay`} auto onClose={onClose} foot={foot}>
      {(slots) => (
        <>
          {slots.title ? createPortal(<h2>Remove {view.name} from Relay</h2>, slots.title) : null}
          <div className="rm">
            <div className="rm-part">
              <Label>Never touched</Label>
              <div className="rm-safe">
                {CHECK}
                <b className="rm-path">{view.folder}</b>
                <span>
                  Nothing in the folder’s files changes. Everything already merged stays: {view.merged} slice{view.merged === 1 ? '' : 's'}, on {view.branch}. Relay removes its own build branches from the project’s git.
                </span>
              </div>
            </div>
            <div className="rm-part">
              <Label>Stopped first</Label>
              {view.unfinished.length ? (
                <>
                  <div className="rm-list">
                    {view.unfinished.map((one) => (
                      <Item key={one.specPath} n={one.where} title={one.title} small={SAYS[one.kind]} />
                    ))}
                  </div>
                  <div className="rm-choices" role="radiogroup" aria-label="Work that is not merged">
                    {!del ? <Choice on={work === 'later'} onPick={() => setWork('later')} title="Keep it for later" says={`Relay saves the work of ${many ? (all.length === 2 ? 'both slices' : `all ${all.length} slices`) : 'the slice'} with its data. Add ${view.name} again and ${many ? 'they carry' : 'it carries'} on from where ${many ? 'they' : 'it'} stopped.`} /> : null}
                    {built.length ? <Choice on={work === 'merge'} onPick={() => setWork('merge')} title="Merge what is finished first" says={`${tags(built)} ${built.length === 1 ? 'is' : 'are'} merged into the folder, then ${view.name} is removed.${rest.length ? ` ${tags(rest)} ${rest.length === 1 ? 'goes' : 'go'} back to Planned.` : ''} If the merge fails, nothing is removed and Relay says why.`} /> : null}
                    <Choice on={work === 'discard'} onPick={() => setWork('discard')} title="Discard it" says={`The work of ${tags(all)} is thrown away, and ${many ? 'they go' : 'it goes'} back to Planned. The folder stays as it is now.`} />
                  </div>
                </>
              ) : (
                <p className="rm-none">Nothing is being built, and no finished work is waiting to be merged.</p>
              )}
            </div>
            <div className="rm-part">
              <Label>Removed either way</Label>
              <div className="rm-list">
                <Item title="Build copies" small="The copies of the project that slices are built and merged in. Relay makes them again when it needs them." size={sizeSaid(sizes.copies)} />
              </div>
            </div>
            <div className="rm-part">
              <Label end={<b>{sizeSaid(sizes.data)}</b>}>Relay’s own data for {view.name}</Label>
              <div className="rm-list">
                <Item title="The plan, the roadmap, the chats and the history" small={`${view.milestones} milestone${view.milestones === 1 ? '' : 's'}, ${view.slices} slice${view.slices === 1 ? '' : 's'} (${view.merged} merged), ${view.chats} chat${view.chats === 1 ? '' : 's'}`} size={sizeSaid(sizes.store)} />
                <Item title="Knowledge, slice plans and agents’ rules" small={`${view.knowledge} knowledge file${view.knowledge === 1 ? '' : 's'}`} size={sizeSaid(sizes.records)} />
                <Item title="Backups of Relay’s records" small={`${view.backups} backup${view.backups === 1 ? '' : 's'}`} size={sizeSaid(sizes.backups)} />
                <Item title="Logs" size={sizeSaid(sizes.logs)} />
              </div>
              <div className="rm-choices" role="radiogroup" aria-label="Relay’s own data">
                <Choice on={!del} onPick={() => pickData('keep')} title="Keep Relay’s data" says={`${view.name} leaves the project list and nothing else changes. Add the same folder again and everything is back exactly as it was. ${sizeSaid(sizes.data)} stays on ${hostAdapter().platformLabel}.`} />
                <Choice on={del} onPick={() => pickData('delete')} title="Delete Relay’s data too" says={`Cannot be undone. The plan, the chats and the history are gone for good. With the build copies, ${sizeSaid(sizes.total)} is freed.`} />
              </div>
              {del ? (
                <div className="rm-type" ref={typeBox}>
                  <label htmlFor="rm-type">
                    Type <b>{view.name}</b> to delete Relay’s data for it
                  </label>
                  <input ref={typeInput} className="k-input" id="rm-type" type="text" autoComplete="off" spellCheck={false} placeholder={view.name} value={typed} onChange={(event) => setTyped(event.target.value)} />
                </div>
              ) : null}
            </div>
          </div>
        </>
      )}
    </SlideOver>
  );
}
