import { useEffect, useRef, useState } from 'react';
import { Button, IconButton } from '../Button';
import type { Command } from '../next/CommandBar';
import type { BoardOutcome } from './Board';
import { milestoneDone, tagOf, type SliceEntry } from './model';
import type { RelayRoute } from './routes';
import { HOME_ACROSS, SECTIONS, routeForSection, type Section } from './shellSections';

export function ProjectStoreBackupRestore({ projectId, onDone }: { projectId: string; onDone(message: string, bad?: boolean): void }) {
  const [backups, setBackups] = useState<{ id: string; fromVersion: number; toVersion: number; at: number }[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void fetch(`/api/projects/backups?projectId=${encodeURIComponent(projectId)}`, { cache: 'no-store' })
      .then((res) => (res.ok ? (res.json() as Promise<{ ok?: boolean; backups?: { id: string; fromVersion: number; toVersion: number; at: number }[] }>) : null))
      .then((data) => {
        if (active && data?.ok && Array.isArray(data.backups)) {
          setBackups(data.backups);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [projectId]);

  const latest = backups[0];
  if (!latest) {
    return null;
  }

  const restore = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/projects/restore-backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        body: JSON.stringify({ projectId, backupId: latest.id }),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
      if (!res.ok || !body.ok) {
        onDone(body.message || body.error || 'Could not restore database backup.', true);
      } else {
        setConfirming(false);
        onDone(body.message || 'Database backup restored. Restarting project…');
      }
    } catch (err) {
      onDone(err instanceof Error ? err.message : 'Could not reach server.', true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="k-line">
      {confirming ? (
        <>
          <Button variant="danger" disabled={busy} onClick={() => void restore()}>
            {busy ? 'Restoring…' : `Confirm restore (v${latest.fromVersion})`}
          </Button>
          <Button variant="quiet" disabled={busy} onClick={() => setConfirming(false)}>
            Cancel
          </Button>
        </>
      ) : (
        <Button variant="primary" disabled={busy} onClick={() => setConfirming(true)}>
          {`Restore pre-migration backup (v${latest.fromVersion})`}
        </Button>
      )}
    </div>
  );
}

/**
 * Registers capture-phase Esc ordering (`⌘K -> sheet -> file viewer -> drawer`) once before any overlay children so
 * `CommandBar` and mobile bottom sheets always handle Esc ahead of `FileModal` and `SlideOver`.
 */
export function ShellEscGuard({ commanding, mobileSheet, onCloseCommanding, onCloseSheet }: { commanding: boolean; mobileSheet: 'more' | 'switch' | null; onCloseCommanding(): void; onCloseSheet(): void }) {
  const state = useRef({ commanding, mobileSheet, onCloseCommanding, onCloseSheet });
  state.current = { commanding, mobileSheet, onCloseCommanding, onCloseSheet };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      const cur = state.current;
      if (cur.commanding) {
        event.preventDefault();
        event.stopPropagation();
        cur.onCloseCommanding();
        return;
      }
      if (cur.mobileSheet && !document.querySelector('.k-dialog')) {
        event.preventDefault();
        event.stopPropagation();
        cur.onCloseSheet();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  return null;
}

export function NoRoadmap({ planning, onPlan, onChat }: { planning: string | null; onPlan(): void; onChat(sessionId: string): void }) {
  return (
    <div className="k-box">
      <b>This project has no roadmap yet.</b>
      <span className="rl-muted">Lead asks what you want it to do next, then writes the milestones and their slices.</span>
      <div className="k-line">
        {planning ? (
          <Button onClick={() => onChat(planning)}>Being planned: open the chat</Button>
        ) : (
          <Button variant="primary" onClick={onPlan}>
            Plan a roadmap with Lead
          </Button>
        )}
      </div>
    </div>
  );
}

/** How long a toast stays: long enough to read it, longer for a problem. */
export const toastMs = (said: { text: string; bad: boolean }) => Math.min(20_000, (said.bad ? 9000 : 5000) + said.text.length * 40);

/**
 * How the last thing the owner did went, in the corner: what happened in bold, a tick or a warning beside it.
 * It goes by itself once there has been time to read it (a problem stays longer), waits while the pointer is on
 * it, and can be closed at once.
 */
export function Toast({ said: first, others, onClose }: { said: { text: string; bad: boolean } | undefined; /** Everything that is being said, in order: one already let go gives way to the next. */ others?: ({ text: string; bad: boolean } | undefined)[]; onClose(): void }) {
  // (those that went by themselves: the same words said again later are a new toast. What it was said about is
  // cleared too, so whatever is said next, from anywhere, is the one shown)
  const [gone] = useState(() => new WeakSet<object>());
  const [, redraw] = useState(0);
  const said = [first, ...(others ?? [])].find((candidate) => candidate && !gone.has(candidate));
  const [held, setHeld] = useState(false);
  const close = (which: object) => {
    gone.add(which);
    onClose();
    redraw((count) => count + 1);
  };
  useEffect(() => {
    if (!said || held || gone.has(said)) {
      return;
    }
    const timer = setTimeout(() => close(said), toastMs(said));
    return () => clearTimeout(timer);
  }, [said, held]);
  if (!said || gone.has(said)) {
    return null;
  }
  return (
    <div className={`rl-toast ${said.bad ? 'rl-toast-bad' : 'rl-toast-ok'}`} role={said.bad ? 'alert' : 'status'} onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}>
      <span className={`codicon codicon-${said.bad ? 'warning' : 'pass-filled'} rl-toast-icon`} aria-hidden="true" />
      <b className="rl-toast-text">{said.text}</b>
      <IconButton icon="close" label="Close" onClick={() => close(said)} />
    </div>
  );
}

/** How a move on the Board went: done (the card waits for Relay to move it), queued (it goes back, queued), or refused. */
export function moveOutcome(answer: { ok: boolean; value?: unknown }, queued = false): BoardOutcome {
  const problem = answer.ok && answer.value && typeof answer.value === 'object' ? (answer.value as { problem?: unknown }).problem : undefined;
  return !answer.ok || problem ? 'refused' : queued ? 'queued' : 'moved';
}

/** What the command bar offers: the slices and earlier chats to open, then where to go. */
export function commandsOf(input: {
  entries: SliceEntry[];
  milestones?: readonly SliceEntry['milestone'][];
  chats: { id: string; title: string }[];
  projectId?: string;
  go(route: RelayRoute): void;
  full(): void;
  narrow: boolean;
  /** Running in the standalone Relay app: hide VS Code collapse/full-view command. (`milestones`: each unfinished one is offered.) */
  inApp?: boolean;
  /** Only these sections (every project together: not one project's). */
  sections?: Section[];
}): Command[] {
  const pid = input.projectId ?? 'default';
  const inAll = Boolean(input.sections);
  // (the Board is a tab of the Roadmap, not on the rail: ⌘K still goes straight to it, after the Roadmap)
  const sectionList = SECTIONS.filter(([id]) => !input.sections || input.sections.includes(id)).flatMap((one): [Section, string][] => (one[0] === 'roadmap' ? [one, ['board', 'Board']] : [one]));
  return [
    ...input.entries
      .filter((entry) => entry.group === 'needs' || entry.group === 'active' || entry.group === 'next')
      .map((entry) => ({
        label: `Slice ${tagOf(entry.milestone)} · ${entry.n}: ${entry.slice.title}`,
        hint: entry.slice.line ?? '',
        icon: 'package',
        run: () =>
          input.go({
            kind: 'project',
            projectId: pid,
            section: 'lead',
            drawer: { kind: 'slice', specPath: entry.slice.specPath, tab: 'overview' },
          }),
      })),
    ...(input.milestones ?? []).filter((one) => !milestoneDone(one, input.entries)).map((one) => ({ label: `Milestone ${tagOf(one)}: ${one.title}`, hint: 'Open', icon: 'milestone', run: () => input.go({ kind: 'project', projectId: pid, section: 'roadmap', milestone: one.id }) })),
    ...input.chats.slice(0, 20).map((chat) => ({
      label: `Chat: ${chat.title}`,
      hint: 'Open',
      icon: 'comment',
      run: () => input.go({ kind: 'project', projectId: pid, section: 'chat', sessionId: chat.id }),
    })),
    ...sectionList.map(([id, label]) => ({
      label: inAll && id === 'slices' ? HOME_ACROSS : label,
      hint: 'Go to',
      icon: 'arrow-right',
      run: () => input.go(routeForSection(id, input.projectId, inAll && id === 'slices')),
    })),
    ...(input.inApp ? [] : [{ label: input.narrow ? 'Open full view' : 'Collapse: put Relay beside your code', hint: 'Window', icon: 'window', run: input.full }]),
  ];
}
