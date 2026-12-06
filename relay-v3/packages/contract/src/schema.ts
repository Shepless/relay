/**
 * A small runtime schema layer: each schema checks an `unknown` value and narrows it to its type. Objects are strict
 * (an unknown key is refused), so a payload never carries more than its contract says. No dependencies.
 */

/** Where a value failed (`$.steps[2].role`) and why. */
interface SchemaIssue {
  readonly path: string;
  readonly message: string;
}

type SchemaResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly issues: readonly SchemaIssue[] };

/** Thrown by `parse` with every issue found. */
export class SchemaError extends Error {
  constructor(readonly issues: readonly SchemaIssue[]) {
    super(issues.map((issue) => `${issue.path}: ${issue.message}`).join('; '));
    this.name = 'SchemaError';
  }
}

export interface Schema<T> {
  /** True only for `optional(...)`: an object field it describes may be left out. */
  readonly optional: boolean;
  safeParse(input: unknown): SchemaResult<T>;
  parse(input: unknown): T;
  /** The check itself, at a path inside a larger value. */
  check(input: unknown, path: string): SchemaResult<T>;
}

export interface OptionalSchema<T> extends Schema<T | undefined> {
  readonly optional: true;
}

export interface LiteralSchema<T extends string | number | boolean> extends Schema<T> {
  readonly literal: T;
}

type Shape = Readonly<Record<string, Schema<unknown>>>;

export interface ObjectSchema<S extends Shape> extends Schema<ObjectOf<S>> {
  readonly shape: S;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

type OptionalKeys<S extends Shape> = { [K in keyof S]: S[K] extends OptionalSchema<unknown> ? K : never }[keyof S];

type Flatten<T> = { [K in keyof T]: T[K] } & {};

type ObjectOf<S extends Shape> = Flatten<
  { readonly [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]> } & { readonly [K in OptionalKeys<S>]?: Exclude<Infer<S[K]>, undefined> }
>;

const pass = <T>(value: T): SchemaResult<T> => ({ ok: true, value });
const fail = <T>(path: string, message: string): SchemaResult<T> => ({ ok: false, issues: [{ path, message }] });

function make<T>(check: (input: unknown, path: string) => SchemaResult<T>, optional = false): Schema<T> {
  return {
    optional,
    check,
    safeParse: (input) => check(input, '$'),
    parse(input) {
      const result = check(input, '$');
      if (!result.ok) throw new SchemaError(result.issues);
      return result.value;
    },
  };
}

const describe = (input: unknown): string => (input === null ? 'null' : Array.isArray(input) ? 'array' : typeof input);

const isRecord = (input: unknown): input is Readonly<Record<string, unknown>> =>
  typeof input === 'object' && input !== null && !Array.isArray(input);

/** A string; `min` is its shortest length (1 refuses the empty string). */
export function string(min = 0): Schema<string> {
  return make((input, path) => {
    if (typeof input !== 'string') return fail(path, `expected string, got ${describe(input)}`);
    return input.length < min ? fail(path, `expected at least ${min} characters`) : pass(input);
  });
}

/** A finite number; `integer` also refuses fractions, `min` anything below it and `max` anything above it. */
export function number(options: { readonly integer?: boolean; readonly min?: number; readonly max?: number } = {}): Schema<number> {
  return make((input, path) => {
    if (typeof input !== 'number' || !Number.isFinite(input)) return fail(path, `expected finite number, got ${describe(input)}`);
    if (options.integer === true && !Number.isInteger(input)) return fail(path, 'expected integer');
    if (options.min !== undefined && input < options.min) return fail(path, `expected at least ${options.min}`);
    return options.max !== undefined && input > options.max ? fail(path, `expected at most ${options.max}`) : pass(input);
  });
}

export function boolean(): Schema<boolean> {
  return make((input, path) => (typeof input === 'boolean' ? pass(input) : fail(path, `expected boolean, got ${describe(input)}`)));
}

export function literal<const T extends string | number | boolean>(value: T): LiteralSchema<T> {
  const schema = make<T>((input, path) => (input === value ? pass(value) : fail(path, `expected ${JSON.stringify(value)}`)));
  return { ...schema, literal: value };
}

/** One of a fixed list of strings. */
export function oneOf<const T extends readonly [string, ...string[]]>(values: T): Schema<T[number]> {
  const allowed: readonly string[] = values;
  return make((input, path) =>
    typeof input === 'string' && allowed.includes(input) ? pass(input as T[number]) : fail(path, `expected one of ${values.join(', ')}`),
  );
}

/** A string branded by a guard, such as `isId`, so the parsed value carries its brand. */
export function branded<B extends string>(name: string, guard: (value: string) => value is B): Schema<B> {
  return make((input, path) => (typeof input === 'string' && guard(input) ? pass(input) : fail(path, `expected ${name}`)));
}

export function array<T>(item: Schema<T>): Schema<readonly T[]> {
  return make((input, path) => {
    if (!Array.isArray(input)) return fail(path, `expected array, got ${describe(input)}`);
    const values: T[] = [];
    const issues: SchemaIssue[] = [];
    for (let index = 0; index < input.length; index++) {
      const result = item.check(input[index], `${path}[${index}]`);
      if (result.ok) values.push(result.value);
      else issues.push(...result.issues);
    }
    return issues.length > 0 ? { ok: false, issues } : pass(values);
  });
}

/** Sets an own property, so a key such as `__proto__` is kept as data and never reaches the prototype. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

/** The input's own value at `key` (undefined when it has none), never one inherited from `Object.prototype`. */
const own = (input: Readonly<Record<string, unknown>>, key: string): unknown => (Object.hasOwn(input, key) ? input[key] : undefined);

/** A string-keyed map whose values all match `value`. */
export function record<T>(value: Schema<T>): Schema<Readonly<Record<string, T>>> {
  return make((input, path) => {
    if (!isRecord(input)) return fail(path, `expected object, got ${describe(input)}`);
    const values: Record<string, T> = {};
    const issues: SchemaIssue[] = [];
    for (const [key, element] of Object.entries(input)) {
      const result = value.check(element, `${path}.${key}`);
      if (result.ok) setOwn(values, key, result.value);
      else issues.push(...result.issues);
    }
    return issues.length > 0 ? { ok: false, issues } : pass(values);
  });
}

/** An object field that may be left out (never one that is present as `undefined` in the output). */
export function optional<T>(inner: Schema<T>): OptionalSchema<T> {
  const check = (input: unknown, path: string): SchemaResult<T | undefined> => (input === undefined ? pass(undefined) : inner.check(input, path));
  return { ...make(check, true), optional: true };
}

export function nullable<T>(inner: Schema<T>): Schema<T | null> {
  return make<T | null>((input, path) => (input === null ? pass(null) : inner.check(input, path)));
}

/** Checks every field of the shape and refuses keys the shape does not name. */
function checkFields<S extends Shape>(shape: S, input: Readonly<Record<string, unknown>>, path: string): SchemaResult<ObjectOf<S>> {
  const out: Record<string, unknown> = {};
  const issues: SchemaIssue[] = [];
  for (const [key, field] of Object.entries(shape)) {
    const result = field.check(own(input, key), `${path}.${key}`);
    if (!result.ok) issues.push(...result.issues);
    else if (result.value !== undefined) setOwn(out, key, result.value);
  }
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(shape, key)) issues.push({ path: `${path}.${key}`, message: 'unknown key' });
  }
  return issues.length > 0 ? { ok: false, issues } : pass(out as ObjectOf<S>);
}

/** A strict object: every non-optional field present and valid, no other key. */
export function object<const S extends Shape>(shape: S): ObjectSchema<S> {
  const schema = make<ObjectOf<S>>((input, path) =>
    isRecord(input) ? checkFields(shape, input, path) : fail(path, `expected object, got ${describe(input)}`),
  );
  return { ...schema, shape };
}

type Tagged<K extends string> = Schema<unknown> & { readonly shape: { readonly [P in K]: LiteralSchema<string> } };

/** Objects told apart by one literal field: the option is picked by that field, so its issues are the ones reported. */
export function discriminated<K extends string, const O extends readonly [Tagged<K>, ...Tagged<K>[]]>(key: K, ...options: O): Schema<Infer<O[number]>> {
  const byTag = new Map<unknown, Schema<unknown>>();
  for (const option of options) {
    const tag = option.shape[key].literal;
    if (byTag.has(tag)) throw new Error(`discriminated: duplicate ${key} ${JSON.stringify(tag)}`);
    byTag.set(tag, option);
  }
  return make((input, path) => {
    if (!isRecord(input)) return fail(path, `expected object, got ${describe(input)}`);
    const option = byTag.get(own(input, key));
    if (option === undefined) return fail(`${path}.${key}`, `expected one of ${[...byTag.keys()].join(', ')}`);
    const result = option.check(input, path);
    return result.ok ? pass(result.value as Infer<O[number]>) : result;
  });
}
