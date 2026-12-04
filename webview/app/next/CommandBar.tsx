import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../ui';

/** Something the command bar can do: its words, where it belongs, and what it does. */
export interface Command {
  label: string;
  hint: string;
  icon: string;
  group?: string;
  run(): void;
}

/** The commands whose words hold every word typed, the first ones first. */
export function matchCommands(commands: Command[], query: string): Command[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return commands.filter((command) => words.every((word) => `${command.label} ${command.hint}`.toLowerCase().includes(word))).slice(0, 12);
}

const GROUP_ORDER = ['Go to', 'Slices', 'Chats', 'Actions'] as const;

function groupOf(command: Command): string {
  if (command.group) {
    return command.group;
  }
  if (command.icon === 'package' || command.label.startsWith('Slice ')) {
    return 'Slices';
  }
  if (command.icon === 'comment' || command.label.startsWith('Chat: ')) {
    return 'Chats';
  }
  if (command.hint === 'Go to' || command.hint === 'Section') {
    return 'Go to';
  }
  return 'Actions';
}

function groupSorted(commands: Command[]): Command[] {
  const rank = (name: string) => {
    const idx = (GROUP_ORDER as readonly string[]).indexOf(name);
    return idx >= 0 ? idx : GROUP_ORDER.length;
  };
  return commands
    .map((command, pos) => ({ command, group: groupOf(command), pos }))
    .sort((a, b) => rank(a.group) - rank(b.group) || a.pos - b.pos)
    .map((item) => item.command);
}

/**
 * Relay's command bar (⌘K or Ctrl+K): type what you want and press Enter. Build the next slice, agree
 * a spec, open a chat, go to a place, start a new chat.
 */
export function CommandBar({ open, commands, onClose }: { open: boolean; commands: Command[]; onClose(): void }) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (open) {
      setQuery('');
      setIndex(0);
      requestAnimationFrame(() => input.current?.focus());
    }
  }, [open]);
  const shown = useMemo(() => groupSorted(matchCommands(commands, query)), [commands, query]);
  useEffect(() => {
    if (!open) {
      return;
    }
    const active = listRef.current?.querySelector<HTMLElement>(`[data-cmd-i="${index}"]`);
    active?.scrollIntoView?.({ block: 'nearest' });
  }, [open, index, shown.length]);
  if (!open) {
    return null;
  }
  const run = (command: Command | undefined) => {
    if (command) {
      onClose();
      command.run();
    }
  };
  return (
    <div className="cmd-wrap" role="dialog" aria-modal="true" aria-label="Command bar" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="k-pop cmd-palette">
        <div className="cmd-in">
          <Icon name="search" />
          <input
            ref={input}
            id="relay-command"
            value={query}
            placeholder="Jump to a slice, page or chat…"
            autoComplete="off"
            aria-label="What do you want to do?"
            aria-controls="relay-command-list"
            aria-activedescendant={shown[index] ? `relay-cmd-${index}` : undefined}
            onChange={(event) => (setQuery(event.target.value), setIndex(0))}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                setIndex((current) => (shown.length ? (current + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length : 0));
              } else if (event.key === 'Enter') {
                event.preventDefault();
                run(shown[index]);
              } else if (event.key === 'Escape') {
                event.stopPropagation();
                onClose();
              }
            }}
          />
        </div>
        <ul id="relay-command-list" ref={listRef} role="listbox" aria-label="Commands">
          {shown.map((command, position) => {
            const group = groupOf(command);
            const prevGroup = position > 0 ? groupOf(shown[position - 1]) : null;
            return (
              <li key={`${position}:${command.hint}:${command.label}`} role="presentation">
                {group !== prevGroup ? (
                  <div className="cmd-group" aria-hidden="true">
                    {group}
                  </div>
                ) : null}
                <button
                  id={`relay-cmd-${position}`}
                  data-cmd-i={position}
                  type="button"
                  role="option"
                  aria-selected={position === index}
                  className={position === index ? 'hl' : ''}
                  onMouseEnter={() => setIndex(position)}
                  onClick={() => run(command)}
                >
                  <Icon name={command.icon} />
                  <span className="cmd-name">{command.label}</span>
                  {command.hint ? <span className="cmd-hint">{command.hint}</span> : null}
                </button>
              </li>
            );
          })}
          {!shown.length ? <li className="cmd-none">Nothing matches.</li> : null}
        </ul>
        <div className="cmd-foot">
          <span>↑↓ move</span>
          <span>Enter open</span>
          <span>Esc close</span>
        </div>
      </div>
    </div>
  );
}
