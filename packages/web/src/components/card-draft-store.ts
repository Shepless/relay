import type { AttachmentStore } from './attachments';

/** What the owner has done on one step of an `ApprovalCard` wizard so far. */
export interface StepDraft {
  readonly choice: string;
  readonly ticks: readonly string[];
  readonly text: string;
  readonly other: boolean;
}

/** In-progress state of a multi-step or single-step `ApprovalCard` wizard. */
export interface ApprovalDraft {
  readonly step: number;
  readonly picks: Readonly<Record<string, string>>;
  readonly drafts: Readonly<Record<string, StepDraft>>;
  readonly skipped: readonly string[];
}

/** In-progress state of a `ChatReleaseCard` "Not yet" hold-back form. */
export interface ReleaseNoteDraft {
  readonly asking: boolean;
  readonly note: string;
}

/** Ties interactive chat cards to socket-scoped draft and attachment stores across unmounts and chat switches. */
export interface CardDraftScope {
  readonly store: CardDraftStore;
  readonly attachments: AttachmentStore;
  readonly chatKey: string;
  readonly projectId?: string;
}

export const EMPTY_RELEASE_DRAFT: ReleaseNoteDraft = { asking: false, note: '' };
const EMPTY_RESOLVED: Readonly<Record<string, string>> = {};

/**
 * Keeps in-progress interactive chat card state across chat switches, screen navigation, and `VirtualList` unmounts.
 * Entries are removed cleanly on submit, cancel, or settle.
 */
export class CardDraftStore {
  private readonly approvals = new Map<string, ApprovalDraft>();
  private readonly gates = new Map<string, string>();
  private readonly releases = new Map<string, ReleaseNoteDraft>();
  private readonly resolvedByChat = new Map<string, Readonly<Record<string, string>>>();
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getApproval(key: string): ApprovalDraft | undefined {
    return this.approvals.get(key);
  }

  setApproval(key: string, draft: ApprovalDraft): void {
    this.approvals.set(key, draft);
    this.emit();
  }

  clearApproval(key: string): void {
    if (!this.approvals.delete(key)) return;
    this.emit();
  }

  getGateNote(key: string): string {
    return this.gates.get(key) ?? '';
  }

  setGateNote(key: string, note: string): void {
    if (note === '') {
      if (!this.gates.delete(key)) return;
    } else {
      if (this.gates.get(key) === note) return;
      this.gates.set(key, note);
    }
    this.emit();
  }

  clearGateNote(key: string): void {
    if (!this.gates.delete(key)) return;
    this.emit();
  }

  getReleaseDraft(key: string): ReleaseNoteDraft {
    return this.releases.get(key) ?? EMPTY_RELEASE_DRAFT;
  }

  setReleaseDraft(key: string, draft: ReleaseNoteDraft): void {
    if (!draft.asking && draft.note === '') {
      if (!this.releases.delete(key)) return;
    } else {
      const current = this.releases.get(key);
      if (current?.asking === draft.asking && current.note === draft.note) return;
      this.releases.set(key, draft);
    }
    this.emit();
  }

  clearReleaseDraft(key: string): void {
    if (!this.releases.delete(key)) return;
    this.emit();
  }

  getResolved(chatKey: string): Readonly<Record<string, string>> {
    return this.resolvedByChat.get(chatKey) ?? EMPTY_RESOLVED;
  }

  setResolved(chatKey: string, cardKey: string, choice: string): void {
    const current = this.resolvedByChat.get(chatKey) ?? EMPTY_RESOLVED;
    if (current[cardKey] === choice) return;
    this.resolvedByChat.set(chatKey, { ...current, [cardKey]: choice });
    this.emit();
  }

  /** Drops all resolved choices and approval wizard drafts belonging to a deleted chat. */
  clearChat(chatKey: string): void {
    let changed = this.resolvedByChat.delete(chatKey);
    const prefix = `${chatKey}:`;
    for (const key of this.approvals.keys()) {
      if (key.startsWith(prefix)) {
        this.approvals.delete(key);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
