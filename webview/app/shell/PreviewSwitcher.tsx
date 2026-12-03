import { useCallback, useEffect, useState } from 'react';
import { Button, Select } from '../kit';

interface PreviewProject {
  id: string;
  name: string;
  url: string;
}

interface PreviewStatusPayload {
  ok: boolean;
  previewHost: string | null;
  activeProjectId: string | null;
  projects: PreviewProject[];
}

/**
 * Compact active-preview indicator & switcher for web server mode.
 * Shows which project currently owns `preview.shepless.uk` and lets the owner switch or open it in one click.
 */
export function PreviewSwitcher({ projectsVersion }: { projectsVersion: number }) {
  const [status, setStatus] = useState<PreviewStatusPayload | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/preview/status', { cache: 'no-store' });
      const data = (await res.json().catch(() => null)) as PreviewStatusPayload | null;
      if (res.ok && data?.ok) {
        setStatus(data);
      }
    } catch {
      // ignore offline error
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, projectsVersion]);

  if (!status || status.projects.length === 0) {
    return null;
  }

  const active = status.projects.find((p) => p.id === status.activeProjectId) ?? status.projects[0];
  const previewUrl = status.previewHost ? `https://${status.previewHost}/` : `/preview/${encodeURIComponent(active.id)}/`;

  const switchPreview = async (projectId: string) => {
    if (busy || projectId === active.id) {
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/preview/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
        body: JSON.stringify({ projectId }),
      });
      if (res.ok) {
        setStatus((prev) => (prev ? { ...prev, activeProjectId: projectId } : prev));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rl-preview-strip">
      <div className="k-line">
        <span className="rl-muted">Preview</span>
        <span className="k-grow" />
        <Button variant="link" size="sm" onClick={() => window.open(previewUrl, '_blank', 'noopener')}>
          Open
        </Button>
      </div>
      {status.projects.length > 1 ? (
        <Select
          label="Active preview project"
          value={active.id}
          disabled={busy}
          options={status.projects.map((p) => ({ value: p.id, label: p.name }))}
          onChange={(id) => void switchPreview(id)}
        />
      ) : (
        <span className="rl-muted" title={status.previewHost ?? active.url}>
          {active.name}
        </span>
      )}
    </div>
  );
}
