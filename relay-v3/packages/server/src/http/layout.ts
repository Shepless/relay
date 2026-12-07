import { join } from 'node:path';

/**
 * Where the server keeps what it owns under its home folder (the one holding `global.db`): each project's engine data
 * (`project.db`, `blobs/`, `records/`), and uploads and handover imports while they arrive.
 */
export const projectDataDir = (home: string, projectId: string): string => join(home, 'projects', projectId);
export const uploadsDir = (home: string): string => join(home, 'uploads');
export const importsDir = (home: string): string => join(home, 'imports');
