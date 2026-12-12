import fsSync from 'node:fs';
import pathSync from 'node:path';
import { DEFAULT_PROJECT, TASKS_DIR, KNOWLEDGE_DIR, DATA_DIR } from './config.js';
import { resolveUnder, PathValidationError, withFileLock } from './fs.js';
import { indexProjectDelete } from './storage/metadata-index.js';
import { noteProjectRemoved } from './search/fts-indexer.js';
import type { ProjectStatus, ProjectType } from './workflow.js';
import type { CodegraphConfig } from './code/codegraph-source.js';

/**
 * Strict contract for NEW project ids (AUD-03): safe charset, no separators,
 * no leading dash/dot. Existing projects with other names remain readable —
 * resolveUnder() blocks traversal regardless of charset.
 */
export const PROJECT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function isValidProjectId(id: string): boolean {
  return PROJECT_ID_RE.test(id);
}


export type ProjectInfo = {
  id: string;
  isDefault: boolean;
  isCurrent: boolean;
  paths: { tasks: string; knowledge: string };
  hasTasks: boolean;
  hasKnowledge: boolean;
  taskCount: number;
  knowledgeCount: number;
  description?: string;
  createdAt?: string;
};

export type ProjectDetail = ProjectInfo & {
  taskStats: {
    total: number;
    byStatus: Record<string, number>;
    byPriority: Record<string, number>;
    recent: Array<{ id: string; title: string; status: string; updatedAt: string }>;
  };
  knowledgeStats: {
    total: number;
    byType: Record<string, number>;
    recent: Array<{ id: string; title: string; updatedAt: string }>;
  };
  metadata?: ProjectMetadata;
};

export type ProjectRole = 'viewer' | 'editor' | 'admin';
export type ProjectMembers = Record<string, ProjectRole>;

export interface ProjectTheme {
  id: string;
  name: string;
  theme: Record<string, unknown>;
  updatedAt: string;
  updatedBy?: string;
}

export interface ProjectMetadata {
  description?: string;
  createdAt: string;
  updatedAt: string;
  statuses?: ProjectStatus[];
  types?: ProjectType[];
  transitions?: Record<string, string[]>;
  closeStatus?: string;
  initialStatuses?: string[];
  agents?: string[];
  /** U-03: closing a task requires evidence. */
  requireEvidence?: boolean;
  /** T-02: user id → project role. Absent = legacy/public project. */
  members?: ProjectMembers;
  /** UI-33b: team themes visible to every project member. */
  themes?: ProjectTheme[];
  /** `code` collection source: the project's codegraph database. */
  codegraph?: CodegraphConfig;
}


export async function listProjects(getCurrent: () => string): Promise<{ current: string; default: string; count: number; projects: ProjectInfo[] }> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');

  async function listDirs(base: string): Promise<string[]> {
    try {
      const entries = await fs.readdir(base, { withFileTypes: true } as any);
      return entries.filter((e: any) => e.isDirectory()).map((e: any) => e.name);
    } catch {
      return [];
    }
  }

  async function countFiles(dir: string, exts: string[]): Promise<number> {
    try {
      const files = await fs.readdir(dir);
      return files.filter(f => exts.some(e => f.endsWith(e))).length;
    } catch {
      return 0;
    }
  }

  const fromTasks = await listDirs(TASKS_DIR);
  const fromKnowledge = await listDirs(KNOWLEDGE_DIR);
  const set = new Set<string>([...fromTasks, ...fromKnowledge]);
  if (set.size === 0) set.add(DEFAULT_PROJECT);
  const cur = getCurrent();
  const projects: ProjectInfo[] = [];

  for (const id of Array.from(set).sort()) {
    const taskDir = resolveUnder(TASKS_DIR, id);
    const knowledgeDir = resolveUnder(KNOWLEDGE_DIR, id);

    // Read metadata if exists
    let description: string | undefined;
    let createdAt: string | undefined;
    try {
      const meta = await readProjectMetadata(id);
      description = meta?.description;
      createdAt = meta?.createdAt;
    } catch {}

    projects.push({
      id,
      isDefault: id === DEFAULT_PROJECT,
      isCurrent: id === cur,
      paths: { tasks: taskDir, knowledge: knowledgeDir },
      hasTasks: fromTasks.includes(id),
      hasKnowledge: fromKnowledge.includes(id),
      taskCount: await countFiles(taskDir, ['.json']),
      knowledgeCount: await countFiles(knowledgeDir, ['.md', '.markdown']),
      description,
      createdAt,
    });
  }

  return { current: cur, default: DEFAULT_PROJECT, count: projects.length, projects };
}

export async function getProjectDetail(projectId: string, getCurrent: () => string): Promise<ProjectDetail | null> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const { listTasks } = await import('./storage/tasks.js');
  const { listDocs } = await import('./storage/knowledge.js');

  // Verify project exists
  const taskDir = resolveUnder(TASKS_DIR, projectId);
  const knowledgeDir = resolveUnder(KNOWLEDGE_DIR, projectId);
  const hasTasks = await dirExists(taskDir);
  const hasKnowledge = await dirExists(knowledgeDir);

  if (!hasTasks && !hasKnowledge) return null;

  // Gather stats
  const tasks = await listTasks({ project: projectId, includeArchived: false, includeTrashed: false });
  const docs = await listDocs({ project: projectId, includeArchived: false, includeTrashed: false });

  const byStatus: Record<string, number> = {};
  const byPriority: Record<string, number> = {};
  for (const t of tasks) {
    byStatus[t.status] = (byStatus[t.status] || 0) + 1;
    byPriority[t.priority] = (byPriority[t.priority] || 0) + 1;
  }

  const byType: Record<string, number> = {};
  for (const d of docs) {
    const type = (d as any).type || 'general';
    byType[type] = (byType[type] || 0) + 1;
  }

  let metadata: ProjectMetadata | undefined;
  try { metadata = await readProjectMetadata(projectId) ?? undefined; } catch {}

  return {
    id: projectId,
    isDefault: projectId === DEFAULT_PROJECT,
    isCurrent: projectId === getCurrent(),
    paths: { tasks: taskDir, knowledge: knowledgeDir },
    hasTasks,
    hasKnowledge,
    taskCount: tasks.length,
    knowledgeCount: docs.length,
    description: metadata?.description,
    createdAt: metadata?.createdAt,
    taskStats: {
      total: tasks.length,
      byStatus,
      byPriority,
      recent: tasks.slice(0, 5).map(t => ({
        id: t.id,
        title: t.title,
        status: t.status,
        updatedAt: t.updatedAt,
      })),
    },
    knowledgeStats: {
      total: docs.length,
      byType,
      recent: docs.slice(0, 5).map(d => ({
        id: d.id,
        title: d.title,
        updatedAt: d.updatedAt,
      })),
    },
    metadata,
  };
}

export async function createProject(projectId: string, description?: string): Promise<ProjectInfo> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');

  if (!isValidProjectId(projectId)) {
    throw new PathValidationError(
      `invalid project id '${projectId}' — must match ${PROJECT_ID_RE.source}`,
      projectId,
    );
  }

  const taskDir = resolveUnder(TASKS_DIR, projectId);
  const knowledgeDir = resolveUnder(KNOWLEDGE_DIR, projectId);

  await fs.mkdir(taskDir, { recursive: true });
  await fs.mkdir(knowledgeDir, { recursive: true });

  // Write metadata
  const meta: ProjectMetadata = {
    description,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await writeProjectMetadata(projectId, meta);

  return {
    id: projectId,
    isDefault: projectId === DEFAULT_PROJECT,
    isCurrent: false,
    paths: { tasks: taskDir, knowledge: knowledgeDir },
    hasTasks: false,
    hasKnowledge: false,
    taskCount: 0,
    knowledgeCount: 0,
    description,
    createdAt: meta.createdAt,
  };
}

export async function deleteProject(projectId: string, force: boolean): Promise<{ deleted: boolean; message: string }> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');

  if (projectId === DEFAULT_PROJECT) {
    return { deleted: false, message: 'Cannot delete the default project' };
  }

  const taskDir = resolveUnder(TASKS_DIR, projectId);
  const knowledgeDir = resolveUnder(KNOWLEDGE_DIR, projectId);

  // Check if project has data
  const taskFiles = await countJsonFiles(taskDir);
  const knowledgeFiles = await countJsonFiles(knowledgeDir);
  const hasData = taskFiles > 0 || knowledgeFiles > 0;

  if (hasData && !force) {
    return {
      deleted: false,
      message: `Project has data (${taskFiles} tasks, ${knowledgeFiles} knowledge entries). Use force=true to delete.`,
    };
  }

  // Delete directories — fs.rm(force) succeeds even when dirs are absent,
  // so reaching the end means the project is gone (previous "not found"
  // branch was unreachable).
  try {
    await fs.rm(taskDir, { recursive: true, force: true });
    await fs.rm(knowledgeDir, { recursive: true, force: true });

    // Clean up metadata
    const metaPath = resolveUnder(DATA_DIR, 'projects', `${projectId}.json`);
    try { await fs.unlink(metaPath); } catch {}
    indexProjectDelete(projectId);
    noteProjectRemoved(projectId);
  } catch (e: any) {
    return { deleted: false, message: `Failed to delete: ${e.message}` };
  }

  return { deleted: true, message: `Project '${projectId}' deleted` };
}

export type ProjectMetaUpdates = {
  description?: string;
  statuses?: ProjectStatus[] | null;
  types?: ProjectType[] | null;
  transitions?: Record<string, string[]> | null;
  closeStatus?: string | null;
  initialStatuses?: string[] | null;
  agents?: string[] | null;
  requireEvidence?: boolean;
  members?: ProjectMembers;
  /** UI-33b: team themes visible to every project member. */
  themes?: ProjectTheme[];
  codegraph?: CodegraphConfig | null;
};

export async function updateProjectMeta(
  projectId: string,
  updates: ProjectMetaUpdates,
): Promise<ProjectMetadata | null> {
  return withFileLock(`project-meta:${projectId}`, async () => {
    const existing = await readProjectMetadata(projectId);
    const meta: ProjectMetadata = {
      ...(existing ?? {}),
      description: updates.description ?? existing?.description,
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (updates.statuses !== undefined) {
      if (updates.statuses === null) delete meta.statuses;
      else meta.statuses = updates.statuses;
    }
    if (updates.types !== undefined) {
      if (updates.types === null) delete meta.types;
      else meta.types = updates.types;
    }
    if (updates.transitions !== undefined) {
      if (updates.transitions === null) delete meta.transitions;
      else meta.transitions = updates.transitions;
    }
    if (updates.closeStatus !== undefined) {
      if (updates.closeStatus === null) delete meta.closeStatus;
      else meta.closeStatus = updates.closeStatus;
    }
    if (updates.initialStatuses !== undefined) {
      if (updates.initialStatuses === null) delete meta.initialStatuses;
      else meta.initialStatuses = updates.initialStatuses;
    }
    if (updates.agents !== undefined) {
      if (updates.agents === null) delete meta.agents;
      else meta.agents = updates.agents;
    }
    if (updates.codegraph !== undefined) {
      if (updates.codegraph === null) delete meta.codegraph;
      else meta.codegraph = updates.codegraph;
    }
    if (updates.requireEvidence !== undefined) {
      meta.requireEvidence = updates.requireEvidence;
    }
    if (updates.members !== undefined) {
      meta.members = updates.members;
    }
    if (updates.themes !== undefined) {
      meta.themes = updates.themes;
    }
    await writeProjectMetadata(projectId, meta);
    return meta;
  });
}

// ── Internal helpers ──────────────────────────────────────

async function dirExists(p: string): Promise<boolean> {
  const fs = await import('node:fs/promises');
  try {
    const stat = await fs.stat(p);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function countJsonFiles(dir: string): Promise<number> {
  const fs = await import('node:fs/promises');
  try {
    const files = await fs.readdir(dir);
    return files.filter(f => f.endsWith('.json')).length;
  } catch {
    return 0;
  }
}

async function getProjectMetaPath(projectId: string): Promise<string> {
  const path = await import('node:path');
  const metaDir = path.join(DATA_DIR, 'projects');
  return resolveUnder(metaDir, `${projectId}.json`);
}

/**
 * Projects whose code collection is on (`metadata.codegraph.path`), sorted. Read synchronously on
 * purpose: the server instructions are built while a client connects, and this is one small JSON per
 * project. A broken or half-written file must not cost every client its instructions, so it is skipped.
 */
export function codeCollectionProjects(): string[] {
  const dir = pathSync.join(DATA_DIR, 'projects');
  let entries: string[];
  try {
    entries = fsSync.readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(fsSync.readFileSync(pathSync.join(dir, entry), 'utf8')) as { codegraph?: { path?: string } };
      if (meta.codegraph?.path) out.push(entry.slice(0, -'.json'.length));
    } catch {
      continue;
    }
  }
  return out.sort();
}

export async function readProjectMetadata(projectId: string): Promise<ProjectMetadata | null> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const metaPath = await getProjectMetaPath(projectId);
  try {
    const raw = await fs.readFile(metaPath, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * T-02 synchronous membership read for the security gate. Metadata is a small
 * JSON file; project ACL checks happen on every tool call and cannot await.
 */
export function readProjectMetadataSync(projectId: string): ProjectMetadata | null {
  const metaPath = resolveUnder(pathSync.join(DATA_DIR, 'projects'), `${projectId}.json`);
  try {
    return JSON.parse(fsSync.readFileSync(metaPath, 'utf-8')) as ProjectMetadata;
  } catch {
    return null;
  }
}

async function writeProjectMetadata(projectId: string, meta: ProjectMetadata): Promise<void> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const metaPath = await getProjectMetaPath(projectId);
  await fs.mkdir(path.dirname(metaPath), { recursive: true });
  await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf-8');
}
