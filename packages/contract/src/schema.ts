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

/**
 * The path every nested value is checked at. A container checks its items and fields at the root, so a valid value
 * builds no path strings; only a failure has its issues moved under the container's own path by `under`.
 */
const ROOT = '$';

/** A nested check's issues moved from the root to `at` (built only once a check has failed). */
const under = (issues: readonly SchemaIssue[], at: string): SchemaIssue[] =>
  issues.map((issue) => ({ path: at + issue.path.slice(ROOT.length), message: issue.message }));

function make<T>(check: (input: unknown, path: string) => SchemaResult<T>, optional = false): Schema<T> {
  return {
    optional,
    check,
    safeParse: (input) => check(input, ROOT),
    parse(input) {
      const result = check(input, ROOT);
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

/** A value that fits one of `options`, the first that does; none fitting reports why each did not. */
export function anyOf<const O extends readonly [Schema<unknown>, ...Schema<unknown>[]]>(...options: O): Schema<Infer<O[number]>> {
  return make((input, path) => {
    const reasons: string[] = [];
    for (const option of options) {
      const result = option.check(input, path);
      if (result.ok) return result as SchemaResult<Infer<O[number]>>;
      reasons.push(...result.issues.map((issue) => issue.message));
    }
    return fail(path, reasons.join(' or '));
  });
}

/** `inner` that also holds a rule over the whole value its parts cannot state alone: `problem` answers why not, or null when it holds. */
export function refine<T>(inner: Schema<T>, problem: (value: T) => string | null): Schema<T> {
  const schema = make<T>((input, path) => {
    const result = inner.check(input, path);
    if (!result.ok) return result;
    const why = problem(result.value);
    return why === null ? result : fail(path, why);
  });
  // What a parity check walks (an object's `shape`, a union's `key` and `options`) stays readable through the rule.
  // `parseTrusted` is not carried over: it would read past the rule.
  const { shape, key, options } = inner as Partial<ObjectSchema<Shape> & Pick<DiscriminatedSchema<T>, 'key' | 'options'>>;
  return { ...schema, ...(shape === undefined ? {} : { shape }), ...(key === undefined ? {} : { key, options }) };
}

export function array<T>(item: Schema<T>): Schema<readonly T[]> {
  return make((input, path) => {
    if (!Array.isArray(input)) return fail(path, `expected array, got ${describe(input)}`);
    const values: T[] = [];
    const issues: SchemaIssue[] = [];
    for (let index = 0; index < input.length; index++) {
      const result = item.check(input[index], ROOT);
      if (result.ok) values.push(result.value);
      else issues.push(...under(result.issues, `${path}[${index}]`));
    }
    return issues.length > 0 ? { ok: false, issues } : pass(values);
  });
}

/** Sets an own property; `__proto__` alone would hit the prototype setter, so it is defined as plain data. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
  else target[key] = value;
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
      const result = value.check(element, ROOT);
      if (result.ok) setOwn(values, key, result.value);
      else issues.push(...under(result.issues, `${path}.${key}`));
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
function checkFields<S extends Shape>(
  shape: S,
  fields: readonly (readonly [string, Schema<unknown>])[],
  input: Readonly<Record<string, unknown>>,
  path: string,
): SchemaResult<ObjectOf<S>> {
  const out: Record<string, unknown> = {};
  const issues: SchemaIssue[] = [];
  for (const [key, field] of fields) {
    const result = field.check(own(input, key), ROOT);
    if (!result.ok) issues.push(...under(result.issues, `${path}.${key}`));
    else if (result.value !== undefined) setOwn(out, key, result.value);
  }
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(shape, key)) issues.push({ path: `${path}.${key}`, message: 'unknown key' });
  }
  return issues.length > 0 ? { ok: false, issues } : pass(out as ObjectOf<S>);
}

/** A strict object: every non-optional field present and valid, no other key. */
export function object<const S extends Shape>(shape: S): ObjectSchema<S> {
  const fields = Object.entries(shape);
  const schema = make<ObjectOf<S>>((input, path) =>
    isRecord(input) ? checkFields(shape, fields, input, path) : fail(path, `expected object, got ${describe(input)}`),
  );
  return { ...schema, shape };
}

type Tagged<K extends string> = Schema<unknown> & { readonly shape: { readonly [P in K]: LiteralSchema<string> } };

/** A union of objects told apart by one literal field. */
export interface DiscriminatedSchema<T> extends Schema<T> {
  /** The literal field the options are told apart by, and the options themselves: what a parity check walks. */
  readonly key: string;
  readonly options: readonly (Schema<unknown> & { readonly shape: Shape })[];
  /**
   * Reads a value from a trusted sender (another part of Relay, over IPC or the server's socket): checked in full when
   * `full`, otherwise only its tag, so a hot hop skips re-walking a payload its sender already built from the contract.
   */
  parseTrusted(input: unknown, full: boolean): T;
}

/** Objects told apart by one literal field: the option is picked by that field, so its issues are the ones reported. */
export function discriminated<K extends string, const O extends readonly [Tagged<K>, ...Tagged<K>[]]>(key: K, ...options: O): DiscriminatedSchema<Infer<O[number]>> {
  type T = Infer<O[number]>;
  const byTag = new Map<unknown, Schema<unknown>>();
  for (const option of options) {
    const tag = option.shape[key].literal;
    if (byTag.has(tag)) throw new Error(`discriminated: duplicate ${key} ${JSON.stringify(tag)}`);
    byTag.set(tag, option);
  }
  /** The option the input's tag picks, or why there is none. */
  const pick = (input: unknown, path: string): SchemaResult<Schema<unknown>> => {
    if (!isRecord(input)) return fail(path, `expected object, got ${describe(input)}`);
    const option = byTag.get(own(input, key));
    return option === undefined ? fail(`${path}.${key}`, `expected one of ${[...byTag.keys()].join(', ')}`) : pass(option);
  };
  const schema = make<T>((input, path) => {
    const picked = pick(input, path);
    if (!picked.ok) return picked;
    const result = picked.value.check(input, path);
    return result.ok ? pass(result.value as T) : result;
  });
  return {
    ...schema,
    key,
    options,
    parseTrusted(input, full) {
      if (full) return schema.parse(input);
      const picked = pick(input, ROOT);
      if (!picked.ok) throw new SchemaError(picked.issues);
      return input as T;
    },
  };
}
