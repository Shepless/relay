/**
 * What changed between two values a screen shows, as the few places that differ (docs/plans/relay-app.md, A.6). The
 * engine works the change out once and sends only it; each window puts it onto its own copy. Only the parts that
 * changed are new objects on the window's side, so a screen redraws only what changed.
 *
 * Values are plain data (what crosses as JSON). Lists are compared item by item while their items stay the same
 * ones in the same order (by `id`, `key`, `name` or `specPath`, else by place); a list whose items came, went or
 * moved is sent whole.
 */
export type PatchPath = (string | number)[];
export interface PatchOp {
  path: PatchPath;
  /** The new value at `path` (absent with `remove`). */
  value?: unknown;
  /** The key at `path` is gone. */
  remove?: true;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Who a list item is: what stays the same while it changes. */
function identity(item: unknown, index: number): unknown {
  if (isObject(item)) {
    for (const key of ['id', 'key', 'name', 'specPath', 'path']) {
      if (typeof item[key] === 'string' || typeof item[key] === 'number') {
        return `${key}:${String(item[key])}`;
      }
    }
  }
  return index;
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameValue(item, b[index]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a).filter((key) => a[key] !== undefined);
    return keys.length === Object.keys(b).filter((key) => b[key] !== undefined).length && keys.every((key) => sameValue(a[key], b[key]));
  }
  return false;
}

/** The places where `after` differs from `before`; none when they are the same. */
export function diff(before: unknown, after: unknown, path: PatchPath = [], out: PatchOp[] = []): PatchOp[] {
  if (before === after) {
    return out;
  }
  if (isObject(before) && isObject(after)) {
    for (const key of Object.keys(before)) {
      if (before[key] !== undefined && after[key] === undefined) {
        out.push({ path: [...path, key], remove: true });
      }
    }
    for (const key of Object.keys(after)) {
      if (after[key] !== undefined) {
        diff(before[key], after[key], [...path, key], out);
      }
    }
    return out;
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length && before.every((item, index) => identity(item, index) === identity(after[index], index))) {
    after.forEach((item, index) => diff(before[index], item, [...path, index], out));
    return out;
  }
  if (!sameValue(before, after)) {
    out.push({ path, value: after });
  }
  return out;
}

/** `value` with the changes put on: a new object along each changed path, the rest kept as it was. */
export function applyPatch<T>(value: T, ops: PatchOp[]): T {
  let result: unknown = value;
  for (const op of ops) {
    result = setAt(result, op.path, op);
  }
  return result as T;
}

function setAt(target: unknown, path: PatchPath, op: PatchOp): unknown {
  if (!path.length) {
    return op.remove ? undefined : op.value;
  }
  const [head, ...rest] = path;
  if (Array.isArray(target) && typeof head === 'number') {
    const copy = target.slice();
    copy[head] = setAt(copy[head], rest, op);
    return copy;
  }
  const copy: Record<string, unknown> = isObject(target) ? { ...target } : {};
  if (op.remove && !rest.length) {
    delete copy[String(head)];
  } else {
    copy[String(head)] = setAt(copy[String(head)], rest, op);
  }
  return copy;
}
