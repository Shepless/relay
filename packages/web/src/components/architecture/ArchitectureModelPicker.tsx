// Compact Architecture model selector for the Architecture PageHeader backed by `global.settings` (`architectureModel`).
import { EFFORTS, type RenderedSurface, type RpcOutput } from '@relay-v3/contract';
import { useEffect, useState } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { DEFAULT_ROUTE, useProviders } from '../lead-chat-state';
import { ModelPicker, type LeadRoute } from '../ModelPicker';
import { IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';

type Slot = RpcOutput<'global.settings.get'>['settings']['architectureModel'];

function routeOf(slot: Slot | null | undefined, fallback: Slot | null | undefined): LeadRoute {
  const effective = slot ?? fallback;
  if (!effective) return DEFAULT_ROUTE;
  return { runner: effective.runner, model: effective.model, effort: effective.effort ?? DEFAULT_ROUTE.effort };
}

export function ArchitectureModelPicker() {
  const socket = useTransport();
  const { providers, onOpenChange } = useProviders(socket);
  const [slot, setSlot] = useState<Slot | null | undefined>(undefined);
  const [fallback, setFallback] = useState<Slot | null | undefined>(undefined);
  const [saveError, setSaveError] = useState<RenderedSurface | null>(null);

  useEffect(() => {
    let alive = true;
    void socket.call('global.settings.get', {}).then(
      (res) => {
        if (!alive) return;
        setSlot(res.settings.architectureModel ?? null);
        setFallback(res.settings.leadDefault ?? null);
      },
      () => {
        if (alive) setSlot(undefined);
      },
    );
    return () => { alive = false; };
  }, [socket]);

  if (slot === undefined) return null;

  const persist = (next: NonNullable<Slot> | null) => {
    const prev = slot;
    setSlot(next);
    setSaveError(null);
    void socket.call('global.settings.set', { changes: { architectureModel: next } }).catch((err: unknown) => {
      setSlot(prev);
      setSaveError(describeSurface(err));
    });
  };

  const choose = (next: LeadRoute) => {
    if (next.runner === '' || next.model === '') return;
    const effort = EFFORTS.find((each) => each === next.effort);
    const speed = next.runner === slot?.runner && next.model === slot.model ? slot.speed : undefined;
    persist({
      runner: next.runner,
      model: next.model,
      ...(effort === undefined ? {} : { effort }),
      ...(speed === undefined ? {} : { speed }),
    });
  };

  return (
    <div className="inline-flex items-center gap-1" title="Architecture AI model (applies to all projects)">
      <ModelPicker
        providers={providers}
        route={routeOf(slot, fallback)}
        onChange={choose}
        onOpenChange={onOpenChange}
        placeholder="Default model"
      />
      {slot !== null && (
        <IconButton
          icon="rotate-ccw"
          label="Reset to default model"
          size="sm"
          onClick={() => persist(null)}
        />
      )}
      {saveError && (
        <span role="alert" title={saveError.title} className="inline-flex items-center text-destructive">
          <Icon name="triangle-alert" size={14} />
        </span>
      )}
    </div>
  );
}
