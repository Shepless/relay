declare module 'archify-repository/archify/renderers/architecture/architecture-compiler.mjs' {
  export function compileArchitecture(
    arch: unknown,
    options?: { readonly discoverFixes?: boolean; readonly alternateAxis?: boolean; readonly placementStrategy?: string },
  ): {
    readonly composition?: { readonly viewBox?: [number, number] };
    buildLayoutReport(options?: { readonly format?: string }): unknown;
  };
}

declare module 'archify-repository/archify/modules/code-analysis/lib/analysis.mjs' {
  export function loadConfig(explicit?: string | null): Record<string, unknown>;
  export function mergeConfig(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown>;
  export function extractFacts(
    root: string,
    options?: { readonly language?: string | null; readonly config?: Record<string, unknown> | null },
  ): {
    readonly adapter: string;
    readonly facts: Record<string, unknown>;
    readonly config: Record<string, unknown>;
  };
  export function buildGraph(facts: Record<string, unknown>, config: Record<string, unknown>): Record<string, unknown>;
  export function evaluateGraph(
    graph: Record<string, unknown>,
    config: Record<string, unknown>,
    facts?: Record<string, unknown> | null,
    options?: { readonly root?: string | null },
  ): Record<string, unknown>;
}
