import type { McpServer } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { McpServerSheet } from './McpServerSheet';
import { MCP_PRESETS, presetAddedCount, type McpPreset } from './mcp-presets';
import { Badge } from './relay/Badge';
import { Icon, type IconName } from './relay/Icon';

import { Column, Row, Text } from './relay/Layout';
import { Sheet } from './relay/Templates';

interface Props {
  /** The host's existing MCP servers, for the per-preset "N added" counts. */
  readonly servers: readonly McpServer[];
  /** Opens the Docker / OCI registry connection form. */
  readonly onDockerRegistry: () => void;
  readonly onClose: () => void;
}

type Step = { readonly kind: 'catalog' } | { readonly kind: 'form'; readonly preset?: McpPreset };

/** The one Add connection entry point: a catalog of registries, verified MCP presets and a custom MCP server. */
export function AddConnectionSheet({ servers, onDockerRegistry, onClose }: Props) {
  const [step, setStep] = useState<Step>({ kind: 'catalog' });
  if (step.kind === 'form') {
    return <McpServerSheet server={null} {...(step.preset !== undefined && { preset: step.preset })} onBack={() => setStep({ kind: 'catalog' })} onClose={onClose} />;
  }
  return (
    <Sheet open kind="form" title="Add connection" breadcrumb="Connections" className="md:w-sheet-lg md:max-w-sheet-lg" onOpenChange={(open) => { if (!open) onClose(); }}>
      <Column gap={6} className="px-4 py-4 md:px-6">
        <Group title="Pipelines & registries" hint="Where release images are pushed.">
          <Entry
            icon="package"
            title="Docker / OCI registry"
            badge="Container registry"
            description="Docker Hub, GitHub Container Registry or a private registry. Signs in with a username and access token."
            onClick={onDockerRegistry}
          />
        </Group>
        <Group title="Popular agent tools" hint="One-click sign-in. Opens a pre-filled form you can still edit.">
          {MCP_PRESETS.map((preset) => {
            const added = presetAddedCount(preset, servers);
            return <Entry key={preset.id} monogram={preset.monogram} title={preset.name} added={added} description={preset.description} onClick={() => setStep({ kind: 'form', preset })} />;
          })}
        </Group>
        <Group title="Custom" hint="Anything else that speaks MCP.">
          <Entry icon="plus" dashed title="Custom MCP server" description="An HTTP URL with No auth, OAuth or Headers — or a local command." onClick={() => setStep({ kind: 'form' })} />
        </Group>
      </Column>
    </Sheet>
  );
}

function Group({ title, hint, children }: { readonly title: string; readonly hint: string; readonly children: ReactNode }) {
  return (
    <Column gap={2}>
      <Column gap={0}>
        <Text variant="overline">{title}</Text>
        <Text variant="small" muted>{hint}</Text>
      </Column>
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">{children}</div>
    </Column>
  );
}

interface EntryProps {
  readonly title: string;
  readonly description: string;
  readonly icon?: IconName;
  readonly monogram?: string;
  readonly badge?: string;
  readonly added?: number;
  readonly dashed?: boolean;
  readonly onClick: () => void;
}

function Entry({ title, description, icon, monogram, badge, added = 0, dashed = false, onClick }: EntryProps) {
  // icon-led entries (a registry, Custom) are the wide, chevron-trailing rows; monogram entries are the two-up grid cards
  const wide = icon !== undefined;
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-start gap-3 rounded-lg border bg-card p-3 text-left hover:bg-secondary focus-visible:outline-2 focus-visible:outline-primary ${dashed ? 'border-dashed border-input' : 'border-border'} ${wide ? 'md:col-span-2' : ''}`}
    >
      <span className="grid size-9 shrink-0 place-items-center rounded-md bg-secondary text-sm font-medium text-muted-foreground">
        {icon !== undefined ? <Icon name={icon} /> : monogram}
      </span>
      <Column gap={0} className="flex-1">
        <Row gap={2} wrap>
          <span className="label">{title}</span>
          {badge !== undefined && <Badge variant="outline">{badge}</Badge>}
          {added > 0 && <Text variant="caption" muted>{`${added} added`}</Text>}
        </Row>
        <Text variant="small" muted>{description}</Text>
      </Column>
      {wide && <Icon name="chevron-right" className="mt-2 text-muted-foreground" />}
    </button>
  );
}
