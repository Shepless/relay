import type { WorkflowDefinition } from '@relay-v3/contract';
import { useEffect, useId, useMemo, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { cn } from '../ui/cn';
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover';
import type { Mention } from './composer-trigger';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Icon, Spinner, type IconName } from './relay/Icon';
import { IconTile } from './relay/Panel';
import { workTypeFromSlug } from './relay/Status';
import { commandsMatching, slashTrigger, SLASH_COMMANDS, type SlashCommand, type SlashCommandName, type SlashHint as Hint, type SlashTrigger } from './slash-commands';

/** A thinking workflow `/workflow` can run, as the picker shows it. */
export interface Playbook {
  readonly slug: string;
  readonly title: string;
  readonly kind: WorkflowDefinition['kind'];
  /** Its enabled steps. */
  readonly steps: number;
  /** What it does: its enabled steps' names, in order. */
  readonly description: string;
}

/** What the `/` commands run on: the playbooks `/workflow` offers (null until read) and the screen that runs a command. */
export interface SlashSource {
  readonly supports?: (name: SlashCommandName) => boolean;
  readonly playbooks: readonly Playbook[] | null;
  /** Runs a command read from the box, with the roadmap items it still `@`-names; the box is cleared once it resolves, and kept if it fails. */
  readonly run: (command: SlashCommand, mentions: readonly Mention[]) => Promise<unknown>;
}

type Spec = (typeof SLASH_COMMANDS)[number];
type Option =
  | { readonly kind: 'command'; readonly spec: Spec; readonly disabled: string | null }
  | { readonly kind: 'playbook'; readonly playbook: Playbook };

const NO_OPTIONS: readonly Option[] = [];

function optionsOf(trigger: SlashTrigger | null, playbooks: readonly Playbook[] | null, running: boolean, supports: SlashSource['supports']): readonly Option[] {
  if (trigger === null) return NO_OPTIONS;
  if (trigger.kind === 'command') return commandsMatching(trigger.query).filter(spec => supports?.(spec.name) !== false).map((spec) => ({ kind: 'command', spec, disabled: running && 'busy' in spec ? spec.busy : null }));
  const query = trigger.query.toLowerCase();
  return (playbooks ?? []).filter((playbook) => playbook.slug.startsWith(query) || playbook.title.toLowerCase().includes(query)).map((playbook) => ({ kind: 'playbook', playbook }));
}

/** The first row from `from` (stepping by `step`, wrapping) that can be chosen; -1 when none can. */
function enabledFrom(options: readonly Option[], from: number, step: 1 | -1): number {
  for (let tried = 0; tried < options.length; tried += 1) {
    const at = (((from + step * tried) % options.length) + options.length) % options.length;
    if (options[at]?.kind !== 'command' || options[at].disabled === null) return at;
  }
  return -1;
}

/** A command with nothing to add typed out whole: choosing it changes nothing, so Enter is left to run it. */
const typedInFull = (trigger: SlashTrigger, option: Option): boolean =>
  trigger.kind === 'command' && option.kind === 'command' && option.spec.args.length === 0 && trigger.query === option.spec.name;

type MenuAction = { readonly kind: 'close' } | { readonly kind: 'move'; readonly index: number } | { readonly kind: 'pick'; readonly option: Option };

/**
 * What a key does to the open menu: Up and Down move past rows that cannot be chosen, Enter or Tab chooses the row
 * reached, Escape closes it; null leaves the key to the box (with no row to choose, Enter is left to send).
 */
function menuAction(event: KeyboardEvent, trigger: SlashTrigger, options: readonly Option[], index: number): MenuAction | null {
  if (event.key === 'Escape') return { kind: 'close' };
  if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && index >= 0) {
    const step = event.key === 'ArrowDown' ? 1 : -1;
    return { kind: 'move', index: enabledFrom(options, index + step, step) };
  }
  const option = options[index];
  if (event.shiftKey || (event.key !== 'Enter' && event.key !== 'Tab') || option === undefined || typedInFull(trigger, option)) return null;
  return { kind: 'pick', option };
}

/** The trigger under the caret, unless Escape closed the menu for it; a new trigger opens it again. */
function useOpenTrigger(source: SlashSource | undefined, text: string, caret: number) {
  const trigger = source === undefined ? null : slashTrigger(text, caret);
  const typed = trigger?.kind === 'playbook' && source?.supports?.('workflow') === false ? null : trigger;
  const key = typed === null ? null : `${typed.kind}:${typed.kind === 'playbook' ? typed.from : 0}`;
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (key === null && dismissed !== null) setDismissed(null);
  return { trigger: key !== null && key !== dismissed ? typed : null, dismiss: () => key !== null && setDismissed(key) };
}

/** The box as a combobox while the menu is open, naming the row reached. */
const comboboxAria = (ids: ReturnType<typeof useMenuIds>, index: number) =>
  ({ role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': true, 'aria-controls': ids.listbox, ...(index >= 0 ? { 'aria-activedescendant': ids.option(index) } : {}) }) as const;

/**
 * The `/` menu's state for the box's text and caret: open on a command being typed at the very start, or on a playbook
 * being picked after `/workflow `, until Escape closes it for that trigger. A command Lead's reply makes unusable is
 * listed with its reason and skipped by the arrow keys.
 */
export function useSlashMenu(source: SlashSource | undefined, text: string, caret: number, running: boolean) {
  const { trigger, dismiss } = useOpenTrigger(source, text, caret);
  const playbooks = source?.playbooks ?? null;
  const options = optionsOf(trigger, playbooks, running, source?.supports);
  // the list as the keys see it: a new one (other rows, or a row enabled or disabled) starts on its first usable row
  const list = trigger === null ? '' : `${trigger.kind}:${trigger.query}:${running}:${options.length}`;
  const [active, setActive] = useState<{ readonly of: string; readonly index: number }>({ of: '', index: 0 });
  const index = active.of === list ? active.index : enabledFrom(options, 0, 1);
  const ids = useMenuIds();
  return {
    trigger,
    options,
    index,
    ids,
    loading: trigger?.kind === 'playbook' && playbooks === null,
    setIndex: (next: number) => setActive({ of: list, index: next }),
    dismiss,
    /** The menu's keys while it is open (see `menuAction`); answers whether it took the key. */
    onKey(event: KeyboardEvent, pick: (option: Option) => void): boolean {
      if (trigger === null || event.altKey || event.ctrlKey || event.metaKey) return false;
      const action = menuAction(event, trigger, options, index);
      if (action === null) return false;
      event.preventDefault();
      if (action.kind === 'close') dismiss();
      else if (action.kind === 'move') setActive({ of: list, index: action.index });
      else pick(action.option);
      return true;
    },
    aria: trigger === null ? null : comboboxAria(ids, index),
  };
}

type SlashMenu = ReturnType<typeof useSlashMenu>;
export type SlashOption = Option;

function useMenuIds() {
  const base = useId();
  return useMemo(() => ({ listbox: `${base}-commands`, option: (index: number) => `${base}-command-${index}` }), [base]);
}

const COMMAND_ICONS: Readonly<Record<SlashCommandName, IconName>> = {
  workflow: 'workflow', abtest: 'flask-conical', btw: 'message-circle-question', status: 'activity', usage: 'gauge', compact: 'minimize-2', preview: 'monitor-play', new: 'plus',
};

interface SlashCommandMenuProps {
  readonly menu: SlashMenu;
  /** The text box it hangs from: it keeps the focus, and a click in it never closes the menu. */
  readonly anchor: RefObject<HTMLTextAreaElement | null>;
  readonly onPick: (option: Option) => void;
  /** From the playbooks back to the commands. */
  readonly onBack: () => void;
}

/**
 * The `/` menu over the message box: the commands, or, after `/workflow `, the thinking playbooks it can run. The box
 * keeps the focus and drives the list (`aria-activedescendant`), so the list is a plain listbox, not a second focus stop.
 */
export function SlashCommandMenu({ menu, anchor, onPick, onBack }: SlashCommandMenuProps) {
  const { trigger } = menu;
  return (
    <Popover open={trigger !== null} onOpenChange={(next) => !next && menu.dismiss()}>
      <PopoverAnchor virtualRef={anchor as RefObject<HTMLTextAreaElement>} />
      {trigger !== null && (
        <PopoverContent
          side="top"
          align="start"
          className="flex w-[min(28rem,calc(100vw-1.5rem))] flex-col p-0"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            // a click in the text box moves its caret, which opens or closes the menu by itself
            if (event.target instanceof Node && anchor.current?.contains(event.target)) event.preventDefault();
          }}
        >
          {trigger.kind === 'command' ? (
            <div className="caption flex items-center gap-1.5 border-b border-border px-3 py-2 text-muted-foreground">
              <Icon name="slash" size={14} />
              <span>Commands</span>
            </div>
          ) : (
            <div className="caption flex items-center gap-2 border-b border-border py-1 pr-1 pl-3 text-muted-foreground">
              <Badge className="font-mono">/workflow</Badge>
              <span className="min-w-0 flex-1 truncate">Pick a playbook</span>
              <Button size="sm" variant="ghost" onMouseDown={(event) => event.preventDefault()} onClick={onBack}>
                <Icon name="chevron-left" size={14} /> Commands
              </Button>
            </div>
          )}
          <MenuBody menu={menu} onPick={onPick} />
          <p className="caption hidden border-t border-border px-3 py-1.5 text-muted-foreground sm:block">↑ ↓ to move · Enter or Tab to choose · Esc to close</p>
        </PopoverContent>
      )}
    </Popover>
  );
}

function MenuBody({ menu, onPick }: { readonly menu: SlashMenu; readonly onPick: (option: Option) => void }) {
  const { trigger, options, index, ids } = menu;
  useEffect(() => {
    document.getElementById(ids.option(index))?.scrollIntoView?.({ block: 'nearest' });
  }, [ids, index]);
  if (menu.loading) {
    return (
      <div role="status" aria-busy="true" className="caption flex items-center gap-2 px-3 py-3 text-muted-foreground">
        <Spinner size={14} /> Loading playbooks…
      </div>
    );
  }
  if (options.length === 0) {
    return trigger?.kind === 'playbook' ? (
      <p role="status" className="caption flex flex-col gap-0.5 px-3 py-3 text-muted-foreground">
        <span>No playbook named <b className="font-mono">{trigger.query}</b></span>
        <span>Add one in Workflows, or press Esc.</span>
      </p>
    ) : (
      <p role="status" className="caption flex flex-col gap-0.5 px-3 py-3 text-muted-foreground">
        <span>No command <b className="font-mono">/{trigger?.query}</b></span>
        <span>Pick one of the commands, or delete the / to send it as text.</span>
      </p>
    );
  }
  return (
    <div id={ids.listbox} role="listbox" aria-label={trigger?.kind === 'playbook' ? 'Playbooks' : 'Commands'} className="max-h-72 overflow-y-auto py-1">
      {options.map((option, at) => {
        const disabled = option.kind === 'command' && option.disabled !== null;
        return (
          <div
            key={option.kind === 'command' ? option.spec.name : option.playbook.slug}
            id={ids.option(at)}
            role="option"
            aria-selected={at === index}
            aria-disabled={disabled || undefined}
            // the text box keeps the focus: a press chooses without blurring it
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => !disabled && onPick(option)}
            onMouseMove={() => !disabled && at !== index && menu.setIndex(at)}
            className={cn(
              'flex min-h-11 min-w-0 items-center gap-2.5 px-3 py-1.5 text-sm sm:min-h-9',
              disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
              at === index && 'bg-secondary text-foreground shadow-[inset_2px_0_0_var(--primary)]',
            )}
          >
            {option.kind === 'command' ? <CommandRow spec={option.spec} disabled={option.disabled} /> : <PlaybookRow playbook={option.playbook} />}
          </div>
        );
      })}
    </div>
  );
}

const Lines = ({ first, second }: { readonly first: ReactNode; readonly second: string }) => (
  <span className="flex min-w-0 flex-1 flex-col">
    <span className="flex min-w-0 items-center gap-2">{first}</span>
    <span className="caption truncate text-muted-foreground">{second}</span>
  </span>
);

function CommandRow({ spec, disabled }: { readonly spec: Spec; readonly disabled: string | null }) {
  return (
    <>
      <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground">
        <Icon name={COMMAND_ICONS[spec.name]} size={14} />
      </span>
      <Lines
        first={
          <>
            <span className="font-mono text-sm font-medium">/{spec.name}</span>
            {spec.args.length > 0 && <span className="caption truncate font-mono text-muted-foreground">{spec.args.map((arg) => `[${arg}]`).join(' ')}</span>}
          </>
        }
        second={disabled ?? spec.description}
      />
      {spec.name === 'workflow' && (
        <span className="caption flex shrink-0 items-center text-muted-foreground">
          playbooks <Icon name="chevron-right" size={14} />
        </span>
      )}
    </>
  );
}

function PlaybookRow({ playbook }: { readonly playbook: Playbook }) {
  return (
    <>
      <IconTile icon={workTypeFromSlug(playbook.slug) === 'spike' ? 'flask-conical' : 'workflow'} size="sm" />
      <Lines
        first={
          <>
            <span className="truncate font-medium">{playbook.title}</span>
            <span className="caption hidden truncate font-mono text-muted-foreground sm:inline">{playbook.slug}</span>
          </>
        }
        second={playbook.description}
      />
      <Badge>
        {playbook.steps} {playbook.steps === 1 ? 'step' : 'steps'}
      </Badge>
    </>
  );
}

/** Under the box while a command that takes arguments is typed: the command and its arguments, the one being typed lit. */
export function SlashHint({ hint }: { readonly hint: Hint }) {
  return (
    <Badge variant="outline" data-slash-hint="" className="max-w-full gap-1.5 font-mono">
      <span className="text-primary">/{hint.name}</span>
      {hint.args.map((arg) => (
        <span key={arg.name} data-state={arg.state} className={cn(arg.state === 'current' && 'font-semibold text-foreground', arg.state === 'done' && 'line-through opacity-70')}>
          [{arg.name}]
        </span>
      ))}
    </Badge>
  );
}
