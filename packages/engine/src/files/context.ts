import { renderEngineeringStandards, type EngineeringStandard } from '@relay-v3/contract';
import { EngineeringStandardsStore, OwnersStore, type SqlConnection } from '@relay-v3/storage';
import { GUIDE_INDEX } from '../guardrails/guides';

type HostStandards = { rev: number; rows: readonly EngineeringStandard[] };

// Keep repository names literal even when they contain Markdown delimiters.
function literal(value: string): string {
  const fence = '`'.repeat(1 + Math.max(0, ...Array.from(value.matchAll(/`+/g), match => match[0].length)));
  return fence === '`' ? fence + value + fence : `${fence} ${value} ${fence}`;
}

export async function readCompactContext(conn: SqlConnection, readHost: () => Promise<HostStandards>) {
  const host = await readHost();
  // Local edits can land during the host call. Take one snapshot after it resolves.
  const { project, owners } = conn.transaction(() => ({
    project: new EngineeringStandardsStore(conn, 'project').read(),
    owners: new OwnersStore(conn).read(),
  }));
  const { markdown } = renderEngineeringStandards(host.rows, project.rows);
  const jobs = owners.rows.map(({ job, paths }) => `- ${literal(job)} — ${paths.map(literal).join(', ')}`);
  const text = [
    markdown && `# Engineering standards\n\n${markdown}`,
    `# Practice guides (read when relevant)\n\n${GUIDE_INDEX}`,
    jobs.length > 0 && `# Subsystem Owner List\n\n${jobs.join('\n')}`,
  ].filter(Boolean).join('\n\n');
  return { text, revisions: { format: 1, host: host.rev, project: project.rev, owners: owners.rev } };
}
