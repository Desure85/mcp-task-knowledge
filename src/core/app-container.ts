/**
 * AppContainer — Application lifecycle manager (T-001)
 *
 * Encapsulates the full MCP server lifecycle in a single class:
 *   idle → initializing → ready → running → stopping → stopped
 *
 * Responsibilities:
 *   - Initialize logger, metrics, server context
 *   - Register tools/resources via a pluggable callback
 *   - Create and connect transport adapter (stdio/http/custom)
 *   - Handle SIGTERM/SIGINT for graceful shutdown
 *   - Run cleanup callbacks on stop in reverse order
 *
 * Design goals:
 *   - Future-proof: sessions (S-001), auth (A-001), proxy (P-001) hook into lifecycle
 *   - Testable: all dependencies injectable via options
 *   - Idempotent: stop() and shutdown() are safe to call multiple times
 *
 * Usage:
 *   const app = new AppContainer();
 *   await app.run();           // init → start → wait for signals
 *   // OR with custom registration:
 *   const app = new AppContainer({ registerTools: myRegistrationFn });
 *   await app.init();
 *   await app.start();
 *   // ... later
 *   await app.shutdown();
 */

import type { ServerContext } from '../register/context.js';
import type { TransportAdapter, TransportConfig } from '../transport/types.js';
import { defaultTransportRegistry } from '../transport/index.js';
import { createLogger, childLogger } from './logger.js';
import { initMetrics, updateServerInfo, recordSessionCreated, recordSessionClosed } from './metrics.js';
import { SessionManager } from './session-manager.js';
import type { SessionManagerOptions } from './session-manager.js';
import { currentSessionId } from './request-context.js';
import { setSessionProjectResolver, isToolResourcesEnabled, DATA_DIR, getFileConfig, resolveStorageIndexMode } from '../config.js';
import { startWarmup } from '../search/warmup.js';
import path from 'node:path';
import type { ToolMeta } from '../registry/tool-registry.js';
import { EventBus } from './event-bus.js';
import type { ServerStartedEvent, ServerStoppedEvent } from './event-bus.js';
import { createServerContext } from '../register/setup.js';
import { registerUsersTools } from '../register/users.js';
import { registerAgentDeployTools } from '../register/agent-deploy.js';
import { registerProfileTools } from '../register/profile.js';
import { buildServerInstructions, setServerInstructions, serverInstructionsEnabled } from './server-instructions.js';
import { composeTokenValidators, createUserTokenValidator } from '../auth/user-token-validator.js';
import { registerHelpers } from '../register/helpers.js';
import { registerCatalogTools } from '../register/catalog.js';
import { registerResources } from '../register/resources.js';
import { registerPromptsTools } from '../register/prompts.js';
import { registerMcpPrompts } from '../register/mcp-prompts.js';
import { registerObsidianTools } from '../register/obsidian.js';
import { registerProjectTools } from '../register/project.js';
import { registerBulkTools } from '../register/bulk.js';
import { registerPackageUiTools } from '../register/packages.js';
import { registerTasksTools } from '../register/tasks.js';
import { registerKnowledgeTools } from '../register/knowledge.js';
import { registerSearchTools } from '../register/search.js';
import { registerCodeTools } from '../register/code.js';
import { registerProjectResources } from '../register/project-resources.js';
import { registerSearchResources } from '../register/search-resources.js';
import { registerAliases } from '../register/aliases.js';
import { registerToolsIntrospection } from '../register/tools-introspection.js';
import { registerLogTools } from '../register/logs.js';
import { registerDebugResources } from '../register/debug-resources.js';
import { registerDependencyTools } from '../register/dependencies.js';
import { registerDashboardTools } from '../register/dashboard.js';
import { registerChangesTools } from '../register/changes.js';
import { registerGraphNeighborsTools } from '../register/graph-neighbors.js';
import { registerDraftTools } from '../register/drafts.js';
import { registerHistoryTools } from '../register/history.js';
import { registerPromptMergeTools } from '../register/prompt-merge.js';
import { registerWikiTools } from '../register/wiki.js';
import { registerQueryTools } from '../register/query.js';
import { registerDashboardWidgetTools } from '../register/dashboard-widgets.js';
import { registerBoardTools } from '../register/board.js';
import { registerAutomationTools } from '../register/automation.js';
import { registerBriefingTools } from '../register/briefing.js';
import { registerBootstrapTools } from '../register/bootstrap.js';
import { registerTaskCommandTools } from '../register/task-tools.js';
import { registerSyncTools } from '../register/sync.js';
import { registerServerCapabilitiesTools } from '../register/capabilities.js';
import { registerMarkdownTools } from '../register/markdown.js';
import { registerSessionTools } from '../register/session.js';
import { registerBackupTools } from '../register/backup.js';
import { registerClusterTools } from '../register/cluster.js';
import { registerRelayTools } from '../register/relay.js';
import { registerConfigTools } from '../register/config-tools.js';
import { registerMemoryTools } from '../register/memory.js';
import { registerAuthTools } from '../register/auth.js';
import { AuthManager } from './auth.js';
import type { TokenValidator } from './auth.js';
import { TokenManager } from './token-manager.js';
import { RateLimiter } from './rate-limiter.js';
import { ACLEngine } from './acl.js';
import { AuthProtection } from './auth-protection.js';
import { AuditLogger } from '../audit/logger.js';
import { SetupLinkStore } from './setup-link.js';
import { SecurityStack, isSecurityStackEnabled } from './security-stack.js';
import { isEgressDisabled, resolveEgressMode } from './egress-scanner.js';
import { getClusterManager, type ClusterManager } from './cluster.js';
import { HealthChecker } from '../health/index.js';
import { ServiceAvailabilityRegistry, getServiceAvailabilityRegistry } from './graceful-degradation.js';
import { ConnectorRegistry, defaultConnectorRegistrations } from '../connectors/index.js';
import { createSecretManager } from './secret-manager.js';
import { seedPromptsIfEmpty } from '../services/prompts-seed.js';
import { PROMPTS_DIR, getCurrentProject, TASKS_DIR, KNOWLEDGE_DIR } from '../config.js';
import { checkSchemaVersion, SchemaVersionError } from '../services/schema-version.js';
import type { MetadataIndex } from '../storage/metadata-index.js';
import { startClaimSweeper, stopClaimSweeper, archiveStaleClosedTasks } from '../storage/tasks.js';
import {
  acquireServerLock,
  ServerLockError,
  shouldAcquireServerLock,
  type ServerLockHandle,
} from '../storage-lock.js';

// ─── Types ────────────────────────────────────────────────────────────

/** Application lifecycle states. */
export type AppState =
  | 'idle'
  | 'initializing'
  | 'ready'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'error';

/** Callback that receives the ServerContext to register tools/resources. May be async. */
export type RegisterCallback = (ctx: ServerContext) => void | Promise<void>;

/** Options for AppContainer construction. */
export interface AppContainerOptions {
  /** Override transport type (default: MCP_TRANSPORT env or 'stdio'). */
  transportType?: string;
  /** Override port for HTTP transport (default: MCP_PORT or 3001). */
  port?: number;
  /** Override host for HTTP transport (default: MCP_HOST or '127.0.0.1'). */
  host?: string;
  /**
   * Custom tool registration callback.
   * If not provided, uses `defaultRegistration` (all built-in tools).
   */
  registerTools?: RegisterCallback;
  /** Whether to install SIGTERM/SIGINT handlers. Default: auto (true for non-stdio). */
  handleSignals?: boolean | 'auto';
  /**
   * SessionManager options for multi-client transports.
   * If provided, a SessionManager is created during init() and exposed via getSessionManager().
   * Ignored for stdio transport (single client).
   */
  sessionManager?: SessionManagerOptions | false;
  /**
   * AuthManager options for network-transport gating (SEC-003, A-001).
   * Created for every transport; requireAuth defaults fail-closed on
   * http/tcp and open on stdio/unix. Set false to disable entirely
   * (tool handlers stay ungated even on network transports — not recommended).
   */
  auth?: {
    requireAuth?: boolean;
    tokenValidator?: TokenValidator;
    authMethods?: string[];
  } | false;
  /**
   * ClusterManager options for multi-node deployments (WIRE-003).
   * Auto-enabled for non-stdio transports unless false. The shared ClusterManager
   * registers the self node, starts heartbeat, and is exposed via getClusterManager().
   * Ignored for stdio transport (single node).
   */
  cluster?: { selfId?: string; host?: string; port?: number; heartbeatMs?: number } | false;
}

// ─── Default registration ─────────────────────────────────────────────

/**
 * Default tool registration: all built-in tools and resources.
 * Order matters — helpers first, then tools, then resources, then aliases/introspection.
 * Extracted from the old main() so AppContainer stays decoupled from individual modules.
 */
export async function defaultRegistration(ctx: ServerContext): Promise<void> {
  registerHelpers(ctx);
  registerCatalogTools(ctx);
  registerResources(ctx);
  registerPromptsTools(ctx);
  // SPEC-03 prompts are registered after DX-14 seeding in init() — the seed
  // writes the first library, and registering before it produced an empty
  // prompts/list on a fresh install.
  registerObsidianTools(ctx);
  registerProjectTools(ctx);
  registerBulkTools(ctx);
  registerPackageUiTools(ctx);
  registerTasksTools(ctx);
  registerKnowledgeTools(ctx);
  registerSearchTools(ctx);
  registerCodeTools(ctx);
  registerProjectResources(ctx);
  registerSearchResources(ctx);
  registerDependencyTools(ctx);
  registerDashboardTools(ctx);
  registerChangesTools(ctx);
  registerGraphNeighborsTools(ctx);
  registerDraftTools(ctx);
  registerHistoryTools(ctx);
  registerPromptMergeTools(ctx);
  registerWikiTools(ctx);
  registerQueryTools(ctx);
  registerDashboardWidgetTools(ctx);
  registerBoardTools(ctx);
  registerAutomationTools(ctx);
  registerBriefingTools(ctx);
  registerBootstrapTools(ctx);
  registerTaskCommandTools(ctx);
  registerSyncTools(ctx);
  registerServerCapabilitiesTools(ctx);
  registerMarkdownTools(ctx);
  registerSessionTools(ctx);
  registerBackupTools(ctx);
  registerClusterTools(ctx);
  registerRelayTools(ctx);
  registerConfigTools(ctx);
  registerMemoryTools(ctx);
  registerAuthTools(ctx);
  registerUsersTools(ctx);
  registerAgentDeployTools(ctx);
  registerProfileTools(ctx);
  registerAliases(ctx);
  registerToolsIntrospection(ctx);
  registerLogTools(ctx);
  registerDebugResources(ctx);
  // CM-03: generated from the live registry after registration, so domain counts are real.
  if (serverInstructionsEnabled())
    setServerInstructions(ctx.server, buildServerInstructions(ctx.toolRegistry.list({ limit: 300 }).data, { codeProjects: ctx.codeProjects }));
}

// ─── Valid state transitions ──────────────────────────────────────────

const VALID_TRANSITIONS: Record<AppState, ReadonlySet<AppState>> = {
  idle: new Set(['initializing']),
  initializing: new Set(['ready', 'error']),
  ready: new Set(['running', 'stopping']),
  running: new Set(['stopping']),
  stopping: new Set(['stopped', 'error']),
  stopped: new Set(['initializing']), // allow restart
  error: new Set(['initializing']),  // allow restart after error
};

function assertTransition(from: AppState, to: AppState): void {
  if (!VALID_TRANSITIONS[from]?.has(to)) {
    throw new Error(`[app-container] invalid state transition: ${from} → ${to}`);
  }
}

function parseRelayPort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

// ─── AppContainer ─────────────────────────────────────────────────────

export class AppContainer {
  private _state: AppState = 'idle';
  private ctx?: ServerContext;
  private adapter?: TransportAdapter;
  private adapters: TransportAdapter[] = [];
  private sessionMgr?: SessionManager;
  private authManager?: AuthManager;
  private authProtection?: AuthProtection;
  private tokenManagerCleanup?: () => void;
  private tokenManager?: TokenManager;
  private clusterMgr?: ClusterManager;
  private readonly eventBus = new EventBus();
  private readonly healthChecker = new HealthChecker();
  private readonly services = getServiceAvailabilityRegistry();
  private relay?: import('../relay/relay-manager.js').RelayManager;
  private metadataIndex?: MetadataIndex;
  private ftsIndex?: import('../search/fts-index.js').FtsSearchIndex;
  private cleanupCallbacks: Array<() => Promise<void> | void> = [];
  private signalHandlersInstalled = false;
  private storageLock?: ServerLockHandle;
  private startedAt?: number;
  private readonly log = childLogger('app-container');
  private readonly opts: {
    transportType: string;
    transportTypes: string[];
    port: number;
    host: string;
    handleSignals: boolean;
    registerTools: RegisterCallback | undefined;
    sessionManager: SessionManagerOptions | false | undefined;
    auth: { requireAuth?: boolean; tokenValidator?: TokenValidator; authMethods?: string[] } | false | undefined;
    cluster: { selfId?: string; host?: string; port?: number; heartbeatMs?: number } | false | undefined;
  };

  constructor(options?: AppContainerOptions) {
    const rawTransports = options?.transportType
      ?? (process.env.MCP_TRANSPORT || 'stdio').toLowerCase();
    const transportTypes = [...new Set(rawTransports.split(',').map((value) => value.trim().toLowerCase()).filter(Boolean))];
    if (transportTypes.length === 0) throw new Error('MCP_TRANSPORT must name at least one transport');
    const transportType = transportTypes.find((value) => value !== 'stdio') ?? transportTypes[0]!;
    const port = options?.port
      ?? parseInt(process.env.MCP_PORT || '3001', 10);
    const host = options?.host
      ?? (process.env.MCP_HOST || '127.0.0.1');

    let handleSignals: boolean;
    if (options?.handleSignals === 'auto' || options?.handleSignals === undefined) {
      handleSignals = transportTypes.some((value) => value !== 'stdio');
    } else {
      handleSignals = options.handleSignals;
    }

    this.opts = {
      transportType,
      transportTypes,
      port,
      host,
      handleSignals,
      registerTools: options?.registerTools,
      sessionManager: options?.sessionManager,
      auth: options?.auth,
      cluster: options?.cluster,
    };
  }

  // ─── Public getters ───────────────────────────────────────────────

  /** Current application state. */
  get state(): AppState {
    return this._state;
  }

  /** Server context (available after init()). Throws if not initialized. */
  getContext(): ServerContext {
    if (!this.ctx) {
      throw new Error('[app-container] context not available — call init() first');
    }
    return this.ctx;
  }

  /** Transport adapter (available after start()). Throws if not started. */
  /** AA-02: every connected transport adapter (first one is getTransport()). */
  getTransports(): TransportAdapter[] {
    return [...this.adapters];
  }

  getTransport(): TransportAdapter {
    if (!this.adapter) {
      throw new Error('[app-container] transport not available — call start() first');
    }
    return this.adapter;
  }

  /** SessionManager (available after init() for multi-client transports). Throws if not initialized or disabled. */
  getSessionManager(): SessionManager {
    if (!this.sessionMgr) {
      throw new Error('[app-container] session manager not available — call init() first or check sessionManager option');
    }
    return this.sessionMgr;
  }

  /** AuthManager gate (available after init() unless auth:false). Throws if not initialized or disabled. */
  getAuthManager(): AuthManager {
    if (!this.authManager) {
      throw new Error('[app-container] auth manager not available — call init() first or check auth option');
    }
    return this.authManager;
  }

  /** ClusterManager (available after init() for non-stdio transports). Throws if not initialized or disabled. */
  getClusterManager(): ClusterManager {
    if (!this.clusterMgr) {
      throw new Error('[app-container] cluster manager not available — call init() first or check cluster option');
    }
    return this.clusterMgr;
  }

  /** EventBus for pub/sub event dispatch (MW-002). Available immediately after construction. */
  getEventBus(): EventBus {
    return this.eventBus;
  }

  /** HealthChecker for Kubernetes probes (SCALE-001). Available immediately after construction. */
  getHealthChecker(): HealthChecker {
    return this.healthChecker;
  }

  /** Optional-service availability trackers (TD-011). */
  getServices(): ServiceAvailabilityRegistry {
    return this.services;
  }

  /** Derived metadata index (SC-02a); undefined when disabled or degraded. */
  getMetadataIndex(): MetadataIndex | undefined {
    return this.metadataIndex;
  }

  // ─── Lifecycle ───────────────────────────────────────────────────

  /**
   * Initialize the application: logger, metrics, context, tools/resources.
   * Transitions: idle → initializing → ready
   *
   * Steps:
   *   1. Create root logger (Pino singleton)
   *   2. Initialize Prometheus metrics (no-op for stdio)
   *   3. Create server context (McpServer, config, registries)
   *   4. Register all tools and resources (default or custom callback)
   *   5. Update server info gauge with tool count
   */
  async init(): Promise<void> {
    assertTransition(this._state, 'initializing');
    this._state = 'initializing';

    try {
      // 1. Logger
      createLogger();

      // 2. Metrics
      await initMetrics();

      // 2.4 MU-01: single writer per DATA_DIR, before the schema gate — migrations write files.
      // Proxy mode (MU-08) opens no storage and must not claim the directory.
      if (shouldAcquireServerLock()) {
        this.storageLock = await acquireServerLock({
          dataDir: DATA_DIR,
          transport: this.opts.transportType,
          version: '',
          releaseOnSignal: !this.opts.handleSignals,
        });
        this.addCleanup(() => this.releaseStorageLock());
      }

      // 2.5 DX-18: DATA_DIR schema-version gate — BEFORE any storage read.
      // Refuses to boot when the on-disk schema is newer than this build;
      // runs file-level migrations when older. Must run before
      // createServerContext() (which touches storage dirs).
      let schemaApplied = false;
      try {
        const schemaResult = await checkSchemaVersion({
          dataDir: DATA_DIR,
          tasksDir: TASKS_DIR,
          knowledgeDir: KNOWLEDGE_DIR,
        });
        if (schemaResult.applied.length > 0) {
          schemaApplied = true;
          this.log.info(
            { found: schemaResult.found, current: schemaResult.current, applied: schemaResult.applied },
            'DATA_DIR schema migrations applied',
          );
        }
      } catch (e) {
        if (e instanceof SchemaVersionError) {
          this.log.error({ err: e }, 'DATA_DIR schema version mismatch — refusing to boot');
        }
        throw e;
      }

      // 2.6 SC-02a: derived metadata index (files stay the source of truth).
      // Any failure degrades to file scans; it must never block startup.
      if (resolveStorageIndexMode() !== 'off') {
        try {
          const { createMetadataIndex, setActiveMetadataIndex, METADATA_INDEX_DIR, METADATA_INDEX_FILE } = await import('../storage/metadata-index.js');
          this.metadataIndex = createMetadataIndex({ dataDir: DATA_DIR, logger: this.log }) ?? undefined;
          if (this.metadataIndex) {
            setActiveMetadataIndex(this.metadataIndex);
            this.addCleanup(() => {
              setActiveMetadataIndex(undefined);
              this.metadataIndex?.close();
            });
            try {
              const { FtsSearchIndex } = await import('../search/fts-index.js');
              const { setActiveFtsIndex } = await import('../search/fts-indexer.js');
              this.ftsIndex = FtsSearchIndex.open(
                path.join(DATA_DIR, METADATA_INDEX_DIR, METADATA_INDEX_FILE),
              );
              setActiveFtsIndex(this.ftsIndex);
              this.addCleanup(() => {
                setActiveFtsIndex(undefined);
                this.ftsIndex?.close();
              });
            } catch (err) {
              this.log.warn({ err }, 'FTS index unavailable — search keeps the in-memory path');
            }
            if (schemaApplied) {
              try {
                const rebuilt = await this.metadataIndex.rebuild({
                  tasksDir: TASKS_DIR,
                  knowledgeDir: KNOWLEDGE_DIR,
                });
                this.log.info({ ...rebuilt }, 'metadata index rebuilt after schema migrations');
                this.metadataIndex.markProjectsComplete();
                if (this.ftsIndex) {
                  const { rebuildFtsIndex } = await import('../search/fts-indexer.js');
                  const ftsRebuilt = await rebuildFtsIndex(this.ftsIndex, {
                    tasksDir: TASKS_DIR,
                    knowledgeDir: KNOWLEDGE_DIR,
                  });
                  this.log.info({ ...ftsRebuilt }, 'search index rebuilt after schema migrations');
                }
              } catch (err) {
                this.log.warn({ err }, 'post-migration index rebuild failed — marking dirty');
                try {
                  this.metadataIndex.markDirty('post-migration rebuild failed');
                  this.ftsIndex?.markDirty('post-migration rebuild failed');
                } catch (dirtyErr) {
                  this.log.warn({ err: dirtyErr }, 'index dirty flag failed');
                }
              }
            }
          }
        } catch (err) {
          this.log.warn({ err }, 'metadata index unavailable — falling back to file scans');
        }
      }

      // 3. Server context (McpServer, config, registries)
      this.ctx = await createServerContext();

      // SEC-003: transport type drives the fail-closed auth gate in setup.ts.
      // Set before tool registration so wrapped handlers resolve it per call.
      this.ctx.transportType = this.opts.transportType;

      // 3.1 LAN Relay (BM-012) — enabled via RELAY_ENABLED=1
      if (process.env.RELAY_ENABLED === '1') {
        const { RelayManager } = await import('../relay/relay-manager.js');
        const relayPort = parseRelayPort(process.env.RELAY_PORT);
        if (process.env.RELAY_PORT !== undefined && relayPort === undefined) {
          this.log.warn({ value: process.env.RELAY_PORT }, 'RELAY_PORT is not a valid port — using the default');
        }
        this.relay = new RelayManager(relayPort === undefined ? {} : { port: relayPort });
        this.relay.start();
        this.ctx.relayManager = this.relay;
      }

      // 4. Register tools and resources
      const registerFn = this.opts.registerTools ?? defaultRegistration;
      await registerFn(this.ctx);

      // 4.1 Connectors: register all built-in connectors and init enabled ones
      const connectorRegistry = new ConnectorRegistry();
      for (const reg of defaultConnectorRegistrations) {
        connectorRegistry.register(reg);
      }
      // TR-27: wire FileConfig.connectors → connectorConfigs. Presence of a
      // connector entry in the JSON config activates it (see registry.initAll
      // merge semantics); `enabled: false` in the entry disables explicitly.
      const connectorConfigs: Record<string, Record<string, unknown>> = {
        ...(getFileConfig().connectors ?? {}),
      };
      // PH-006: connector expose mode — CONNECTOR_EXPOSE_MODE =
      // tools | resources | both (default: both).
      //   tools:     callable tools only (previous behavior)
      //   both:      tools + read-shaped ops also surfaced as MCP resources
      //   resources: read-shaped ops as resources only; mutations stay tools
      // Read-shaped = list/get/search/find/info/status/fetch/read segments.
      const exposeMode = (process.env.CONNECTOR_EXPOSE_MODE ?? 'both').toLowerCase();
      const isReadOp = (n: string) => /(^|_)(list|get|search|find|info|status|fetch|read)(_|$)/i.test(n);
      const toolResEnabled = isToolResourcesEnabled();

      const connectorSecrets = createSecretManager();
      const connectorResult = await connectorRegistry.initAll(
        connectorConfigs,
        (name, schema, handler) => {
          const readOp = isReadOp(name);
          const registerCallable = exposeMode !== 'resources' || !readOp;
          if (registerCallable) {
            // SDK 1.32 rejects a config object in the deprecated tool() schema
            // slot. Connector schemas are raw JSON Schema, so they reach callers
            // via ToolRegistry only, not as the SDK's Zod validation schema.
            this.ctx!.server.tool(name, schema?.description ?? schema?.title ?? name, handler as never);
            this.ctx!.toolNames.add(name);
          }
          // Registry visibility: server.tool() bypasses registerTool, so
          // connector ops never reached ToolRegistry — tools_list /
          // tool_help / tools_catalog were blind to them (PH-006 fix).
          // AUD-10: store the GATED handler — raw handler would let
          // tools_run/tools_batch skip auth-gate/SecurityStack/requestScope.
          try {
            this.ctx!.toolRegistry.set(name, {
              title: schema?.title,
              description: schema?.description,
              inputSchema: schema?.inputSchema,
              handler: (this.ctx!.gateToolHandler ?? ((_n, h) => h))(
                name,
                handler as (params: Record<string, unknown>, extra?: unknown) => Promise<unknown>,
              ),
            });
          } catch {}
          if (readOp && exposeMode !== 'tools' && toolResEnabled) {
            try { this.ctx!.registerToolAsResource(name); } catch {}
          }
        },
        connectorSecrets,
      );
      for (const component of connectorRegistry.availabilityComponents()) {
        this.healthChecker.register(component.name, async () => component);
      }
      this.ctx.connectorRegistry = connectorRegistry;
      if (connectorResult.initialized.length > 0) {
        this.log.info({ connectors: connectorResult.initialized }, 'connectors initialized');
        // SPEC-04: connector init added tools (and tool:// resources under
        // TOOL_RES_ENABLED) to the surface. On stdio the client connects
        // after init so this is a harmless no-op; on HTTP/TCP a client may
        // already be attached — notify so it re-fetches the list.
        this.ctx.server.sendToolListChanged();
        if (toolResEnabled) this.ctx.server.sendResourceListChanged();
      }
      if (connectorResult.errors.length > 0) {
        this.log.warn({ errors: connectorResult.errors }, 'connector init errors');
      }
      this.addCleanup(() => connectorRegistry.destroyAll());

      // 5. Update metrics with tool count
      updateServerInfo({ toolCount: this.ctx.toolNames.size });

      // 6. SessionManager for multi-client transports (auto for non-stdio, unless explicitly disabled)
      if (this.opts.sessionManager !== false && this.opts.transportTypes.some((value) => value !== 'stdio')) {
        this.sessionMgr = new SessionManager({
          ...(this.opts.sessionManager === undefined ? {} : this.opts.sessionManager),
          // S-005: wire session metrics callbacks
          onSessionCreate: () => recordSessionCreated(),
          onSessionClose: (durationMs, idleMs, reason) => recordSessionClosed(durationMs, idleMs, reason),
        });
        this.sessionMgr.startPrune();
        this.addCleanup(() => this.sessionMgr!.closeAll());
        this.log.info('session manager initialized');

        // Attach sessionManager to context so session tools (S-004) can access it
        this.ctx.sessionManager = this.sessionMgr;

        // PH-004: session-scoped current project — resolveProject() picks
        // metadata.currentProject of the calling session (ALS request scope)
        // before falling back to the global current project.
        setSessionProjectResolver(() => {
          const sid = currentSessionId();
          if (!sid) return undefined;
          const cur = this.sessionMgr?.get(sid)?.metadata?.['currentProject'];
          return typeof cur === 'string' && cur.trim().length > 0 ? cur : undefined;
        });

        // Create RateLimiter and attach to context for session tools (S-003/S-004)
        const rateLimiter = new RateLimiter();
        this.ctx.rateLimiter = rateLimiter;
        this.log.info('rate limiter initialized');
      }

      // 6.1 AuthManager gate for network transports (SEC-003, A-001/A-002).
      // Created for every transport; requireAuth defaults fail-closed on
      // http/tcp and open on stdio/unix. Tool handlers wrapped in setup.ts
      // read ctx.authManager lazily, so order vs registration is safe.
      if (this.opts.auth !== false) {
        const authOpts = this.opts.auth ?? {};
        const t = this.opts.transportType.toLowerCase();
        const gateTransport = t === 'http' || t === 'tcp' || t === 'unix' ? t : 'stdio';
        const validator = authOpts.tokenValidator ?? (await this.buildDefaultValidator());
        // AUD-09: unix socket is a local pipe — auth is off by default because
        // filesystem permissions (chmod 600) already restrict access to the
        // owner. MCP_UNIX_REQUIRE_AUTH=1 opts back in for shared-machine
        // hardening (e.g. socket placed in a group-writable dir).
        // For unix transport: default open (chmod 600 protects), MCP_UNIX_REQUIRE_AUTH=1 opts in.
        // For http/tcp: leave requireAuth undefined → AuthManager default (fail-closed) applies.
        const unixRequireAuth =
          gateTransport === 'unix' &&
          ['1', 'true', 'yes', 'on'].includes(
            (process.env.MCP_UNIX_REQUIRE_AUTH ?? '').toLowerCase(),
          )
            ? true
            : undefined;
        // AUD-13: brute-force protection on mcp.authenticate is core auth
        // behaviour — created unconditionally (not gated by SECURITY_STACK)
        // and shared with the SecurityStack when that is enabled.
        this.authProtection = new AuthProtection();
        this.authManager = new AuthManager({
          requireAuth: authOpts.requireAuth ?? unixRequireAuth,
          transport: gateTransport,
          tokenValidator: validator,
          sessionManager: this.sessionMgr,
          authMethods: authOpts.authMethods,
          authProtection: this.authProtection,
        });
        this.ctx.authManager = this.authManager;
        this.log.info(
          { requireAuth: this.authManager.isAuthRequired(), transport: gateTransport },
          'auth manager initialized',
        );
      }

      // AUD-07: wire the previously-dead security stack into tools/call
      // dispatch. On by default (SECURITY_STACK=0 disables) — when off, wrapToolHandler
      // skips the stage entirely (backwards compat). Placed after auth init
      // so ACL can resolve caller roles via AuthManager.
      let auditLoggerRef: AuditLogger | undefined;
      if (isSecurityStackEnabled()) {
        if (!this.ctx.rateLimiter) {
          this.ctx.rateLimiter = new RateLimiter();
        }
        const auditPath =
          process.env.SECURITY_AUDIT_LOG ??
          path.join(DATA_DIR, 'audit.log');
        const auditLogger = new AuditLogger({
          enabled: true,
          filePath: auditPath,
          maxFileSize: 10 * 1024 * 1024,
          maxFiles: 5,
          rotateIntervalMs: 0,
          logInput: true,
          logResult: false,
          maxResultLength: 1000,
          redactFields: ['password', 'token', 'secret', 'apiKey', 'jwt', 'authorization'],
        });
        auditLoggerRef = auditLogger;
        this.ctx.auditLogger = auditLogger;
        const acl = new ACLEngine({
          enabled: process.env.SECURITY_ACL === '1' || process.env.SECURITY_ACL === 'true',
        });
        this.ctx.acl = acl;
        const rawSanitizer = (process.env.SECURITY_SANITIZER_MODE ?? '').toLowerCase();
        const sanitizerMode = rawSanitizer === 'reject' ? 'reject' : rawSanitizer === 'sanitize' ? 'sanitize' : undefined;
        this.ctx.securityStack = new SecurityStack({
          rateLimiter: this.ctx.rateLimiter,
          acl,
          auditLogger,
          authProtection: this.authProtection ?? new AuthProtection(),
          // Content-MUTATING stages are opt-in (egress 'annotate' never mutates, so it is on): a knowledge base stores arbitrary markdown and
          // code, and the sanitizer rewrote frontmatter while the egress 'warn' annotation
          // prefixed tool output so it no longer parsed as JSON. Rate-limit, audit and
          // auth-lockout (non-mutating) are on by default.
          sanitizer: sanitizerMode ? { mode: sanitizerMode } : undefined,
          authManager: this.authManager,
          egress: isEgressDisabled() ? undefined : resolveEgressMode(),
        });
        this.addCleanup(() => auditLogger.close());
        this.log.info({ auditPath, aclEnabled: acl.enabled }, 'security stack initialized (disable with SECURITY_STACK=0)');
      }

      // DX-29: one-time setup links. Token issuer must produce tokens the
      // configured AuthManager validator accepts: the internal TokenManager
      // when it backs the validator, else a jose JWT under JWT_SECRET.
      {
        const jwtSecret = process.env.JWT_SECRET;
        const tokenIssuer = this.tokenManager
          ? (o: { userId: string; roles: string[]; ttlMs: number; metadata: Record<string, unknown> }) =>
              this.tokenManager!.issue(o.userId, o.roles, { metadata: o.metadata }).accessToken
          : jwtSecret
            ? async (o: { userId: string; roles: string[]; ttlMs: number; metadata: Record<string, unknown> }) => {
                const { createTestToken } = await import('./jwt-validator.js');
                return createTestToken(
                  {
                    sub: o.userId,
                    roles: o.roles,
                    iss: process.env.JWT_ISSUER,
                    aud: process.env.JWT_AUDIENCE,
                    exp: Math.floor((Date.now() + o.ttlMs) / 1000),
                    ...o.metadata,
                  },
                  jwtSecret,
                );
              }
            : undefined;
        if (tokenIssuer) {
          this.ctx.tokenManager = this.tokenManager;
          this.ctx.setupLinkStore = new SetupLinkStore({
            tokenIssuer,
            auditLogger: auditLoggerRef,
          });
          this.addCleanup(() => this.ctx?.setupLinkStore?.close());
          this.log.info('setup-link store initialized');
        }
      }

      // U-01: expired task claims are hidden on read; this sweep also removes
      // them from disk so a crashed holder does not leave stale lease records.
      if (startClaimSweeper()) {
        this.addCleanup(() => stopClaimSweeper());
      }

      // 7. ClusterManager for multi-node deployments (WIRE-003, auto for non-stdio unless explicitly disabled)
      if (this.opts.cluster !== false && this.opts.transportTypes.some((value) => value !== 'stdio')) {
        const clusterOpts = this.opts.cluster === undefined ? {} : this.opts.cluster;
        const cm: ClusterManager = getClusterManager();
        const selfId = clusterOpts.selfId ?? cm.getSelfId();
        cm.registerNode({
          id: selfId,
          host: clusterOpts.host ?? this.opts.host,
          port: clusterOpts.port ?? this.opts.port,
          status: 'active',
        });
        cm.startHeartbeat(() => {});
        this.clusterMgr = cm;
        this.ctx.clusterManager = cm;
        this.addCleanup(() => {
          cm.stopHeartbeat();
          cm.unregisterNode(selfId);
        });
        this.log.info({ selfId }, 'cluster manager initialized');
      }

      // DX-14: seed ready-made workflow prompts into an empty library so
      // prompts_list shows value on first run. Only fires when the project's
      // prompt source dirs contain zero .json files — never overwrites user data.
      try {
        const seedResult = await seedPromptsIfEmpty(PROMPTS_DIR, getCurrentProject());
        if (seedResult.seeded && this.ctx.triggerPromptsReindex) {
          await this.ctx.triggerPromptsReindex(getCurrentProject());
        }
      } catch (e) {
        this.log.warn({ err: e }, 'prompts seeding failed (non-fatal)');
      }

      // SPEC-03/PH-014: expose the prompt library after seeding so a fresh
      // install answers prompts/list with the seeded prompts, not [].
      await registerMcpPrompts(this.ctx);

      // SC-06: opt-in auto-archive of stale closed tasks. Never deletes; the
      // sweep is skipped unless TASK_ARCHIVE_AFTER_DAYS is a positive number.
      const archiveDays = Number(process.env.TASK_ARCHIVE_AFTER_DAYS);
      if (Number.isFinite(archiveDays) && archiveDays > 0) {
        try {
          const ids = await archiveStaleClosedTasks(getCurrentProject(), archiveDays);
          if (ids.length > 0) this.log.info({ count: ids.length, archiveDays }, 'stale closed tasks archived');
        } catch (e) {
          this.log.warn({ err: e }, 'stale task archive failed (non-fatal)');
        }
      }

      this._state = 'ready';
      this.log.info(
        { tools: this.ctx.toolNames.size, transport: this.opts.transportType },
        'app initialized',
      );

      // KE-2: index knowledge off the request path. Deliberately not awaited —
      // boot stays lazy (DX-22) and the first search finds a populated cache.
      startWarmup(this.ctx).catch((err) => this.log.warn({ err }, 'warmup failed to start'));

      // Register health check components (SCALE-001)
      const ctx = this.ctx;
      this.healthChecker.register('app', () => ({
        name: 'app',
        status: this._state === 'running' || this._state === 'ready' ? 'healthy' : 'unhealthy',
        ready: this._state === 'running' || this._state === 'ready',
        message: `state: ${this._state}`,
        details: { state: this._state, tools: ctx.toolNames.size },
      }));

      // Optional-service availability trackers (TD-011): embeddings + catalog
      // report degraded/unhealthy with details, the server keeps serving.
      this.services.get('embeddings', {
        label: 'embeddings',
        circuit: { failureThreshold: 2, resetTimeoutMs: 30_000, halfOpenSuccessThreshold: 1 },
      });
      this.healthChecker.register('embeddings', () => {
        // Available by default; marked degraded/unhealthy once calls fail.
        const svc = this.services.get('embeddings');
        return svc.toComponentHealth();
      });
      this.healthChecker.register('catalog', () => {
        const svc = this.services.get('catalog');
        return svc.toComponentHealth();
      });
    } catch (err) {
      this._state = 'error';
      if (err instanceof ServerLockError) {
        // The entry point prints the full operator-facing message once; a stack
        // trace here would bury it.
        this.log.error({ code: err.code, pid: err.holder?.pid }, 'DATA_DIR is owned by another process');
      } else {
        this.log.error({ err }, 'initialization failed');
      }
      await this.releaseStorageLock();
      throw err;
    }
  }

  private async releaseStorageLock(): Promise<void> {
    const lock = this.storageLock;
    if (!lock) return;
    this.storageLock = undefined;
    await lock.release();
  }

  /**
   * Start the transport and begin serving requests.
   * Transitions: ready → running
   *
   * Creates a transport adapter from the registry, connects it to the
   * MCP server, and optionally installs SIGTERM/SIGINT handlers.
   */
  async start(): Promise<void> {
    assertTransition(this._state, 'running');

    if (!this.ctx) {
      throw new Error('[app-container] cannot start without context — call init() first');
    }

    try {
      // Create and connect every configured transport (AA-02). A single value in
      // MCP_TRANSPORT keeps the old one-adapter behaviour.
      for (const type of this.opts.transportTypes) {
        const config: TransportConfig = {
          type,
          options: { port: this.opts.port, host: this.opts.host, healthChecker: this.healthChecker },
        };
        const adapter = defaultTransportRegistry.createTransport(config);
        await adapter.connect(this.ctx);
        this.adapters.push(adapter);
      }
      this.adapter = this.adapters[0];

      // Install signal handlers for graceful shutdown
      if (this.opts.handleSignals) {
        this.installSignalHandlers();
      }

      this._state = 'running';
      this.startedAt = Date.now();
      this.log.info(
        { transports: this.opts.transportTypes, port: this.opts.port },
        'app running',
      );

      // Register transport health check (SCALE-001)
      this.healthChecker.register('transport', () => {
        const h = this.adapter?.health();
        return {
          name: 'transport',
          status: h?.healthy ? 'healthy' : 'unhealthy',
          ready: h?.healthy ?? false,
          message: h?.healthy ? 'ok' : 'transport not healthy',
          details: h?.details,
        };
      });

      // Emit server.started event
      const startedEvent: ServerStartedEvent = {
        type: 'server.started',
        timestamp: Date.now(),
        transport: this.opts.transportType,
        port: this.opts.port,
        toolCount: this.ctx?.toolNames.size ?? 0,
      };
      this.eventBus.emit(startedEvent).catch(() => {}); // fire-and-forget
    } catch (err) {
      this._state = 'error';
      this.log.error({ err }, 'start failed');
      throw err;
    }
  }

  /**
   * Stop the application gracefully.
   * Transitions: running → stopping → stopped
   * Idempotent — safe to call multiple times from any state.
   *
   * Cleanup order:
   *   1. Remove signal handlers (prevent re-entry)
   *   2. Close transport adapter
   *   3. Run registered cleanup callbacks in LIFO order
   */
  async stop(): Promise<void> {
    // Already stopped or stopping — no-op
    if (this._state === 'stopped' || this._state === 'stopping') {
      return;
    }

    // Never started — just mark as stopped
    if (this._state === 'idle' || this._state === 'initializing') {
      this._state = 'stopped';
      return;
    }

    this._state = 'stopping';
    this.log.info('stopping...');

    try {
      // 1. Remove signal handlers first (prevent re-entry)
      this.removeSignalHandlers();

      // 2. Close every transport adapter (reverse order of start)
      for (const adapter of [...this.adapters].reverse()) {
        try {
          await adapter.close();
        } catch (err) {
          this.log.warn({ err }, 'transport close error (non-fatal)');
        }
      }
      this.adapters = [];
      this.adapter = undefined;

      // 2.1 Stop LAN Relay (BM-012)
      if (this.relay) {
        try {
          this.relay.stop();
        } catch (err) {
          this.log.warn({ err }, 'relay stop error (non-fatal)');
        }
        this.relay = undefined;
      }

      // 3. Run cleanup callbacks in reverse order (LIFO)
      for (let i = this.cleanupCallbacks.length - 1; i >= 0; i--) {
        try {
          await this.cleanupCallbacks[i]();
        } catch (err) {
          this.log.warn({ err, index: i }, 'cleanup callback error (non-fatal)');
        }
      }
      this.cleanupCallbacks = [];

      this._state = 'stopped';
      this.log.info('stopped');

      // Emit server.stopped event
      const uptimeMs = this.startedAt ? Date.now() - this.startedAt : 0;
      const stoppedEvent: ServerStoppedEvent = {
        type: 'server.stopped',
        timestamp: Date.now(),
        reason: 'explicit',
        uptimeMs,
      };
      this.eventBus.emit(stoppedEvent).catch(() => {}); // fire-and-forget
    } catch (err) {
      this._state = 'error';
      this.log.error({ err }, 'stop failed');
      throw err;
    }
  }

  /**
   * Convenience: init → start.
   * For stdio transport, the process stays alive as long as stdin is open.
   * For http/tcp, signal handlers are installed automatically.
   */
  async run(): Promise<void> {
    await this.init();
    await this.start();
    this.log.info('app is running — press Ctrl+C to stop');
  }

  /**
   * Convenience: stop → process.exit(0).
   * Used by signal handlers and external shutdown triggers.
   */
  async shutdown(): Promise<void> {
    await this.stop();
    process.exit(0);
  }

  // ─── Cleanup registration ────────────────────────────────────────

  private withUserTokens(validator: TokenValidator): TokenValidator {
    const store = this.ctx?.userStore;
    if (!store) return validator;
    return composeTokenValidators(createUserTokenValidator(store), validator);
  }

  private async buildDefaultValidator(): Promise<TokenValidator> {
    const secret = process.env.JWT_SECRET;
    const jwksUrl = process.env.JWKS_URL;
    if (secret ?? jwksUrl) {
      // DX-22: jose (~59ms) only needed when JWT/JWKS auth is configured.
      const { JwtValidator } = await import('./jwt-validator.js');
      const validator = new JwtValidator({
        secret,
        jwksUri: jwksUrl,
        issuer: process.env.JWT_ISSUER,
        audience: process.env.JWT_AUDIENCE,
        // AUD-16: persist revocations so a restart doesn't de-revoke tokens.
        blacklistPath: path.join(DATA_DIR, '.jwt-revoked.json'),
      });
      if (this.ctx) {
        this.ctx.revokeJwt = (jti, exp) => validator.revokeByJti(jti, exp);
        this.ctx.isJwtRevoked = (jti) => validator.isRevoked(jti);
      }
      return this.withUserTokens(validator.asTokenValidator());
    }
    const manager = new TokenManager();
    this.tokenManager = manager;
    this.tokenManagerCleanup = () => manager.close();
    this.addCleanup(() => manager.close());
    return this.withUserTokens(manager.createValidator());
  }

  /**
   * Register a cleanup callback to run on stop().
   * Callbacks run in LIFO order (last registered = first cleaned up).
   * Useful for sessions (S-001), timers, temp files, etc.
   *
   * @example
   *   app.addCleanup(() => clearInterval(myTimer));
   *   app.addCleanup(async () => await sessionManager.closeAll());
   */
  addCleanup(fn: () => Promise<void> | void): void {
    this.cleanupCallbacks.push(fn);
  }

  // ─── Signal handling (internal) ──────────────────────────────────

  private installSignalHandlers(): void {
    if (this.signalHandlersInstalled) return;
    this.signalHandlersInstalled = true;

    const handleSignal = async (signal: string) => {
      this.log.info({ signal }, 'signal received, shutting down...');
      await this.shutdown();
    };

    process.on('SIGTERM', () => handleSignal('SIGTERM'));
    process.on('SIGINT', () => handleSignal('SIGINT'));
  }

  private removeSignalHandlers(): void {
    if (!this.signalHandlersInstalled) return;
    this.signalHandlersInstalled = false;

    process.removeAllListeners('SIGTERM');
    process.removeAllListeners('SIGINT');
  }

  // ─── Testing helpers ─────────────────────────────────────────────

  /**
   * Force-set internal state (for testing only).
   * Bypasses normal transition validation.
   */
  _setState(state: AppState): void {
    this._state = state;
  }

  /**
   * Get registered cleanup callbacks (for testing only).
   */
  _getCleanupCallbacks(): ReadonlyArray<() => Promise<void> | void> {
    return this.cleanupCallbacks;
  }

  /**
   * Check if signal handlers are installed (for testing only).
   */
  _hasSignalHandlers(): boolean {
    return this.signalHandlersInstalled;
  }
}
