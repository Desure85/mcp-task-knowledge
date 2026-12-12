/**
 * skills/index.ts — Skills module exports.
 */

export { SkillManager } from './skill-manager.js';
export type { Skill, CreateSkillInput, UpdateSkillInput, SkillVersion, SkillStatus } from './types.js';

export { SkillPipeline } from './skill-pipeline.js';
export type { SkillInvokeOptions, SkillInvokeResult, SkillMatch, SkillPipelineOptions } from './skill-pipeline.js';

export { SkillDiscovery } from './skill-discovery.js';
export type { CategoryCount, SearchFilter, ImportOptions, ImportResult } from './skill-discovery.js';

export { skillTemplates, listSkillTemplates, getSkillTemplate, buildSkillFromTemplate, installSkillFromTemplate } from './skill-templates.js';
export type { SkillTemplate } from './skill-templates.js';

export {
  toCursorRules,
  toSkillMd,
  toClinerules,
  toMarkdown,
  convertSkill,
  fileNameFor,
  exportSkills,
  exportSkillPackage,
  exportSkillPackages,
} from './skill-converters.js';
export type { SkillExportFormat, ExportResult, SkillPackageExportResult } from './skill-converters.js';

export { SkillPermissions } from './skill-permissions.js';
export type { SkillScope, InvocationCaller, InvocationContext, PermissionDecision, PermissionResult } from './skill-permissions.js';
export {
  SKILL_FILE_NAME,
  SKILL_PACKAGE_LIMITS,
  DEFAULT_FILE_MODE,
  EXECUTABLE_FILE_MODE,
  SkillPackageError,
  SkillPackageStore,
  readSkillPackage,
  writeSkillPackage,
  normalizeSkillPackagePath,
  normalizeSkillPackageName,
  resolveSkillPackagePath,
} from './skill-package.js';
export type {
  SkillPackage,
  SkillPackageFile,
  SkillPackageInputFile,
  SkillPackageOptions,
  SkillPackageErrorCode,
} from './skill-package.js';
export {
  DEFAULT_IMPORT_ROOTS,
  skillImportRoots,
  resolveImportSource,
  importSkillPackageFromDir,
} from './skill-package-import.js';
export type { SkillImportOptions } from './skill-package-import.js';
export {
  classifySkillAttachment,
  decodeUtf8,
  isScriptAttachment,
  isScriptPath,
  SCRIPT_INDEX_LINES,
} from './skill-attachments.js';
export type { SkillAttachment, SkillAttachmentKind } from './skill-attachments.js';
export { skillSearchDocs, searchSkillPackages } from './skill-search.js';
export type { SkillSearchHit } from './skill-search.js';

export {
  PLUGIN_MANIFEST_FILE,
  PLUGIN_COMPONENTS,
  PluginPackageError,
  readPluginPackage,
  exportPluginPackage,
} from './plugin-container.js';
export type { PluginPackage, PluginManifest, PluginFile, PluginComponent } from './plugin-container.js';

export {
  PluginSecurityError,
  activatePluginPackage,
  inspectPluginSecurity,
  pluginLicenseFile,
  pluginLicenseWarning,
} from './plugin-security.js';
export type {
  PluginActivation,
  PluginActivationRequest,
  PluginLicenseInfo,
  PluginSecurityErrorCode,
  PluginSecurityFile,
  PluginSecurityReport,
} from './plugin-security.js';