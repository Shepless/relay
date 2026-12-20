import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const REACT_PKG = /^(react|react-dom|scheduler)$/;
const UI_PKG = /^(@radix-ui|@floating-ui)\//;
const MARKDOWN_PKG = /^(react-markdown|remark-|rehype-|micromark|mdast-|hast-|unified$|vfile|parse5$|entities$|property-information$)/;

function packageOf(id: string): string | undefined {
  const normalized = id.replaceAll('\\', '/');
  const marker = '/node_modules/';
  const index = normalized.lastIndexOf(marker);
  if (index === -1) return undefined;
  const rest = normalized.slice(index + marker.length).split('?')[0] ?? '';
  const parts = rest.split('/');
  if (!parts[0]) return undefined;
  return parts[0].startsWith('@') ? (parts[1] ? `${parts[0]}/${parts[1]}` : undefined) : parts[0];
}

function vendorGroup(pkg: string): 'react' | 'ui' | 'markdown' | undefined {
  if (REACT_PKG.test(pkg)) return 'react';
  if (UI_PKG.test(pkg)) return 'ui';
  if (MARKDOWN_PKG.test(pkg)) return 'markdown';
  return undefined;
}

/** True only when `id` is statically reachable from an entry module, so lazy-only packages never get pulled eager. */
function isStaticallyReachableFromEntry(id: string, getModuleInfo: (moduleId: string) => { isEntry: boolean; importers: readonly string[] } | null): boolean {
  const visited = new Set<string>([id]);
  const stack = [id];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const info = getModuleInfo(current);
    if (!info) continue;
    if (info.isEntry) return true;
    for (const importer of info.importers) {
      if (!visited.has(importer)) {
        visited.add(importer);
        stack.push(importer);
      }
    }
  }
  return false;
}

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  logLevel: 'warn',
  plugins: [tailwindcss()],
  build: {
    outDir: fileURLToPath(new URL('../../dist/web', import.meta.url)),
    emptyOutDir: true,
    rollupOptions: {
      // Radix marks its modules "use client" for React Server Components; this app is client-only, so the directive means nothing here.
      onwarn: (warning, warn) => (warning.code === 'MODULE_LEVEL_DIRECTIVE' ? undefined : warn(warning)),
      output: {
        manualChunks(id, { getModuleInfo }) {
          const pkg = packageOf(id);
          if (!pkg) return undefined;
          const group = vendorGroup(pkg);
          if (!group) return undefined;
          // Exclude lazy-only packages (e.g. @radix-ui/react-dropdown-menu, hast-util-to-html).
          return isStaticallyReachableFromEntry(id, getModuleInfo) ? group : undefined;
        },
      },
    },
  },
});
