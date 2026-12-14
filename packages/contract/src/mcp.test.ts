import { expect, test } from 'vitest';
import {
  MCP_AUTH_MODES, MCP_LIMITS, MCP_ROLE_SCOPES, MCP_TOOL_WARN_THRESHOLD, mcpAttachable, mcpAttachesTo, mcpCardStatus, mcpIsLarge, mcpNameProblem,
  mcpServerSchema, mcpSlugOf, mcpUrlProblem, oauthUrlProblem, resolvedMcpServer, type McpRoleScope, type McpServer, type McpSessionKind, type ResolvedMcpServer,
} from './index';

const server = (over: Partial<McpServer> = {}): McpServer => ({
  id: 'm1', name: 'Docs', slug: 'docs', transport: 'http', url: 'https://x.test/mcp', httpKind: 'http', authMode: 'none', command: null, args: [], entries: [],
  oauth: null, defaultScope: MCP_ROLE_SCOPES[0], status: 'untested', toolCount: null, toolNames: [], lastTestedAt: null, lastError: null,
  usedByProjects: 0, createdAt: 1, updatedAt: 1, ...over,
});
const oauth = (status: 'connected' | 'auth_required' | 'error'): NonNullable<McpServer['oauth']> =>
  ({ status, clientId: null, clientRegistration: null, hasClientSecret: false, scope: null, expiresAt: null, lastError: null });

test('slugs are lower-case dashes, and relay names are refused', () => {
  expect(mcpSlugOf('Context7 Docs')).toBe('context7-docs');
  expect(mcpSlugOf('Sentry (local)')).toBe('sentry-local');
  expect(mcpSlugOf(` ${'a'.repeat(31)}  b `)).toBe('a'.repeat(31));
  expect(mcpNameProblem('Context7 Docs')).toBeNull();
  for (const bad of ['', '  ', '!!!', 'relay', 'Relay-Tools', 'relay worker', 'x'.repeat(MCP_LIMITS.name + 1)]) expect(mcpNameProblem(bad), bad).not.toBeNull();
  expect(mcpNameProblem('relayer')).toBeNull();
});

test('MCP URLs: refused and accepted hosts', () => {
  const refused = [
    'file:///etc/passwd', 'ftp://example.com/x', 'https://user:pw@example.com/', 'https://example.com/#x', 'http://example.com/mcp', 'not a url',
    'http://169.254.169.254/latest', 'https://169.254.169.254/', 'https://[fe80::1]/', 'https://[::ffff:169.254.169.254]/', 'http://8.8.8.8/', `https://x.test/${'a'.repeat(MCP_LIMITS.url)}`,
  ];
  for (const url of refused) expect(mcpUrlProblem(url), url).not.toBeNull();
  const accepted = [
    'https://mcp.linear.app/sse', 'http://localhost:3000/mcp', 'http://10.0.0.5/mcp', 'http://127.0.0.1/', 'http://[::1]:8/', 'http://172.20.1.1/', 'http://192.168.1.2/',
    'http://[fd00::1]/', 'http://mcp/', 'http://box.local/', 'http://svc.internal/',
  ];
  for (const url of accepted) expect(mcpUrlProblem(url), url).toBeNull();
  expect(mcpUrlProblem('http://172.32.0.1/')).not.toBeNull();
});

test('OAuth URLs are https, or http on loopback, without userinfo', () => {
  for (const url of ['https://auth.example.com/token', 'http://localhost:9/x', 'http://127.0.0.1/x']) expect(oauthUrlProblem(url), url).toBeNull();
  for (const url of ['http://example.com/x', 'http://10.0.0.5/x', 'https://u:p@example.com/', 'file:///x', 'nope']) expect(oauthUrlProblem(url), url).not.toBeNull();
});

test('mcpAttachesTo covers every scope and session kind', () => {
  const kinds: readonly McpSessionKind[] = ['lead', 'chat', 'playbook', 'delivery'];
  const table: Record<McpRoleScope, readonly boolean[]> = { lead_and_playbooks: [true, false, true, false], all_agents: [true, true, true, true] };
  for (const scope of MCP_ROLE_SCOPES) expect(kinds.map((kind) => mcpAttachesTo(scope, kind))).toEqual(table[scope]);
});

test('card status, size and attachability derive from auth and test state', () => {
  const cases: readonly [Partial<McpServer>, ReturnType<typeof mcpCardStatus>, boolean][] = [
    [{ authMode: 'oauth', oauth: null }, 'auth_required', false],
    [{ authMode: 'oauth', oauth: oauth('auth_required'), status: 'connected' }, 'auth_required', false],
    [{ authMode: 'oauth', oauth: oauth('error') }, 'error', false],
    [{ authMode: 'oauth', oauth: oauth('connected'), status: 'connected' }, 'connected', true],
    [{ authMode: 'headers', status: 'error' }, 'error', false],
    [{ authMode: 'none', status: 'untested' }, 'untested', true],
  ];
  for (const [over, status, attachable] of cases) {
    expect(mcpCardStatus(server(over)), JSON.stringify(over)).toBe(status);
    expect(mcpAttachable(server(over))).toBe(attachable);
  }
  expect(MCP_AUTH_MODES).toContain('oauth');
  expect(mcpIsLarge(server({ toolCount: MCP_TOOL_WARN_THRESHOLD - 1 }))).toBe(false);
  expect(mcpIsLarge(server({ toolCount: MCP_TOOL_WARN_THRESHOLD }))).toBe(true);
  expect(mcpIsLarge(server())).toBe(false);
});

test('schemas accept the public and resolved shapes and refuse others', () => {
  expect(mcpServerSchema.safeParse(server()).ok).toBe(true);
  expect(mcpServerSchema.safeParse({ ...server(), authMode: 'basic' }).ok).toBe(false);
  const sse: ResolvedMcpServer = { transport: 'sse', id: 'm1', slug: 'docs', url: 'https://x.test/sse', headers: [{ name: 'A', value: 'b' }] };
  expect(resolvedMcpServer.safeParse(sse).ok).toBe(true);
  expect(resolvedMcpServer.safeParse({ transport: 'stdio', id: 'm1', slug: 'docs', command: '', args: [], env: [] }).ok).toBe(false);
});
