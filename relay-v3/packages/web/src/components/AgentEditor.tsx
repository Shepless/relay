import { TOOL_REGISTRY, type RpcOutput } from '@relay-v3/contract';
import { ChevronLeft, Plus, Trash2, X } from 'lucide-react';
import { useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { cn } from '../ui/cn';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/dropdown-menu';
import { Input } from '../ui/input';
import { Modal } from '../ui/modal';
import { Separator } from '../ui/separator';
import { Textarea } from '../ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';

/** One global agent exactly as `global.agents.read` answers it and `global.agents.change` saves it: no model, tier or effort. */
export type AgentDraft = RpcOutput<'global.agents.read'>;
type Access = 'read' | 'write';

/** Every tool an agent can be given, read once from the one registry. */
const TOOL_NAMES: readonly string[] = Object.keys(TOOL_REGISTRY).sort();
const ACCESS_OPTIONS = [{ value: 'read', label: 'Read-only' }, { value: 'write', label: 'Read & Write' }] as const;
const accessOf = (readOnly: boolean): Access => (readOnly ? 'read' : 'write');

/** Adds `item` to the list, or takes it out when it is there. */
const toggled = (list: readonly string[], item: string): string[] => (list.includes(item) ? list.filter((each) => each !== item) : [...list, item]);

const Label = ({ children, count }: { readonly children: ReactNode; readonly count?: number }) => (
  <span className="text-xs font-medium text-muted-foreground">
    {children}
    {count !== undefined && <span className="ml-1.5 font-normal opacity-70">{count}</span>}
  </span>
);

interface AgentEditorProps {
  readonly draft: AgentDraft;
  /** True while the draft is a new custom agent nothing has saved yet. */
  readonly isNew: boolean;
  readonly dirty: boolean;
  /** What is being sent for this agent, if anything; Save and Delete wait for it. */
  readonly busy: 'save' | 'delete' | null;
  readonly error: string | null;
  /** Knowledge packs this project has, by name. */
  readonly packs: readonly string[];
  readonly onChange: (draft: AgentDraft) => void;
  readonly onSave: () => void;
  readonly onDelete: () => void;
  /** Back to the list on a phone, where the list and the editor take turns. */
  readonly onBack: () => void;
}

/** One agent's role, access, tools, knowledge packs and instructions, edited as a draft until Save. */
export function AgentEditor({ draft, isNew, dirty, busy, error, packs, onChange, onSave, onDelete, onBack }: AgentEditorProps) {
  const set = (change: Partial<AgentDraft>) => onChange({ ...draft, ...change });
  const roleId = useId();
  const noRole = draft.role.trim() === '';
  return (
    <section aria-label={draft.name} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex min-h-[53px] shrink-0 items-center gap-2 border-b px-3 md:px-4">
        <Button variant="ghost" size="icon" aria-label="All agents" className="size-8 md:hidden" onClick={onBack}>
          <ChevronLeft />
        </Button>
        <h2 className="min-w-0 truncate text-base font-semibold">{draft.name}</h2>
        {draft.custom ? <Badge className="border-primary/30 bg-primary/15 text-primary">Custom</Badge> : <Badge variant="outline">Built-in</Badge>}
        <span className="flex-1" />
        {draft.custom && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="Delete agent" className="size-8 text-destructive hover:text-destructive" disabled={busy !== null} onClick={onDelete}>
                <Trash2 />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Delete agent</TooltipContent>
          </Tooltip>
        )}
        {dirty && (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span aria-hidden className="size-[7px] rounded-full bg-warning" />
            <span className="max-md:sr-only">Unsaved</span>
          </span>
        )}
        <Button size="sm" disabled={!dirty || noRole || busy !== null} onClick={onSave}>
          {busy === 'save' ? 'Saving…' : 'Save'}
        </Button>
      </header>
      {error !== null && (
        <p role="alert" className="border-b px-4 py-2 text-sm break-words text-destructive">
          {error}
        </p>
      )}
      <div className="flex min-h-0 flex-1 flex-col gap-[18px] overflow-y-auto p-4">
        <div className="flex flex-col gap-3 md:flex-row md:items-end md:gap-6">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={roleId}>
              <Label>Role</Label>
            </label>
            <Input id={roleId} value={draft.role} aria-invalid={noRole} onChange={(event) => set({ role: event.target.value })} className="font-mono md:w-[200px]" />
            {noRole && <p className="text-xs text-destructive">Give the agent a role.</p>}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label>Access</Label>
            <ButtonGroup label="Access" options={ACCESS_OPTIONS} value={accessOf(draft.readOnly)} onChange={(access) => set({ readOnly: access === 'read' })} />
          </div>
        </div>
        <ToolsField tools={draft.tools} onChange={(tools) => set({ tools })} />
        <PacksField packs={packs} chosen={draft.knowledgePacks} onChange={(knowledgePacks) => set({ knowledgePacks })} />
        <InstructionsField value={draft.instructions} autoFocus={isNew} onChange={(instructions) => set({ instructions })} />
      </div>
    </section>
  );
}

const PILL = 'inline-flex h-[26px] items-center gap-1 rounded-[13px] border px-2.5 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

/** The agent's tools as removable pills, a picker over every registry tool, and All tools to give or take every one at once. */
function ToolsField({ tools, onChange }: { readonly tools: readonly string[]; readonly onChange: (tools: string[]) => void }) {
  const given = new Set(tools);
  const all = TOOL_NAMES.every((tool) => given.has(tool));
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Label count={tools.length}>Tools</Label>
        <Button variant={all ? 'default' : 'outline'} size="sm" aria-pressed={all} className="h-6 px-2 text-xs" onClick={() => onChange(all ? [] : [...TOOL_NAMES])}>
          All tools
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {tools.map((tool) => (
          <span key={tool} className={cn(PILL, 'bg-input/30 pr-1 font-mono')}>
            {tool}
            <button type="button" aria-label={`Remove ${tool}`} className="rounded-full p-0.5 text-muted-foreground hover:text-foreground" onClick={() => onChange(tools.filter((each) => each !== tool))}>
              <X className="size-3" />
            </button>
          </span>
        ))}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className={cn(PILL, 'border-dashed text-muted-foreground hover:text-foreground')}>
              <Plus className="size-3" /> Add tool
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" collisionPadding={8} className="flex w-[280px] max-w-[calc(100vw-2rem)] flex-col gap-1 p-1.5">
            <ToolPicker given={given} onToggle={(tool) => onChange(toggled(tools, tool))} />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

/**
 * The "+ Add tool" menu's body: a filter and every registry tool as a checkable row. It mounts on open, so each opening
 * starts with an empty filter. Keys stay in the filter box, so the menu's type-to-jump never takes focus; Escape still closes.
 */
function ToolPicker({ given, onToggle }: { readonly given: ReadonlySet<string>; readonly onToggle: (tool: string) => void }) {
  const [filter, setFilter] = useState('');
  const keepKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape') event.stopPropagation();
  };
  const needle = filter.trim().toLowerCase();
  const shown = needle === '' ? TOOL_NAMES : TOOL_NAMES.filter((tool) => tool.includes(needle));
  return (
    <>
      <Input autoFocus aria-label="Filter tools" placeholder="Filter tools" value={filter} onChange={(event) => setFilter(event.target.value)} onKeyDown={keepKeys} className="h-8 shrink-0" />
      <ul className="max-h-64 overflow-y-auto">
        {shown.map((tool) => {
          const on = given.has(tool);
          return (
            <li key={tool}>
              <button type="button" role="checkbox" aria-checked={on} className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left font-mono text-xs hover:bg-accent" onClick={() => onToggle(tool)}>
                <span aria-hidden className={cn('flex size-3.5 items-center justify-center rounded-[4px] border', on && 'border-primary bg-primary text-primary-foreground')}>{on && '✓'}</span>
                {tool}
              </button>
            </li>
          );
        })}
        {shown.length === 0 && <li className="px-2 py-1.5 text-xs text-muted-foreground">No tool matches.</li>}
      </ul>
    </>
  );
}

/** Every pack this project has, plus any the agent already carries, as toggle pills. */
function PacksField({ packs, chosen, onChange }: { readonly packs: readonly string[]; readonly chosen: readonly string[]; readonly onChange: (packs: string[]) => void }) {
  const options = [...packs, ...chosen.filter((pack) => !packs.includes(pack))];
  return (
    <div className="flex flex-col gap-2">
      <Label count={chosen.length}>Knowledge packs</Label>
      {options.length === 0 ? (
        <p className="text-xs text-muted-foreground">No knowledge packs to give.</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {options.map((pack) => {
            const on = chosen.includes(pack);
            return (
              <button key={pack} type="button" aria-pressed={on} className={cn(PILL, on ? 'border-primary/55 bg-primary/16 text-foreground' : 'text-muted-foreground hover:text-foreground')} onClick={() => onChange(toggled(chosen, pack))}>
                {pack}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

const countWords = (text: string): number => text.split(/\s+/).filter((word) => word !== '').length;

/** The agent's Markdown instructions, filling the rest of the pane, with a word and character count under them. */
function InstructionsField({ value, autoFocus, onChange }: { readonly value: string; readonly autoFocus: boolean; readonly onChange: (value: string) => void }) {
  const id = useId();
  return (
    <div className="flex min-h-[240px] flex-1 flex-col gap-1.5">
      <label htmlFor={id}>
        <Label>Instructions</Label>
      </label>
      <div className="flex min-h-0 flex-1 flex-col">
        <Textarea
          id={id}
          value={value}
          autoFocus={autoFocus}
          placeholder="What this agent is told, in Markdown."
          onChange={(event) => onChange(event.target.value)}
          className="field-sizing-fixed min-h-[240px] flex-1 resize-none rounded-b-none font-mono leading-[1.6] md:text-[13px]"
        />
        <p className="rounded-b-md border border-t-0 border-input px-3 py-1 text-right text-[11px] text-muted-foreground">
          {countWords(value)} words · {value.length} chars
        </p>
      </div>
    </div>
  );
}

// ── Modals ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** What the New agent modal gives: a name nothing uses yet, its role, and whether it may write. */
export type NewAgent = Pick<AgentDraft, 'name' | 'role' | 'readOnly'>;

interface NewAgentModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Every agent name already taken. */
  readonly taken: readonly string[];
  readonly onCreate: (agent: NewAgent) => void;
}

/** Names a new custom agent and sets its role and access; nothing is sent until the editor saves it. */
export function NewAgentModal({ open, onOpenChange, taken, onCreate }: NewAgentModalProps) {
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="New agent" description="A custom agent: its name, role and access.">
      {open && <NewAgentForm taken={taken} onCreate={onCreate} onCancel={() => onOpenChange(false)} />}
    </Modal>
  );
}

function NewAgentForm({ taken, onCreate, onCancel }: Pick<NewAgentModalProps, 'taken' | 'onCreate'> & { readonly onCancel: () => void }) {
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [access, setAccess] = useState<Access>('read');
  const [tried, setTried] = useState(false);
  const nameId = useId();
  const roleId = useId();
  const trimmed = name.trim();
  const problem = trimmed === '' ? 'Give the agent a name.' : taken.some((each) => each.toLowerCase() === trimmed.toLowerCase()) ? `An agent called ${trimmed} already exists.` : null;
  const create = () => {
    setTried(true);
    if (problem === null) onCreate({ name: trimmed, role: role.trim() === '' ? trimmed : role.trim(), readOnly: access === 'read' });
  };
  const showProblem = problem !== null && (tried || trimmed !== '');
  return (
    <form className="mx-auto flex w-full max-w-[420px] flex-col gap-4 p-4" onSubmit={(event) => (event.preventDefault(), create())}>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={nameId}><Label>Name</Label></label>
        <Input id={nameId} autoFocus value={name} aria-invalid={showProblem} onChange={(event) => setName(event.target.value)} />
        {showProblem && <p className="text-xs text-destructive">{problem}</p>}
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={roleId}><Label>Role</Label></label>
        <Input id={roleId} value={role} onChange={(event) => setRole(event.target.value)} className="font-mono" />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label>Access</Label>
        <ButtonGroup label="Access" options={ACCESS_OPTIONS} value={access} onChange={setAccess} />
      </div>
      <Separator />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>Cancel</Button>
        <Button type="submit" size="sm">Create</Button>
      </div>
    </form>
  );
}

interface ConfirmModalProps {
  readonly open: boolean;
  readonly title: string;
  readonly message: string;
  readonly action: string;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

/** Asks before a change that loses something (deleting an agent, dropping unsaved edits); Cancel has the focus first. */
export function ConfirmModal({ open, title, message, action, onConfirm, onCancel }: ConfirmModalProps) {
  return (
    <Modal open={open} onOpenChange={(next) => !next && onCancel()} title={title} description={message}>
      <div role="alertdialog" aria-label={title} className="mx-auto flex w-full max-w-[420px] flex-col gap-4 p-4">
        <p className="text-sm">{message}</p>
        <div className="flex justify-end gap-2">
          <Button autoFocus variant="outline" size="sm" onClick={onCancel}>Cancel</Button>
          <Button variant="destructive" size="sm" onClick={onConfirm}>{action}</Button>
        </div>
      </div>
    </Modal>
  );
}
