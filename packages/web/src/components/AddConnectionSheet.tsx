import type { McpServer } from '@relay-v3/contract';
import { useState } from 'react';
import { McpServerSheet } from './McpServerSheet';
import { MCP_PRESETS, presetAddedCount, type McpPreset } from './mcp-presets';
import { BrandIcon } from './relay/BrandIcon';
import { Icon, type IconName } from './relay/Icon';
import { Column, Text } from './relay/Layout';
import { FlatGroup, FlatList, FlatListRow } from './relay/Panel';
import { Sheet } from './relay/Templates';

/** Hairline inset past the 28px leading tile (`px-4 + size-7 + gap-3` mobile, `md:px-3 + size-7 + gap-3` desktop). */
const CATALOG_DIVIDER = 'before:left-14 md:before:left-13';

interface Props {
  /** The host's existing MCP servers, for the per-preset "N added" counts. */
  readonly servers: readonly McpServer[];
  /** Opens the Docker / OCI registry connection form. */
  readonly onDockerRegistry: () => void;
  readonly onClose: () => void;
}

type Step = { readonly kind: 'catalog' } | { readonly kind: 'form'; readonly preset?: McpPreset };

/** The one Add connection entry point: a flat hairline catalog of registries, verified MCP presets and a custom MCP server. */
export function AddConnectionSheet({ servers, onDockerRegistry, onClose }: Props) {
  const [step, setStep] = useState<Step>({ kind: 'catalog' });
  if (step.kind === 'form') {
    return <McpServerSheet server={null} {...(step.preset !== undefined && { preset: step.preset })} onBack={() => setStep({ kind: 'catalog' })} onClose={onClose} />;
  }
  return (
    <Sheet open kind="form" title="Add connection" breadcrumb="Connections" onOpenChange={(open) => { if (!open) onClose(); }}>
      <Column gap={4} className="pt-2 pb-6 md:px-6">
        <FlatGroup label="Registries">
          <FlatList aria-label="Registries">
            <FlatListRow className={CATALOG_DIVIDER}>
              <Entry
                icon="package"
                title="Docker / OCI registry"
                description="Docker Hub, GHCR or private · username + access token"
                onClick={onDockerRegistry}
              />
            </FlatListRow>
          </FlatList>
        </FlatGroup>
        <FlatGroup
          label="Popular agent tools"
          actions={<Text variant="caption" muted className="hidden sm:inline">One-click sign-in, pre-filled form</Text>}
        >
          <FlatList aria-label="Popular agent tools">
            {MCP_PRESETS.map((preset) => {
              const added = presetAddedCount(preset, servers);
              return (
                <FlatListRow key={preset.id} className={CATALOG_DIVIDER}>
                  <Entry
                    monogram={preset.monogram}
                    {...(preset.id === 'github' && { brand: 'github' as const })}
                    title={preset.name}
                    added={added}
                    description={preset.description}
                    onClick={() => setStep({ kind: 'form', preset })}
                  />
                </FlatListRow>
              );
            })}
          </FlatList>
        </FlatGroup>
        <FlatGroup label="Custom">
          <FlatList aria-label="Custom">
            <FlatListRow className={CATALOG_DIVIDER}>
              <Entry
                icon="plus"
                title="Custom MCP server"
                description="HTTP URL with No auth, OAuth or Headers — or a local command."
                onClick={() => setStep({ kind: 'form' })}
              />
            </FlatListRow>
          </FlatList>
        </FlatGroup>
      </Column>
    </Sheet>
  );
}

interface EntryProps {
  readonly title: string;
  readonly description: string;
  readonly icon?: IconName;
  readonly brand?: 'github';
  readonly monogram?: string;
  readonly added?: number;
  readonly onClick: () => void;
}

function Entry({ title, description, icon, brand, monogram, added = 0, onClick }: EntryProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="touch-row flex min-h-13 w-full min-w-0 items-center gap-3 px-4 py-2 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary md:px-3"
    >
      <span className="grid size-7 shrink-0 place-items-center rounded-md bg-secondary text-xs font-semibold text-muted-foreground">
        {brand !== undefined ? <BrandIcon name={brand} size={16} /> : icon !== undefined ? <Icon name={icon} size={14} /> : monogram}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="label truncate">{title}</span>
        <span className="small truncate text-muted-foreground">{description}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
        {added > 0 && <span>{`${added} added`}</span>}
        <Icon name="chevron-right" size={14} />
      </span>
    </button>
  );
}
