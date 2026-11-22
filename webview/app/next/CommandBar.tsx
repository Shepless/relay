import { useEffect, useRef, useState } from 'react';
import { Icon } from '../ui';

/** Something the command bar can do: its words, where it belongs, and what it does. */
export interface Command {
  label: string;
  hint: string;
  icon: string;
  run(): void;
}

/** The commands whose words hold every word typed, the first ones first. */
export function matchCommands(commands: Command[], query: string): Command[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return commands.filter((command) => words.every((word) => `${command.label} ${command.hint}`.toLowerCase().includes(word))).slice(0, 12);
}

/**
 * Relay's command bar (⌘K or Ctrl+K): type what you want and press Enter. Build the next slice, agree
 * a spec, open a chat, go to a place, start a new chat.
 */
export function CommandBar({ open, commands, onClose }: { open: boolean; commands: Command[]; onClose(): void }) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) {
      setQuery('');
      setIndex(0);
      requestAnimationFrame(() => input.current?.focus());
    }
  }, [open]);
  if (!open) {
    return null;
  }
  const shown = matchCommands(commands, query);
  const run = (command: Command | undefined) => {
    if (command) {
      onClose();
      command.run();
    }
  };
  return (
    <div className="cmd-wrap" role="dialog" aria-label="Command bar" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="k-pop cmd-palette">
        <input
          ref={input}
          id="relay-command"
          value={query}
          placeholder="Build next, agree a spec, open a chat, new chat…"
          autoComplete="off"
          aria-label="What do you want to do?"
          onChange={(event) => (setQuery(event.target.value), setIndex(0))}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setIndex((current) => (shown.length ? (current + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length : 0));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              run(shown[index]);
            } else if (event.key === 'Escape') {
              onClose();
            }
          }}
        />
        <ul>
          {shown.map((command, position) => (
            <li key={`${command.hint}:${command.label}`}>
              <button type="button" className={position === index ? 'hl' : ''} onMouseEnter={() => setIndex(position)} onClick={() => run(command)}>
                <Icon name={command.icon} />
                <span className="cmd-name">{command.label}</span>
                <span className="cmd-hint">{command.hint}</span>
              </button>
            </li>
          ))}
          {!shown.length ? <li className="cmd-none">Nothing matches.</li> : null}
        </ul>
      </div>
    </div>
  );
}
