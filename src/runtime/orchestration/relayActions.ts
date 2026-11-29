/**
 * What Relay's own screens can do with the roadmap, the product and the project, offered to agents as tools.
 * Each is the action behind a button, so a chat and a button go through one rule and cannot disagree. The host
 * provides them (it knows the project and its files); without a host there are none, and the tools say so.
 */

/** How an action went: why it was refused, or what to tell the agent. */
export interface Said {
  problem: string | null;
  said?: string;
}

/** Who asks: the agent and the chat it is in, kept with whatever it changes. */
export interface Who {
  sessionId: string;
  agent: string;
  chat: string;
}

export interface MilestoneInput {
  id?: string;
  title?: string;
  purpose?: string;
  status?: 'active' | 'scoped' | 'horizon' | 'shipped';
  after?: string;
}

export interface SliceInput {
  milestone: string;
  slice?: string;
  title?: string;
  plan?: string;
  depends?: string[];
  lanes?: string[];
  after?: string;
  /** Front matter Relay writes on a new slice's plan (`follows`, `reverts`, `restore-data`): never an agent's. */
  meta?: Record<string, string>;
}

export interface RelayActions {
  /** One slice or one milestone in full, as text. */
  item(who: Who, input: { slice?: string; milestone?: string }): Promise<Said>;
  saveMilestone(who: Who, input: MilestoneInput): Promise<Said>;
  removeMilestone(who: Who, input: { id: string }): Promise<Said>;
  saveSlice(who: Who, input: SliceInput): Promise<Said>;
  removeSlice(who: Who, input: { slice: string }): Promise<Said>;
  build(who: Who, input: { slice: string }): Promise<Said>;
  tryAgain(who: Who, input: { slice?: string; milestone?: string }): Promise<Said>;
  mark(who: Who, input: { slice: string; as: 'done' | 'not_done'; reason: string }): Promise<Said>;
  sendBack(who: Who, input: { slice: string; changes: string }): Promise<Said>;
  product(who: Who, input: { do: 'status' | 'start' | 'stop' | 'log'; target?: string }): Promise<Said>;
  /** The product's services: list them, read one's log, or restart one (Product › Services). */
  services(who: Who, input: { do: 'list' | 'log' | 'restart'; name?: string }): Promise<Said>;
  /** The backups of the owner's data: list them, or take one now (Product › Your data). Restoring is the owner's alone. */
  backups(who: Who, input: { do: 'list' | 'now' }): Promise<Said>;
  check(who: Who, input: { slice?: string; milestone?: string }): Promise<Said>;
  git(who: Who, input: { slice?: string }): Promise<Said>;
  knowledge(who: Who, input: { refresh?: string }): Promise<Said>;
  health(who: Who): Promise<Said>;
  /** Opens a file in Relay in front of the owner: a mock-up, a page, a picture, a document. */
  show(who: Who, input: { path: string }): Promise<Said>;
}
