/**
 * Z-12: deploy skills/prompts into the directories of their target agent.
 *
 * Deployment is a two-step, explicitly confirmed operation: `previewAgentDeploy` only plans and never
 * writes; `applyAgentDeploy` requires `confirm: true`, writes only under the configured target roots,
 * snapshots every touched file, and `rollbackAgentDeploy` restores that snapshot. Symlinks anywhere on
 * the path are rejected, and external-trust artifacts need a separate `allowExternal`.
 *
 * A skill artifact is either a single `content` file (`<root>/<id>/SKILL.md` for `skill-md`,
 * `<root>/<id>.md` for `markdown`) or a multi-file `files` package written under `<root>/<id>/`.
 * Executable attachments (`scripts/*` or a shebang first line) are only written with
 * `allowScripts: true`; otherwise they are reported in `skipped` and left on disk untouched.
 * Re-deploying a package removes files the new version no longer contains when `allowDelete` is
 * set, so an agent never keeps attachments from an older package revision. The server never
 * executes an attachment.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveUnder, resolveUnderPath } from '../fs.js';
import { normalizeAgentTarget } from '../agents.js';
import { isScriptAttachment } from './skill-attachments.js';
import {
  DEFAULT_FILE_MODE,
  EXECUTABLE_FILE_MODE,
  resolveSkillPackagePath,
  type SkillPackage,
} from './skill-package.js';

export type AgentDeployFormat = 'skill-md' | 'markdown';
export type AgentDeployKind = 'skill' | 'prompt';

export interface AgentTargetDeployment {
  target: string;
  /** Absolute directory this target may write into. */
  root: string;
  format: AgentDeployFormat;
}

export interface AgentDeployFile {
  /** POSIX path relative to `<root>/<id>/`. */
  path: string;
  content: string | Buffer;
  /** POSIX permission bits; defaults to 0o644, or 0o755 for scripts. */
  mode?: number;
}

export interface AgentDeployArtifact {
  id: string;
  kind: AgentDeployKind;
  target: string;
  /** Single-file payload, used when `files` is absent. */
  content?: string;
  /** Multi-file package payload (skill-md format only). */
  files?: AgentDeployFile[];
  /** Name of a stored skill package to deploy as-is (bytes, modes and all). */
  package?: string;
  trustLevel?: 'system' | 'user' | 'external';
  delete?: boolean;
}

export interface AgentDeployAction {
  action: 'create' | 'update' | 'delete';
  id: string;
  target: string;
  path: string;
  bytes: number;
  /** sha256 of the intended content (empty for delete). */
  sha256: string;
  /** POSIX mode written with the file (absent for delete). */
  mode?: number;
}

export interface AgentDeploySkip {
  id: string;
  target: string;
  /** Skill-relative path of the skipped attachment. */
  path: string;
  reason: 'script' | 'stale';
}

export interface AgentDeployPreview {
  actions: AgentDeployAction[];
  /** Attachments deliberately not written (scripts without `allowScripts`, stale files without `allowDelete`). */
  skipped: AgentDeploySkip[];
  snapshotId: string;
  token: string;
  externalIds: string[];
}

export interface AgentDeployOptions {
  homeDir?: string;
  targets?: AgentTargetDeployment[];
  allowExternal?: boolean;
  allowDelete?: boolean;
  allowScripts?: boolean;
  snapshotRoot?: string;
}

export interface AgentDeployApplied {
  actions: AgentDeployAction[];
  snapshotId: string;
}

export type AgentDeployErrorCode =
  | 'TARGET_UNKNOWN'
  | 'PATH_INVALID'
  | 'PATH_OUTSIDE_ALLOWLIST'
  | 'SYMLINK_REJECTED'
  | 'CONFIRM_REQUIRED'
  | 'EXTERNAL_NOT_ALLOWED'
  | 'DELETE_NOT_ALLOWED'
  | 'SNAPSHOT_NOT_FOUND'
  | 'ARTIFACT_INVALID';

export class AgentDeployError extends Error {
  constructor(
    readonly code: AgentDeployErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AgentDeployError';
  }
}

export function defaultAgentTargets(homeDir = process.env.HOME ?? process.env.USERPROFILE ?? ''): AgentTargetDeployment[] {
  const home = path.resolve(homeDir);
  return [
    { target: 'universal', root: path.join(home, '.agents', 'skills'), format: 'skill-md' },
    { target: 'claude', root: path.join(home, '.claude', 'skills'), format: 'skill-md' },
    { target: 'opencode', root: path.join(home, '.config', 'opencode', 'skills'), format: 'skill-md' },
  ];
}

const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

/** Deploy payload of a stored package: every file as bytes, with its recorded mode. */
export function deployFilesFromPackage(pkg: SkillPackage): AgentDeployFile[] {
  return pkg.files.map((file) => ({
    path: file.path,
    content: fs.readFileSync(resolveSkillPackagePath(pkg.root, file.path)),
    mode: file.mode,
  }));
}

function snapshotsRoot(options: AgentDeployOptions): string {
  const home = path.resolve(options.homeDir ?? process.env.HOME ?? process.env.USERPROFILE ?? '');
  return options.snapshotRoot ?? path.join(home, '.mcp-task-knowledge', 'deploy-snapshots');
}

function targetsFor(options: AgentDeployOptions): AgentTargetDeployment[] {
  return options.targets ?? defaultAgentTargets(options.homeDir);
}

function targetFor(target: string, options: AgentDeployOptions): AgentTargetDeployment {
  const normalized = normalizeAgentTarget(target);
  const found = targetsFor(options).find((entry) => entry.target === normalized);
  if (!found) throw new AgentDeployError('TARGET_UNKNOWN', `unknown deploy target: ${target}`);
  return found;
}

function assertArtifactId(id: string): void {
  if (!SAFE_ID.test(id)) {
    throw new AgentDeployError('ARTIFACT_INVALID', `invalid artifact id: ${id}`);
  }
}

function singleFilePath(artifact: AgentDeployArtifact, deployment: AgentTargetDeployment): string {
  const file = artifact.kind === 'skill' && deployment.format === 'skill-md'
    ? path.join(artifact.id, 'SKILL.md')
    : `${artifact.id}.md`;
  try {
    return resolveUnder(deployment.root, ...file.split(path.sep));
  } catch (error) {
    throw new AgentDeployError('PATH_INVALID', (error as Error).message);
  }
}

function packageFilePath(deployment: AgentTargetDeployment, id: string, relative: string): string {
  try {
    return resolveUnderPath(deployment.root, `${id}/${relative}`);
  } catch (error) {
    throw new AgentDeployError('PATH_INVALID', (error as Error).message);
  }
}

function assertInsideRoot(file: string, root: string): void {
  const absoluteRoot = path.resolve(root);
  const absolute = path.resolve(file);
  if (absolute !== absoluteRoot && !absolute.startsWith(absoluteRoot + path.sep)) {
    throw new AgentDeployError('PATH_OUTSIDE_ALLOWLIST', `path escapes deploy root: ${file}`);
  }
}

/** Reject symlinks in every existing path component, including the root itself. */
function assertNoSymlink(file: string, root: string): void {
  const absoluteRoot = path.resolve(root);
  const absolute = path.resolve(file);
  assertInsideRoot(absolute, absoluteRoot);
  const relative = path.relative(absoluteRoot, absolute);
  let current = absoluteRoot;
  const rootReal = fs.existsSync(absoluteRoot) ? fs.realpathSync.native(absoluteRoot) : absoluteRoot;
  const segments = relative.length > 0 ? relative.split(path.sep) : [];
  for (const segment of ['', ...segments]) {
    if (segment.length > 0) current = path.join(current, segment);
    try {
      const stat = fs.lstatSync(current);
      const real = fs.realpathSync.native(current);
      if (stat.isSymbolicLink() || (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`))) {
        throw new AgentDeployError('SYMLINK_REJECTED', `symlink is not allowed on deploy path: ${current}`);
      }
    } catch (error) {
      if (error instanceof AgentDeployError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

function contentHash(actions: AgentDeployAction[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(actions)).digest('hex').slice(0, 16);
}

function sha256Of(content: string | Buffer): string {
  return crypto
    .createHash('sha256')
    .update(typeof content === 'string' ? Buffer.from(content, 'utf8') : content)
    .digest('hex');
}

function sizeOf(content: string | Buffer): number {
  return typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : content.length;
}

function scriptText(content: string | Buffer): string | null {
  if (typeof content === 'string') return content;
  return content.includes(0) ? null : content.toString('utf8');
}

/** Existing regular files under `<root>/<id>/`, as skill-relative POSIX paths. */
function existingPackageFiles(directory: string, prefix = ''): string[] {
  if (!fs.existsSync(directory)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      throw new AgentDeployError('SYMLINK_REJECTED', `symlink is not allowed on deploy path: ${absolute}`);
    }
    if (stat.isDirectory()) out.push(...existingPackageFiles(absolute, relative));
    else out.push(relative);
  }
  return out.sort();
}

interface DeployPlan {
  actions: AgentDeployAction[];
  skipped: AgentDeploySkip[];
  externalIds: string[];
}

function planPackageArtifact(
  artifact: AgentDeployArtifact,
  deployment: AgentTargetDeployment,
  files: AgentDeployFile[],
  options: AgentDeployOptions,
  plan: DeployPlan,
): void {
  const directory = resolveUnder(deployment.root, artifact.id);
  const planned = new Map<string, AgentDeployFile>();
  for (const file of files) {
    const target = packageFilePath(deployment, artifact.id, file.path);
    assertNoSymlink(target, deployment.root);
    const script = isScriptAttachment(file.path, scriptText(file.content));
    if (script && options.allowScripts !== true) {
      plan.skipped.push({ id: artifact.id, target: deployment.target, path: file.path, reason: 'script' });
      continue;
    }
    if (planned.has(file.path)) {
      throw new AgentDeployError('ARTIFACT_INVALID', `duplicate file in package ${artifact.id}: ${file.path}`);
    }
    planned.set(file.path, file);
    const mode = file.mode ?? (script ? EXECUTABLE_FILE_MODE : DEFAULT_FILE_MODE);
    plan.actions.push({
      action: fs.existsSync(target) ? 'update' : 'create',
      id: artifact.id,
      target: deployment.target,
      path: target,
      bytes: sizeOf(file.content),
      sha256: sha256Of(file.content),
      mode,
    });
  }
  if (!fs.existsSync(directory)) return;
  for (const stale of existingPackageFiles(directory)) {
    if (planned.has(stale)) continue;
    const target = packageFilePath(deployment, artifact.id, stale);
    if (options.allowDelete !== true) {
      plan.skipped.push({ id: artifact.id, target: deployment.target, path: stale, reason: 'stale' });
      continue;
    }
    plan.actions.push({
      action: 'delete',
      id: artifact.id,
      target: deployment.target,
      path: target,
      bytes: 0,
      sha256: '',
    });
  }
}

function planSingleArtifact(
  artifact: AgentDeployArtifact,
  deployment: AgentTargetDeployment,
  plan: DeployPlan,
): void {
  const file = singleFilePath(artifact, deployment);
  assertNoSymlink(file, deployment.root);
  if (artifact.delete) {
    const directory = artifact.kind === 'skill' && deployment.format === 'skill-md'
      ? resolveUnder(deployment.root, artifact.id)
      : undefined;
    if (directory && fs.existsSync(directory) && fs.statSync(directory).isDirectory()) {
      const known = existingPackageFiles(directory);
      if (known.length === 0 && !fs.existsSync(file)) {
        throw new AgentDeployError('ARTIFACT_INVALID', `cannot delete missing artifact: ${artifact.id}`);
      }
      for (const relative of known) {
        plan.actions.push({
          action: 'delete',
          id: artifact.id,
          target: deployment.target,
          path: packageFilePath(deployment, artifact.id, relative),
          bytes: 0,
          sha256: '',
        });
      }
      return;
    }
    if (!fs.existsSync(file)) {
      throw new AgentDeployError('ARTIFACT_INVALID', `cannot delete missing artifact: ${artifact.id}`);
    }
    plan.actions.push({
      action: 'delete',
      id: artifact.id,
      target: deployment.target,
      path: file,
      bytes: 0,
      sha256: '',
    });
    return;
  }
  if (typeof artifact.content !== 'string' && !Buffer.isBuffer(artifact.content)) {
    throw new AgentDeployError('ARTIFACT_INVALID', `artifact ${artifact.id} has neither content nor files`);
  }
  plan.actions.push({
    action: fs.existsSync(file) ? 'update' : 'create',
    id: artifact.id,
    target: deployment.target,
    path: file,
    bytes: sizeOf(artifact.content),
    sha256: sha256Of(artifact.content),
    mode: DEFAULT_FILE_MODE,
  });
}

function planDeploy(artifacts: AgentDeployArtifact[], options: AgentDeployOptions): DeployPlan {
  const plan: DeployPlan = { actions: [], skipped: [], externalIds: [] };
  for (const artifact of artifacts) {
    assertArtifactId(artifact.id);
    const deployment = targetFor(artifact.target, options);
    if (artifact.trustLevel === 'external') {
      plan.externalIds.push(artifact.id);
      if (!options.allowExternal) {
        throw new AgentDeployError(
          'EXTERNAL_NOT_ALLOWED',
          `artifact ${artifact.id} is external; pass allowExternal=true to deploy it`,
        );
      }
    }
    if (artifact.delete && options.allowDelete !== true) {
      throw new AgentDeployError('DELETE_NOT_ALLOWED', `delete of ${artifact.id} requires allowDelete=true`);
    }
    if (!artifact.delete && Array.isArray(artifact.files) && artifact.files.length > 0) {
      if (!(artifact.kind === 'skill' && deployment.format === 'skill-md')) {
        throw new AgentDeployError('ARTIFACT_INVALID', `multi-file payload requires skill-md format: ${artifact.id}`);
      }
      planPackageArtifact(artifact, deployment, artifact.files, options, plan);
      continue;
    }
    planSingleArtifact(artifact, deployment, plan);
  }
  return plan;
}

/** Plan only; nothing on disk is created or changed. */
export function previewAgentDeploy(
  artifacts: AgentDeployArtifact[],
  options: AgentDeployOptions = {},
): AgentDeployPreview {
  const plan = planDeploy(artifacts, options);
  const snapshotId = `deploy-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  return {
    actions: plan.actions,
    skipped: plan.skipped,
    snapshotId,
    token: contentHash(plan.actions),
    externalIds: plan.externalIds,
  };
}

function copyExisting(file: string, destination: string): void {
  if (!fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(file, destination);
  fs.chmodSync(destination, fs.statSync(file).mode & 0o777);
}

/** Apply a preview with its artifacts. `confirm` must be literally true; a stale token is rejected. */
export function applyAgentDeploy(
  preview: AgentDeployPreview,
  artifacts: AgentDeployArtifact[],
  confirm: boolean,
  options: AgentDeployOptions = {},
): AgentDeployApplied {
  if (confirm !== true) throw new AgentDeployError('CONFIRM_REQUIRED', 'deploy requires confirm=true');
  if (contentHash(preview.actions) !== preview.token) {
    throw new AgentDeployError('ARTIFACT_INVALID', 'deploy preview does not match its contents');
  }
  const replanned = planDeploy(artifacts, options);
  if (contentHash(replanned.actions) !== preview.token) {
    throw new AgentDeployError(
      'ARTIFACT_INVALID',
      'deploy options or artifacts changed after preview; re-run the preview',
    );
  }
  const byPath = new Map<string, { content: string | Buffer }>();
  for (const artifact of artifacts) {
    if (artifact.delete) continue;
    const deployment = targetFor(artifact.target, options);
    if (Array.isArray(artifact.files) && artifact.files.length > 0) {
      for (const file of artifact.files) {
        if (typeof file.content !== 'string' && !Buffer.isBuffer(file.content)) {
          throw new AgentDeployError('ARTIFACT_INVALID', `missing content for ${artifact.id}/${file.path}`);
        }
        byPath.set(packageFilePath(deployment, artifact.id, file.path), { content: file.content });
      }
      continue;
    }
    if (typeof artifact.content === 'string' || Buffer.isBuffer(artifact.content)) {
      byPath.set(singleFilePath(artifact, deployment), { content: artifact.content });
    }
  }
  for (const action of preview.actions) {
    const deployment = targetFor(action.target, options);
    assertInsideRoot(action.path, deployment.root);
    assertNoSymlink(action.path, deployment.root);
    if (action.action === 'delete') continue;
    const content = byPath.get(action.path);
    if (content === undefined) {
      throw new AgentDeployError('ARTIFACT_INVALID', `missing artifact for ${action.id}/${path.basename(action.path)}`);
    }
    if (sha256Of(content.content) !== action.sha256) {
      throw new AgentDeployError('ARTIFACT_INVALID', `content changed after preview: ${action.id}`);
    }
  }
  const snapshotDir = path.join(snapshotsRoot(options), preview.snapshotId);
  fs.mkdirSync(snapshotDir, { recursive: true });
  const manifest = {
    snapshotId: preview.snapshotId,
    createdAt: new Date().toISOString(),
    actions: preview.actions.map((action) => ({
      ...action,
      relative: path.relative(path.resolve(targetFor(action.target, options).root), action.path),
    })),
  };
  fs.writeFileSync(path.join(snapshotDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  for (const action of preview.actions) {
    if (action.action === 'create') continue;
    const backup = path.join(
      snapshotDir,
      'files',
      action.target,
      path.relative(path.resolve(targetFor(action.target, options).root), action.path),
    );
    copyExisting(action.path, backup);
  }
  for (const action of preview.actions) {
    if (action.action === 'delete') {
      fs.rmSync(action.path, { force: true });
      continue;
    }
    const artifact = byPath.get(action.path);
    if (!artifact) throw new AgentDeployError('ARTIFACT_INVALID', `missing artifact for ${action.id}`);
    fs.mkdirSync(path.dirname(action.path), { recursive: true });
    const temp = `${action.path}.tmp-${process.pid}-${Date.now().toString(36)}`;
    fs.writeFileSync(temp, artifact.content);
    fs.chmodSync(temp, action.mode ?? DEFAULT_FILE_MODE);
    fs.renameSync(temp, action.path);
  }
  return { actions: preview.actions, snapshotId: preview.snapshotId };
}

/** Drop directories left empty by a rollback, never climbing above the deploy root. */
function removeEmptyParents(directory: string, root: string): void {
  const absoluteRoot = path.resolve(root);
  let current = path.resolve(directory);
  while (current !== absoluteRoot && current.startsWith(absoluteRoot + path.sep)) {
    try {
      if (fs.readdirSync(current).length > 0) return;
      fs.rmdirSync(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

/** Restore every file touched by a deploy and remove files that were created. */
export function rollbackAgentDeploy(snapshotId: string, options: AgentDeployOptions = {}): AgentDeployAction[] {
  if (!/^deploy-[a-z0-9-]+$/.test(snapshotId)) {
    throw new AgentDeployError('SNAPSHOT_NOT_FOUND', `invalid snapshot id: ${snapshotId}`);
  }
  const dir = path.join(snapshotsRoot(options), snapshotId);
  const manifestPath = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new AgentDeployError('SNAPSHOT_NOT_FOUND', `snapshot not found: ${snapshotId}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    actions: Array<AgentDeployAction & { relative: string }>;
  };
  for (const action of manifest.actions) {
    const deployment = targetFor(action.target, options);
    const file = resolveUnderPath(deployment.root, action.relative);
    assertInsideRoot(file, deployment.root);
    assertNoSymlink(file, deployment.root);
    if (action.action === 'create') {
      fs.rmSync(file, { force: true });
      removeEmptyParents(path.dirname(file), deployment.root);
      continue;
    }
    const backup = path.join(dir, 'files', action.target, action.relative);
    if (!fs.existsSync(backup)) {
      throw new AgentDeployError('SNAPSHOT_NOT_FOUND', `snapshot is missing ${action.relative}`);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(backup, file);
    fs.chmodSync(file, fs.statSync(backup).mode & 0o777);
  }
  return manifest.actions.map(({ relative: _relative, ...action }) => action);
}
