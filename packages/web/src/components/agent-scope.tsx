import type { SessionId } from '@relay-v3/contract';
import { createContext, useContext, type ReactNode } from 'react';
import { useTransport } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { enqueueLeadDraftHandoff } from './lead-draft-handoff';

type AgentScope = { readonly projectId: string } & (
  | { readonly kind: 'project' }
  | {
      readonly kind: 'workspace';
      readonly sessionId: SessionId;
      readonly targetPath: string | undefined;
      readonly draftToAgent: (text: string) => void;
    }
);

const Scope = createContext<(AgentScope & { socket: RelaySocket }) | null>(null);

export function AgentScopeProvider({ children, ...scope }: AgentScope & { readonly children: ReactNode }) {
  const socket = useTransport();
  return <Scope.Provider value={{ ...scope, socket }}>{children}</Scope.Provider>;
}

/** Standalone screens supply their project. Standalone senders also supply their transport. */
export function useAgentScope(fallbackProjectId?: string, fallbackSocket?: RelaySocket) {
  const scope = useContext(Scope);
  const socket = scope?.socket ?? fallbackSocket;
  const workspace = scope?.kind === 'workspace' ? scope : undefined;
  const projectId = workspace?.projectId ?? fallbackProjectId ?? scope?.projectId;
  const sessionId = workspace?.sessionId;
  const agentLabel = workspace ? 'Agent' : 'Lead';
  return {
    kind: scope?.kind ?? 'project',
    projectId,
    sessionId,
    targetPath: workspace?.targetPath,
    agentLabel,
    recipient: agentLabel === 'Agent' ? 'agent' : agentLabel,
    draftToAgent(text: string) {
      if (workspace) workspace.draftToAgent(text);
      else if (projectId) enqueueLeadDraftHandoff(projectId, text);
    },
    async sendToAgent(text: string) {
      if (!socket || !projectId) throw new Error('Sending needs a connected project');
      const recipient = sessionId ?? (await socket.call('chat.open', { kind: 'lead' }, projectId)).sessionId;
      await socket.call('chat.send', { kind: 'message', sessionId: recipient, text }, projectId);
    },
  };
}
