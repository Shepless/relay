// The source-agnostic Work service: it resolves the backlog the project is bound to and speaks only the shared contract,
// so nothing above it knows which source answers. An edit is refused unless the source declares it can edit.
import type { Brief, Detail, Key, WorkCapabilities, WorkPage, WorkResult, WorkSourceAdapter } from '@relay-v3/contract';
import type { ProjectIntegrationsStore } from '../integrations/registry';

/** Builds the adapter for one integration key; a source with no factory here is not available yet. */
type WorkSourceFactories = Readonly<Record<string, () => WorkSourceAdapter>>;

const unsupported = (message: string): WorkResult<never> => ({ ok: false, fault: { code: 'unsupported', message } });

const foreignItem = (): WorkResult<never> => ({ ok: false, fault: { code: 'not_found', message: 'That item is not in this backlog.' } });

function writeMethod<K extends 'edit' | 'create'>(source: WorkSourceAdapter, operation: K) {
  return source.capabilities.edit ? source[operation] : undefined;
}

async function readItem(source: WorkSourceAdapter, key: Key): Promise<WorkResult<Detail>> {
  const result = await source.read(key);
  if (!result.ok) return result;
  const actual = result.value.row.key;
  return actual.source === key.source && actual.namespace === key.namespace && actual.remoteId === key.remoteId
    ? result : foreignItem();
}

export class WorkService {
  constructor(
    private readonly bindings: Pick<ProjectIntegrationsStore, 'areaBinding'>,
    private readonly factories: WorkSourceFactories,
  ) {}

  /** What the bound source can do, or why it cannot be used. */
  capabilities(): WorkResult<WorkCapabilities> {
    const source = this.source();
    return source.ok ? { ok: true, value: { edit: !!writeMethod(source.value, 'edit') } } : source;
  }

  async list(input: { readonly cursor: string | null; readonly limit: number }): Promise<WorkResult<WorkPage>> {
    const source = this.source();
    return source.ok ? source.value.list(input) : source;
  }

  async read(key: Key): Promise<WorkResult<Detail>> {
    const source = this.source(key);
    return source.ok ? readItem(source.value, key) : source;
  }

  async edit(key: Key, brief: Brief): Promise<WorkResult<Detail>> {
    const source = this.source(key);
    if (!source.ok) return source;
    const edit = writeMethod(source.value, 'edit');
    if (!edit) return unsupported('This backlog is read-only here. Make the change where it lives.');
    // Without a fixed board, verify the canonical address before any mutation on the same adapter.
    if (source.value.namespace === undefined) {
      const item = await readItem(source.value, key);
      if (!item.ok) return item;
    }
    return edit.call(source.value, key, brief);
  }

  async create(draft: { readonly title: string; readonly body: string }): Promise<WorkResult<Detail>> {
    const source = this.source();
    if (!source.ok) return source;
    const create = writeMethod(source.value, 'create');
    if (!create) return unsupported('This backlog is read-only here. Add the item where it lives.');
    return create.call(source.value, draft);
  }

  private source(key?: Key): WorkResult<WorkSourceAdapter> {
    const binding = this.bindings.areaBinding('work');
    if (binding.problem) return unsupported(binding.problem);
    const factory = Object.hasOwn(this.factories, binding.integrationKey) && this.factories[binding.integrationKey];
    if (!factory) return unsupported(`${binding.integrationKey} is not connected to Work yet.`);
    const adapter = factory();
    if (key && adapter.namespace !== undefined && (key.source !== binding.integrationKey || key.namespace !== adapter.namespace)) {
      return foreignItem();
    }
    return { ok: true, value: adapter };
  }
}
