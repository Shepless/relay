import { useEffect, useRef, useState, type ReactElement } from 'react';
import type { ProductService, RunRecipe } from '../../../../src/shared/contracts/product';
import { parseRefresh, refreshDid, refreshText, whenOf } from '../../../../src/shared/refresh';
import type { Bridge } from '../../bridge';
import { ActionBar, PageTitle } from '../../inside';
import { About, BarActions, Button, Code, Facts, Field, Label, Setting, Settings, Switch, TextInput } from '../../kit';
import type { Running } from '../../next/RunControl';
import { useView } from '../../views';
import { serviceSaid } from '../model';
import type { ProductActions } from '../Product';
import { StatusDot } from '../Slices';

export const timeOf = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
export const dayOf = (at: number) => {
  const date = new Date(at);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  return `${same(date, today) ? 'Today' : same(date, yesterday) ? 'Yesterday' : date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} ${timeOf(at)}`;
};
const sizeOf = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${Math.round(bytes / 1e6)} MB` : bytes >= 1e3 ? `${Math.round(bytes / 1e3)} KB` : `${bytes} bytes`);

/** The fields of how it runs that can be changed here: Start, Stop and Address, Backup and Restore when it has them, and After a merge. */
type RecipeField = 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh';

/**
 * How it runs, in full; Edit changes it in place (the owner, 2026-11-30: there was nowhere to change the start
 * command). Save goes through the engine's one check (`ProductRuns.saveRecipe`), the same as Lead's; a refusal is said
 * under its field, in one line. Saved while it runs, it offers to restart it with the new command.
 */
export function HowPage({ project, recipe, running, act, editing: startEditing, refusedAtFirst, embedded }: { project: string; recipe: RunRecipe; running: Running; act: ProductActions; /** Opened in its edit state, with a refusal already said (a test, a mock-up). */ editing?: boolean; refusedAtFirst?: { field?: string; problem: string }; embedded?: boolean }) {
  const draftFrom = (source: RunRecipe): Record<RecipeField, string> => ({ start: source.start, stop: source.stop, url: source.url ?? '', backup: source.backup ?? '', restore: source.restore ?? '', refresh: refreshText(source.refresh) });
  const [editing, setEditing] = useState(!!startEditing);
  const [draft, setDraft] = useState<Record<RecipeField, string>>(() => draftFrom(recipe));
  const [refused, setRefused] = useState<{ field?: string; problem: string } | undefined>(refusedAtFirst);
  const [saved, setSaved] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const doRestartNew = () => {
    if (restarting || !act.restartNew) {
      return;
    }
    setRestarting(true);
    void act.restartNew().finally(() => setRestarting(false));
  };
  const fields: [RecipeField, string][] = [['start', 'Start'], ['stop', 'Stop'], ['url', 'Address'], ...(recipe.backup ? ([['backup', 'Backup']] as [RecipeField, string][]) : []), ...(recipe.restore ? ([['restore', 'Restore']] as [RecipeField, string][]) : [])];
  const save = async () => {
    // (After a merge, one rule a line; left empty where it had rules or said none: none needed)
    const read = parseRefresh(draft.refresh);
    if (read.problem) {
      setRefused({ field: 'refresh', problem: read.problem });
      return;
    }
    const refresh = read.rules ?? (recipe.refresh ? [] : undefined);
    const next: RunRecipe = { ...recipe, start: draft.start.trim(), stop: draft.stop.trim(), url: draft.url.trim() || undefined, backup: draft.backup.trim() || undefined, restore: draft.restore.trim() || undefined, refresh };
    const answer = await act.saveRecipe?.(next);
    if (answer?.problem) {
      setRefused({ field: answer.field, problem: answer.problem });
      return;
    }
    setRefused(undefined);
    setEditing(false);
    setSaved(true);
  };
  if (editing) {
    return (
      <>
        {embedded ? null : <PageTitle>How it runs</PageTitle>}
        <ActionBar>
          <BarActions actions={[{ label: 'Cancel', run: () => (setEditing(false), setRefused(undefined)) }, { label: 'Save', primary: true, run: save }]} />
        </ActionBar>
        {embedded ? (
          <p className="rl-muted" style={{ marginTop: 10 }}>
            Relay checks each command before it is saved, without running it.
          </p>
        ) : (
          <About where={`${project} · kept in Relay’s records for this project`} heading={`How ${project} runs`}>
            Relay checks each command before it is saved, without running it.
          </About>
        )}
        <div className="k-stack">
          {fields.map(([field, name]) => (
            <Field key={field} name={name}>
              <TextInput label={name} value={draft[field]} onChange={(value) => setDraft({ ...draft, [field]: value })} />
              {refused && (refused.field === field || (!refused.field && field === 'start')) ? <span className="run-refused">{refused.problem}</span> : null}
            </Field>
          ))}
          <Field name="After a merge" help="Done by itself to the running product after each merge that changes those files. One rule a line: the paths, then run a command, restart services, or restart all; after #, what it does in a few words.">
            <textarea className="k-input" rows={3} aria-label="After a merge" value={draft.refresh} placeholder="backend/scripts/*.py: run scripts/dev/reload-daemons.sh # reloaded the daemons" onChange={(event) => setDraft({ ...draft, refresh: event.target.value })} />
            {refused?.field === 'refresh' ? <span className="run-refused">{refused.problem}</span> : null}
          </Field>
        </div>
      </>
    );
  }
  return (
    <>
      {embedded ? null : <PageTitle>How it runs</PageTitle>}
      <ActionBar>
        <BarActions actions={[{ label: 'Change with Lead', title: 'Opens a chat with Lead: it tries new commands before saving them', run: () => running.setup() }, { label: 'Edit', run: () => (setDraft(draftFrom(recipe)), setRefused(undefined), setEditing(true), setSaved(false)) }]} />
      </ActionBar>
      {embedded ? null : <About where={`${project} · worked out by Lead, kept in Relay’s records for this project`} heading={`How ${project} runs`} />}
      {saved && running.now.state === 'running' ? (
        <div className="k-line">
          <span className="rl-muted">Saved. The product still runs with the command before.</span>
          <Button variant="primary" disabled={restarting} title="Stops it, then starts it with the new command; if that fails, the one before is put back" onClick={doRestartNew}>
            {restarting ? 'Restarting…' : 'Restart it with the new command'}
          </Button>
        </div>
      ) : null}
      <Facts
        rows={[
          ['Start', <Code key="start">{recipe.start}</Code>],
          ['Stop', <Code key="stop">{recipe.stop}</Code>],
          ['Address', recipe.url ? <Code key="url">{recipe.url}</Code> : 'none'],
          ['Runs from', 'your project folder, with its live reload: slices appear as they’re added'],
          ['Your data', recipe.content?.length ? recipe.content.join(', ') : recipe.backup ? 'a database, backed up with its own command' : 'not listed'],
          ...(recipe.backup ? ([['Backed up with', <Code key="backup">{recipe.backup}</Code>]] as [string, ReactElement][]) : []),
          ...(recipe.restore ? ([['Restored with', <Code key="restore">{recipe.restore}</Code>]] as [string, ReactElement][]) : []),
          [
            'After a merge',
            !recipe.refresh ? (
              'not set yet: Lead works it out the first time a merge changes files while it runs'
            ) : !recipe.refresh.length ? (
              'nothing: it reloads by itself'
            ) : (
              <span key="refresh" className="k-stack">
                {recipe.refresh.map((rule, index) => (
                  <span key={index} className="k-line">
                    <Code>{whenOf(rule).join(', ')}</Code>
                    <span>{refreshDid(rule)}</span>
                  </span>
                ))}
              </span>
            ),
          ],
        ]}
      />
      <p className="rl-muted">Edit changes it here; Relay checks each command before it is saved. Or ask Lead: it tries the new commands before saving them.</p>
    </>
  );
}

/** A service of the product: its state, port and live log, newest last, followed while Follow is on. */
export function ServicePage({ bridge, project, service, running, act }: { bridge: Bridge; project: string; service: ProductService; running: Running; act: ProductActions }) {
  const live = useView<{ log: string }>(bridge, `serviceLog:${service.name}`);
  const [follow, setFollow] = useState(true);
  const [held, setHeld] = useState<string | undefined>();
  const [restarting, setRestarting] = useState(false);
  const log = follow ? live?.log : held;
  const box = useRef<HTMLPreElement>(null);
  // (followed: the newest line stays in sight)
  useEffect(() => {
    if (follow && box.current) {
      box.current.scrollTop = box.current.scrollHeight;
    }
  }, [follow, log]);
  const doRestart = () => {
    if (restarting) {
      return;
    }
    setRestarting(true);
    void act.restartService(service.name).finally(() => setRestarting(false));
  };
  const run = running.view?.run;
  const stands = serviceSaid(service);
  return (
    <>
      <PageTitle>{service.name}</PageTitle>
      <ActionBar>
        <BarActions actions={[{ label: restarting ? 'Restarting…' : 'Restart', disabled: restarting, run: doRestart }]} />
      </ActionBar>
      <About where={`${project} · ${service.name === 'app' ? 'the product, as one service' : 'a service of the product'}`} heading={service.name} />
      {stands.failed ? (
        <section className="k-box k-box-bad">
          <h3>{stands.word}</h3>
          <p className="rl-muted">Its log below says why. Restart starts it again.</p>
        </section>
      ) : null}
      <Facts
        rows={[
          [
            'State',
            <span key="state" className="k-line">
              <StatusDot tone={stands.tone} />
              {stands.word}
            </span>,
          ],
          ...(service.port ? ([['Port', <Code key="port">{String(service.port)}</Code>]] as [string, ReactElement][]) : []),
          ...(run?.startedAt ? ([['Started', `${timeOf(run.startedAt)}${new Date(run.startedAt).toDateString() === new Date().toDateString() ? ' today' : ''}`]] as [string, string][]) : []),
        ]}
      />
      <Label
        end={
          <span className="k-line">
            <span className="rl-muted">Follow</span>
            <Switch label="Follow the log" on={follow} onChange={(on) => (setFollow(on), setHeld(on ? undefined : live?.log))} />
          </span>
        }
      >
        {service.name === 'app' ? 'What starting it printed · newest last' : 'Log · newest last'}
      </Label>
      <pre
        ref={box}
        className="rl-svclog"
        aria-label="Log"
        style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', maxWidth: '100%', overflowX: 'hidden' }}
      >
        {log === undefined ? 'Reading its log…' : log.trim() || 'It has printed nothing yet.'}
      </pre>
    </>
  );
}

/** Your data › Backups: what is backed up and how, Back up now, and Restore for each of the last 10. */
export function BackupsPage({ project, running, act, embedded }: { project: string; running: Running; act: ProductActions; embedded?: boolean }) {
  const recipe = running.view?.recipe;
  const backups = running.view?.backups ?? [];
  const knows = !!recipe?.content?.length || !!recipe?.backup;
  const [backingUp, setBackingUp] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const doBackup = () => {
    if (backingUp) {
      return;
    }
    setBackingUp(true);
    void act.backupNow().finally(() => setBackingUp(false));
  };
  const doRestore = (id: string) => {
    if (restoring) {
      return;
    }
    setRestoring(id);
    void act.restore(id).finally(() => setRestoring(null));
  };
  return (
    <>
      {embedded ? null : <PageTitle>Backups</PageTitle>}
      <ActionBar>
        <BarActions actions={[knows ? { label: backingUp ? 'Backing up…' : 'Back up now', disabled: backingUp || !!restoring, run: doBackup } : { label: 'Ask Lead where your data is', primary: true, run: () => running.setup() }]} />
      </ActionBar>
      {embedded ? (
        <p className="rl-muted" style={{ marginTop: 10 }}>
          Taken before each new piece of work reaches the running product, so a change that damages your data can be undone. The last 10 are kept.
        </p>
      ) : (
        <About where={`${project} · your data`} heading="Backups">
          Taken before each new piece of work reaches the running product, so a change that damages your data can be undone. The last 10 are kept.
        </About>
      )}
      {knows ? (
        <Facts
          rows={[
            ['What is backed up', recipe?.content?.length ? recipe.content.join(', ') : 'its database'],
            ['How', recipe?.backup ? <Code key="how">{recipe.backup}</Code> : 'the files are copied'],
            ['Kept in', 'Relay’s own folder for this project (backups)'],
          ]}
        />
      ) : (
        <section className="k-box k-box-needs">
          <h3>Relay doesn’t know where your data is yet</h3>
          <p className="rl-muted">Lead can find where the product keeps it (files, or a database with its own backup command) and add it to how the product runs. Until then nothing is backed up.</p>
        </section>
      )}
      {knows ? (
        backups.length ? (
          <Settings>
            {backups.map((backup) => (
              <Setting key={backup.id} name={dayOf(backup.at)} help={`${backup.why} · ${sizeOf(backup.bytes)}`}>
                <BarActions actions={[{ label: restoring === backup.id ? 'Restoring…' : 'Restore', disabled: backingUp || !!restoring, run: () => doRestore(backup.id) }]} />
              </Setting>
            ))}
          </Settings>
        ) : (
          <p className="rl-muted">No backups yet. The first is taken before the next piece of work reaches the product, or now with Back up now.</p>
        )
      ) : null}
    </>
  );
}
