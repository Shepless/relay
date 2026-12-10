// Small readers shared by the provider modules: an error's message, and a JSON value read as an object.

export type Json = Readonly<Record<string, unknown>>;

export const asObject = (value: unknown): Json | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null);

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
