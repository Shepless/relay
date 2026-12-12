import { isImageRecordPath, recordUrlOf } from '@relay-v3/contract';
import { useState } from 'react';
import type { ProjectFile } from './files-grouping';
import { Icon, type IconName } from './relay/Icon';
import { IconTile } from './relay/Panel';

const ARCHIVE = /\.(?:zip|tgz|tar|gz|7z)$/i;

function iconOf(file: Pick<ProjectFile, 'kind' | 'name'>): IconName {
  switch (file.kind) {
    case 'doc': return 'file-text';
    case 'report': return 'clipboard-list';
    case 'design': return 'palette';
    case 'screenshot': return 'image';
    case 'upload': return ARCHIVE.test(file.name) ? 'file-archive' : 'paperclip';
  }
}

interface FileThumbProps {
  readonly projectId: string;
  readonly file: Pick<ProjectFile, 'path' | 'kind' | 'name' | 'mtimeMs'>;
  /** A picker's 24px thumbnail beside a bare glyph, not a list row's 36px one on a tile. */
  readonly compact?: boolean;
}

/** A file's thumbnail (a picture, read lazily) or, for any other file or a picture that will not load, its kind's glyph. */
export function FileThumb({ projectId, file, compact = false }: FileThumbProps) {
  const src = recordUrlOf(projectId, file.path);
  const version = `${src}@${file.mtimeMs}`;
  const [brokenFor, setBrokenFor] = useState<string | null>(null);
  if (!isImageRecordPath(file.path) || brokenFor === version) {
    return compact ? <Icon name={iconOf(file)} size={14} className="shrink-0 text-muted-foreground" /> : <IconTile icon={iconOf(file)} />;
  }
  return <img src={src} alt="" loading="lazy" decoding="async" onError={() => setBrokenFor(version)} className={compact ? 'size-6 shrink-0 rounded-sm bg-secondary object-cover' : 'size-9 shrink-0 rounded-md bg-secondary object-cover'} />;
}
