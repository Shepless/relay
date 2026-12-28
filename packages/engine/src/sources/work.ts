// The source-agnostic Work service: it resolves the backlog the project is bound to and speaks only the shared contract,
// so nothing above it knows which source answers. An edit is refused unless the source declares it can edit.
import type { Brief, Detail, Fault, Key, WorkCapabilities, WorkPage, WorkResult, WorkSourceAdapter } from '@relay-v3/contract';
import type { ProjectIntegrationsStore } from '../integrations/registry';

/** Builds the adapter for one integration key; a source with no factory here is not available yet. */
type WorkSourceFactories = Readonly<Record<string, () => WorkSourceAdapter>>;

const unsupported = (message: string): WorkResult<never> => ({ ok: false, fault: { code: 'unsupported', message } satisfies Fault });

export class WorkService {
  constructor(
    private readonly bindings: Pick<ProjectIntegrationsStore, 'areaBinding'>,
    private readonly factories: WorkSourceFactories,
  ) {}

  /** What the bound source can do, or why it cannot be used. */
  capabilities(): WorkResult<WorkCapabilities> {
    const source = this.source();
    return source.ok ? { ok: true, value: source.value.capabilities } : source;
  }

  async list(input: { readonly cursor: string | null; readonly limit: number }): Promise<WorkResult<WorkPage>> {
    const source = this.source();
    return source.ok ? source.value.list(input) : source;
  }

  async read(key: Key): Promise<WorkResult<Detail>> {
    const source = this.source();
    return source.ok ? source.value.read(key) : source;
  }

  async edit(key: Key, brief: Brief): Promise<WorkResult<Detail>> {
    const source = this.source();
    if (!source.ok) return source;
    const { capabilities, edit } = source.value;
    if (!capabilities.edit || !edit) return unsupported('This backlog is read-only here. Make the change where it lives.');
    return edit.call(source.value, key, brief);
  }

  async create(draft: { readonly title: string; readonly body: string }): Promise<WorkResult<Detail>> {
    const source = this.source();
    if (!source.ok) return source;
    const { capabilities, create } = source.value;
    if (!capabilities.edit || !create) return unsupported('This backlog is read-only here. Add the item where it lives.');
    return create.call(source.value, draft);
  }

  private source(): WorkResult<WorkSourceAdapter> {
    const binding = this.bindings.areaBinding('work');
    if (binding.problem) return unsupported(binding.problem);
    const factory = this.factories[binding.integrationKey];
    return factory ? { ok: true, value: factory() } : unsupported(`${binding.integrationKey} is not connected to Work yet.`);
  }
}
