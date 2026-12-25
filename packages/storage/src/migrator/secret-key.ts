/**
 * Whether a v2 setting or environment variable is named like a credential. It errs towards yes: what it names is left
 * out of the v3 store and reported, so the owner can enter it again.
 */
export const isSecretKey = (key: string): boolean => /token|secret|passw(or)?d|api_?key|credential|cookie|custom_headers|(private|access)_?key|_(key|pat)$/i.test(key);
