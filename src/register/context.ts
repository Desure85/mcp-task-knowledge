/**
 * ServerContext type — единая зависимость для всех модулей регистрации.
 * Все runtime-состояние, доступное инструментам и ресурсам, проходит через этот интерфейс.
 */

import type { McpServer, ResourceTemplate, RegisteredTool, RegisteredResource, RegisteredResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolRegistry } from '../registry/tool-registry.js';
import type { ServerConfig, CatalogConfig } from '../config.js';
import type { ServiceCatalogProvider } from '../catalog/provider.js';
import type { VectorSearchAdapter } from '../search/index.js';
import type { ACLEngine } from '../core/acl.js';
import type { AuthManager } from '../core/auth.js';
import type { SessionManager } from '../core/session-manager.js';
import type { ClusterManager } from '../core/cluster.js';
import type { RateLimiter } from '../core/rate-limiter.js';
import type { AuditLogger } from '../audit/logger.js';
import type { SecurityStack } from '../core/security-stack.js';
import type { TokenManager } from '../core/token-manager.js';
import type { SetupLinkStore } from '../core/setup-link.js';
import type { RelayManager } from '../relay/relay-manager.js';
import type { RuleManager } from '../rules/rule-manager.js';
import type { ConnectorRegistry } from '../connectors/registry.js';
import type { StorageProfile } from '../core/profile-factory.js';

export interface ServerContext {
  server: McpServer;
  /**
   * Y-02e: the storage profile of this deployment (file profile by default).
   * Always set by createServerContext(); optional only because lightweight test
   * mocks build the context object by hand.
   */
  storage?: StorageProfile;
  cfg: ServerConfig;
  catalogCfg: CatalogConfig;
  catalogProvider: ServiceCatalogProvider;

  /** LAN Relay manager (BM-012) — present when relay is enabled. */
  relayManager?: RelayManager;
  /** Rules engine manager — for broadcast_rule (BM-012). */
  ruleManager?: RuleManager;

  vectorAdapter: VectorSearchAdapter<unknown> | undefined;
  vectorInitAttempted: boolean;
  ensureVectorAdapter: () => Promise<VectorSearchAdapter<unknown> | undefined>;

  /** Typed tool registry with versioning, ETag, and pagination. */
  toolRegistry: ToolRegistry;
  /**
   * Projects whose code collection is on (`metadata.codegraph`), read once when the context is built.
   * The server instructions name them; absent in lightweight test mocks.
   */
  codeProjects?: string[];
  /**
   * SPEC-04: SDK-level handles for every registered tool, keyed by tool name.
   * Populated by the registerTool/tool() wrappers in setup.ts so
   * tools_unregister can call RegisteredTool.remove() — deleting from
   * toolRegistry alone hides the tool from tools_list but leaves it in the
   * SDK's native tools/list and callable via tools/call.
   * Optional: absent only in lightweight test mocks.
   */
  registeredToolHandles?: Map<string, RegisteredTool>;
  /**
   * SPEC-04: SDK-level handles for registered resources, keyed by resource
   * name (e.g. `tool_<name>` for tool-as-resource wrappers). Used to remove
   * tool:// resources when a tool is unregistered while TOOL_RES_ENABLED.
   * Optional: absent only in lightweight test mocks.
   */
  registeredResourceHandles?: Map<string, RegisteredResource | RegisteredResourceTemplate>;
  resourceRegistry: Array<{
    id: string;
    uri: string;
    kind: 'static' | 'template';
    title?: string;
    description?: string;
    mimeType?: string;
  }>;
  toolNames: Set<string>;

  STRICT_TOOL_DEDUP: boolean;
  TOOLS_ENABLED: boolean;
  TOOL_RES_ENABLED: boolean;
  TOOL_RES_EXEC: boolean;

  REPO_ROOT: string;
  SERVER_CAPS: {
    resources: { subscribe: boolean; listChanged: boolean };
    tools: { listChanged: boolean };
    prompts: { listChanged: boolean };
    /** SPEC-05: no longer advertised; kept optional for test mocks. */
    completion?: Record<string, never>;
  };

  normalizeBase64: (input: string) => string;
  makeResourceTemplate: (pattern: string) => ResourceTemplate;
  registerToolAsResource: (name: string) => void;

  /**
   * AUD-10: wrap a tool handler with the auth-gate/SecurityStack/requestScope
   * pipeline. Any code path that writes to toolRegistry (connector ops in
   * app-container, hot registration) MUST store the gated handler — storing
   * the raw handler lets tools_run/tools_batch bypass the gate.
   * Optional: always populated by createServerContext; absent only in
   * lightweight test mocks where gating is intentionally off.
   */
  gateToolHandler?: (
    name: string,
    handler: (params: Record<string, unknown>, extra?: unknown) => Promise<unknown>,
  ) => (params: Record<string, unknown>, extra?: unknown) => Promise<unknown>;

  triggerPromptsReindex?: (project: string) => Promise<void>;

  /** Optional ACL engine for access control (ACL-002/ACL-003). */
  acl?: ACLEngine;

  /**
   * Optional AuthManager gate (SEC-003, A-001). Set by AppContainer after
   * init from the active transport type. Tool handlers wrapped in setup.ts
   * read it lazily per call — fail-closed on http/tcp when absent.
   */
  authManager?: AuthManager;
  /** T-01a: SQLite auth.db users/tokens; present when login/auth is configured. */
  userStore?: import('../auth/user-store.js').UserStore;

  /**
   * Active transport type ('stdio' | 'http' | 'tcp' | ...). Set by
   * AppContainer before tool registration so the auth gate in setup.ts
   * can apply transport-aware fail-closed defaults.
   */
  transportType?: string;

  /** Optional SessionManager for multi-client transports (S-001, S-004). Set by AppContainer after init. */
  sessionManager?: SessionManager;

  /** Optional ClusterManager for multi-node deployments (SCALE-002..005, WIRE-003). Set by AppContainer after init. */
  clusterManager?: ClusterManager;

  /** Optional RateLimiter for per-session rate limiting (S-003, S-004). Set by AppContainer after init. */
  rateLimiter?: RateLimiter;

  /** Optional SecurityStack (AUD-07) — rate-limit/sanitizer/ACL/audit/AuthProtection in tools/call dispatch. Set by AppContainer when SECURITY_STACK=1. */
  securityStack?: SecurityStack;

  /** T-03: admin audit log reader. */
  auditLogger?: AuditLogger;

  /** Connector registry (INT-004, WIRE-001). Set by AppContainer after init. */
  connectorRegistry?: ConnectorRegistry;

  /** TokenManager issuing tokens validated by the default validator (DX-29). Present only when no JWT_SECRET/JWKS_URL validator is configured. */
  tokenManager?: TokenManager;
  /** Revoke a JWT by id until its exp (set when a JwtValidator backs auth). Used by POST /auth/logout. */
  revokeJwt?: (jti: string, exp?: number) => void;
  /** Whether a JWT id is revoked (set when a JwtValidator backs auth). Used to reject WS tickets after logout. */
  isJwtRevoked?: (jti: string) => boolean;

  /** One-time setup-link store (DX-29). Set by AppContainer after auth init. */
  setupLinkStore?: SetupLinkStore;
}
