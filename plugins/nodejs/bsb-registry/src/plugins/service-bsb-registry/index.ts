import * as av from 'anyvali';
import {
  BSBService,
  BSBServiceConstructor,
  Observable,
  createEventSchemas,
  createConfigSchema,
  createReturnableEvent,
  bsb,
  optional,
  normalizePluginLanguage,
  PLUGIN_LANGUAGES,
  assertNoConfigOverrides, configOverridePaths,
  parseRegistryPluginId,
  type PluginLanguage,
} from '@bsb/base';
import { type RegistryDB, createStorage } from './db/index.js';
import { AuthManager } from './auth.js';
import * as Types from './types.js';

// ============================================================================
// Configuration
// ============================================================================

/**
 * Configuration schema for BSB Registry (Core - Event-Driven).
 */
export const RegistryConfigSchema = av.object({
  database: av.object({
    type: av.enum_(['file', 'postgres'] as const).default('file').describe('Storage backend used by the registry database'),
    path: av.string().default('./.temp/data').describe('Filesystem path used by the file storage backend'),
    publicationLimits: av.object({
      maxEntryBytes: av.int32().min(1).default(10 * 1024 * 1024),
      maxVersionsPerPackage: av.int32().min(1).default(200),
      maxPackagesPerOrganization: av.int32().min(1).default(5_000),
      maxPackagesPerPublisher: av.int32().min(1).default(2_500),
      maxBytesPerOrganization: av.int32().min(1).default(1024 * 1024 * 1024),
      maxBytesPerPublisher: av.int32().min(1).default(512 * 1024 * 1024),
      maxPublicationsPerMinute: av.int32().min(1).default(120),
      maxTotalVersions: av.int32().min(1).default(100_000),
    }).describe('File-backend publication quotas').default({
      maxEntryBytes: 10 * 1024 * 1024,
      maxVersionsPerPackage: 200,
      maxPackagesPerOrganization: 5_000,
      maxPackagesPerPublisher: 2_500,
      maxBytesPerOrganization: 1024 * 1024 * 1024,
      maxBytesPerPublisher: 512 * 1024 * 1024,
      maxPublicationsPerMinute: 120,
      maxTotalVersions: 100_000,
    }),
  }).describe('Registry database configuration'),
  auth: av.object({
    requireAuth: av.bool().default(true).describe('Whether write operations require API token authentication'),
  }).describe('Registry authentication configuration'),
}).describe('Configuration schema for BSB Registry core');

export type RegistryConfig = av.Infer<typeof RegistryConfigSchema>;

/**
 * Event schemas for BSB Registry Core.
 * All operations are event-driven for maximum flexibility.
 */
export const EventSchemas = createEventSchemas({
  onReturnableEvents: {
    // Plugin Operations
    'registry.plugin.publish': createReturnableEvent(
      Types.PublishRequestSchema,
      Types.PublishResponseSchema,
      'Publish a new plugin or version'
    ),
    'registry.plugin.get': createReturnableEvent(
      bsb.object({
        org: Types.registryIdentifier('Organization name'),
        name: Types.registryIdentifier('Plugin name'),
        version: optional(Types.semanticVersion('Version (defaults to latest)')),
        language: optional(Types.LanguageSchema),
        token: optional(Types.ReadTokenSchema),
      }),
      Types.RegistryEntrySchema,
      'Get plugin details by org/name'
    ),
    'registry.plugin.implementations': createReturnableEvent(
      bsb.object({
        org: Types.registryIdentifier('Organization name'),
        name: Types.registryIdentifier('Plugin name'),
        token: optional(Types.ReadTokenSchema),
      }),
      bsb.object({ implementations: bsb.array(Types.ImplementationSummarySchema) }),
      'Get the latest accessible version of each implementation'
    ),
    'registry.plugin.list': createReturnableEvent(
      Types.ListQuerySchema,
      Types.ListResultsSchema,
      'List plugins with filtering'
    ),
    'registry.plugin.search': createReturnableEvent(
      Types.SearchQuerySchema,
      Types.SearchResultsSchema,
      'Search plugins by query'
    ),
    'registry.plugin.delete': createReturnableEvent(
      bsb.object({
        org: Types.registryIdentifier('Organization name'),
        name: Types.registryIdentifier('Plugin name'),
        version: optional(Types.semanticVersion('Version (or all if not provided)')),
        language: optional(Types.LanguageSchema),
        token: optional(Types.ReadTokenSchema),
      }),
      bsb.object({
        success: bsb.boolean('Success status'),
        deleted: bsb.int32({ min: 0, description: 'Number of versions deleted' }),
      }),
      'Delete a plugin or specific version'
    ),
    'registry.plugin.versions': createReturnableEvent(
      bsb.object({
        org: Types.registryIdentifier('Organization name'),
        name: Types.registryIdentifier('Plugin name'),
        majorMinor: optional(Types.majorMinorVersion('Filter by major.minor')),
        language: optional(Types.LanguageSchema),
        token: optional(Types.ReadTokenSchema),
      }),
      Types.VersionListSchema,
      'Get all versions of a plugin'
    ),

    // Stats
    'registry.stats.get': createReturnableEvent(
      bsb.object({ token: optional(Types.ReadTokenSchema) }),
      Types.RegistryStatsSchema,
      'Get registry statistics'
    ),

    // Auth Operations
    'registry.auth.login': createReturnableEvent(
      bsb.object({
        username: bsb.string({ min: 1, max: 200, description: 'Username' }),
        password: bsb.string({ min: 1, max: 500, description: 'Encrypted password' }),
      }),
      bsb.object({
        success: bsb.boolean('Login success'),
        token: optional(bsb.string({ description: 'Auth token' })),
        expiresAt: optional(bsb.datetime('Expiration')),
        message: optional(bsb.string({ description: 'Error message' })),
      }),
      'Authenticate user and get token'
    ),
    'registry.auth.verify': createReturnableEvent(
      bsb.object({
        token: Types.ReadTokenSchema,
      }),
      bsb.object({
        valid: bsb.boolean('Token validity'),
        userId: optional(bsb.string({ description: 'User ID' })),
        permissions: optional(bsb.array(bsb.string())),
      }),
      'Verify authentication token'
    ),
  },
});

/**
 * Config for BSB Registry Core.
 */
export const Config = createConfigSchema(
  {
    name: 'BSB Registry Core',
    description: 'Event-driven plugin registry core for multi-language BSB plugin storage and discovery',
    tags: ['registry', 'plugin', 'marketplace', 'discovery', 'publishing', 'events', 'storage'],
    documentation: ['./docs/service-bsb-registry.md', './docs/bsb-registry-db-file.md'],
  },
  RegistryConfigSchema
);

// ============================================================================
// Plugin
// ============================================================================

/**
 * BSB Registry Core Plugin (Event-Driven)
 *
 * A language-agnostic plugin registry for the BSB framework, similar to npm registry
 * but supporting plugins from multiple languages (Node.js, C#, Go, Java, Python).
 *
 * This is the CORE registry - it only handles events. For HTTP access, use:
 * - service-bsb-registry-api (HTTP REST API gateway)
 * - service-bsb-registry-ui (Web interface)
 *
 * Features:
 * - Event-driven architecture (works locally or distributed)
 * - SQLite/PostgreSQL storage
 * - Organization-based naming (org/plugin-name)
 * - Version matching (major.minor with patch interchangeability)
 * - Authentication with encrypted passwords
 * - Full-text search
 * - Documentation storage
 *
 * Events:
 * - registry.plugin.publish - Publish a plugin
 * - registry.plugin.get - Get plugin details
 * - registry.plugin.list - List plugins
 * - registry.plugin.search - Search plugins
 * - registry.plugin.delete - Delete plugin
 * - registry.plugin.versions - Get versions
 * - registry.stats.get - Get statistics
 * - registry.auth.login - Login
 * - registry.auth.verify - Verify token
 */
export class Plugin extends BSBService<InstanceType<typeof Config>, typeof EventSchemas> {
  // v9: Required static properties
  static Config = Config;
  static EventSchemas = EventSchemas;

  public initBeforePlugins?: string[] | undefined;
  public initAfterPlugins?: string[] | undefined;
  public runBeforePlugins?: string[] | undefined;
  public runAfterPlugins?: string[] | undefined;

  private storage: RegistryDB;
  private authManager: AuthManager;

  constructor(config: BSBServiceConstructor<InstanceType<typeof Config>, typeof EventSchemas>) {
    super({
      ...config,
      eventSchemas: EventSchemas,
    });

    // Create storage backend via factory
    this.storage = createStorage({
      type: this.config.database.type,
      path: this.config.database.path,
      publicationLimits: this.config.database.publicationLimits,
    });

    // Create auth manager -- delegates all storage to the same RegistryDB
    this.authManager = new AuthManager(
      { requireAuth: this.config.auth.requireAuth },
      this.storage,
    );
  }

  /**
   * Initialize resources and register event handlers.
   */
  async init(obs: Observable): Promise<void> {
    obs.log.info('Initializing BSB Registry Core');

    // Initialize storage (database migrations, etc.)
    await this.storage.init(obs);

    // Initialize authentication
    await this.authManager.init(obs);

    // Register event handlers
    await this.registerEventHandlers(obs);

    obs.log.info('BSB Registry Core initialized - event handlers registered');
  }

  /**
   * Run phase - nothing to start (event-driven).
   */
  async run(obs: Observable): Promise<void> {
    obs.log.info('BSB Registry Core ready - listening for events');
  }

  /**
   * Cleanup resources.
   */
  dispose(): void {
    if (this.storage) {
      this.storage.dispose();
    }
  }

  /**
   * Register all event handlers.
   */
  private async registerEventHandlers(obs: Observable): Promise<void> {
    // Plugin Operations
    await this.events.onReturnableEvent('registry.plugin.publish', obs, async (trace, data) => {
      return await this.handlePluginPublish(trace, { ...data, language: normalizePluginLanguage(data.language) });
    });

    await this.events.onReturnableEvent('registry.plugin.get', obs, async (trace, data) => {
      return await this.handlePluginGet(trace, data);
    });

    await this.events.onReturnableEvent('registry.plugin.implementations', obs, async (trace, data) => {
      const filter = await this.authManager.createPluginReadFilter(trace, data.token);
      const entries = await Promise.all(PLUGIN_LANGUAGES.map(language =>
        this.storage.get(trace, data.org, data.name, undefined, filter, language)));
      return { implementations: entries.filter((entry): entry is Types.RegistryEntry => entry !== null).map(Types.implementationSummary) };
    });

    await this.events.onReturnableEvent('registry.plugin.list', obs, async (trace, data) => {
      return await this.handlePluginList(trace, data);
    });

    await this.events.onReturnableEvent('registry.plugin.search', obs, async (trace, data) => {
      return await this.handlePluginSearch(trace, data);
    });

    await this.events.onReturnableEvent('registry.plugin.delete', obs, async (trace, data) => {
      return await this.handlePluginDelete(trace, data);
    });

    await this.events.onReturnableEvent('registry.plugin.versions', obs, async (trace, data) => {
      return await this.handlePluginVersions(trace, data);
    });

    // Stats
    await this.events.onReturnableEvent('registry.stats.get', obs, async (trace, data) => {
      return await this.handleStatsGet(trace, data);
    });

    // Auth
    await this.events.onReturnableEvent('registry.auth.login', obs, async (trace, data) => {
      return await this.handleAuthLogin(trace, data);
    });

    await this.events.onReturnableEvent('registry.auth.verify', obs, async (trace, data) => {
      return await this.handleAuthVerify(trace, data);
    });

    obs.log.debug('Registered {count} event handlers', { count: 9 });
  }

  // ============================================================================
  // Event Handlers (Business Logic with Full Tracing)
  // ============================================================================

  /**
   * Handle plugin publish request
   */
  private async handlePluginPublish(trace: Observable, data: Types.PublishRequest): Promise<Types.PublishResponse> {
    this.validatePublishPayload(data);
    data = { ...data, language: normalizePluginLanguage(data.language) };
    const span = trace.startSpan('registry.plugin.publish', {
      org: data.org,
      name: data.name,
      version: data.version,
      language: data.language,
    });

    try {
      trace.log.debug('Publishing plugin {org}/{name} v{version}', {
        org: data.org,
        name: data.name,
        version: data.version,
      });

      const publisher = await this.authorizePluginWrite(trace, data.org, data.name, data.token, true, data.language);

      // Check if version already exists (immutable versions)
      const pluginId = `${data.org}/${data.name}`;
      const existsSpan = trace.startSpan('storage.versionExists');
      const exists = await this.storage.versionExists(trace, data.org, data.name, data.version, data.language);
      existsSpan.end();

      if (exists) {
        trace.log.warn('Version already exists: {id}@{version}', {
          id: pluginId,
          version: data.version,
        });
        return {
          success: false,
          pluginId,
          version: data.version,
          message: `Version ${data.version} already exists. Published versions are immutable - publish a new version instead.`,
        };
      }

      // Build registry entry
      const buildSpan = trace.startSpan('build.entry');
      const majorMinor = data.version.split('.').slice(0, 2).join('.');

      // eventSchema arrives as a parsed object validated by the shared core.
      // It's the full EventSchemaExport: { pluginName, version, events, dependencies? }
      const parsedExport = (data.eventSchema && typeof data.eventSchema === 'object')
        ? data.eventSchema as Record<string, unknown>
        : {};

      // Store only the events map -- pluginName and version are already
      // at the root level of the registry entry; no need to duplicate them.
      const eventsMap = (parsedExport as any).events ?? {};

      // Compute event counts from the events map
      const counts = this.countEvents(eventsMap);

      // configSchema arrives as a parsed AnyVali document validated by the shared core.
      const configSchema = (data.configSchema && typeof data.configSchema === 'object')
        ? data.configSchema
        : undefined;
      const capabilities = (data.capabilities && typeof data.capabilities === 'object')
        ? data.capabilities
        : ((parsedExport as any).capabilities && typeof (parsedExport as any).capabilities === 'object')
          ? (parsedExport as any).capabilities
          : undefined;

      // Extract dependencies from the full export if not provided at top level
      const dependencies = (data.dependencies && data.dependencies.length > 0)
        ? data.dependencies
        : (parsedExport as any).dependencies ?? [];

      const entry = {
        id: pluginId,
        org: data.org,
        name: data.name,
        displayName: data.metadata.displayName,
        description: data.metadata.description,
        version: data.version,
        majorMinor: majorMinor,
        language: data.language,
        category: data.metadata.category,
        tags: data.metadata.tags,
        author: data.metadata.author,
        license: data.metadata.license,
        homepage: data.metadata.homepage,
        repository: data.metadata.repository,
        visibility: data.visibility || 'public',
        eventSchema: eventsMap,
        capabilities,
        configSchema,
        typeDefinitions: data.typeDefinitions,
        documentation: data.documentation,
        dependencies,
        package: data.package,
        runtime: data.runtime,
        eventCount: counts.total,
        emitEventCount: counts.emit,
        onEventCount: counts.on,
        returnableEventCount: counts.returnable,
        broadcastEventCount: counts.broadcast,
        publishedBy: publisher,
        publishedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        downloads: 0,
      } as unknown as Types.RegistryEntry;
      buildSpan.end();

      // Store in database (will reject if version exists - double check)
      const insertSpan = trace.startSpan('storage.insert');
      await this.storage.insert(trace, entry);
      insertSpan.end();

      trace.log.info('Plugin published successfully: {id}@{version}', {
        id: pluginId,
        version: data.version,
      });

      return {
        success: true,
        pluginId,
        version: data.version,
        message: 'Plugin published successfully',
      };
    } catch (error) {
      trace.log.error('Failed to publish plugin: {error}', { error: (error as Error).message });
      throw error;
    } finally {
      span.end();
    }
  }

  /**
   * Enforce the publication boundary in the shared core so non-HTTP event
   * transports cannot bypass the REST gateway's structural and size checks.
   */
  private validatePublishPayload(data: Types.PublishRequest): void {
    let encoded: string;
    try {
      encoded = JSON.stringify(data);
    } catch {
      throw new Error('Invalid publish request: payload must be acyclic JSON');
    }
    if (Buffer.byteLength(encoded, 'utf8') > 10 * 1024 * 1024) {
      throw new Error('Invalid publish request: payload exceeds 10 MiB');
    }
    if (data.metadata.tags.length > 30) {
      throw new Error('Invalid publish request: at most 30 tags are allowed');
    }
    if (data.documentation.length > 20 || data.documentation.some(document => Buffer.byteLength(document, 'utf8') > 1_000_000)) {
      throw new Error('Invalid publish request: documentation exceeds publication limits');
    }
    const eventSchema = data.eventSchema && typeof data.eventSchema === 'object' && !Array.isArray(data.eventSchema)
      ? data.eventSchema as Record<string, unknown>
      : undefined;
    const effectiveDependencies = data.dependencies && data.dependencies.length > 0
      ? data.dependencies
      : eventSchema?.dependencies;
    if (effectiveDependencies !== undefined) {
      if (!Array.isArray(effectiveDependencies)) {
        throw new Error('Invalid publish request: dependencies must be an array');
      }
      if (effectiveDependencies.length > 100) {
        throw new Error('Invalid publish request: at most 100 dependencies are allowed');
      }
      for (const dependency of effectiveDependencies) {
        if (!dependency || typeof dependency !== 'object' || Array.isArray(dependency)) {
          throw new Error('Invalid publish request: dependency must be an object');
        }
        const { id, version } = dependency as Record<string, unknown>;
        if (typeof id !== 'string') {
          throw new Error('Invalid publish request: dependency id must be a string');
        }
        try {
          parseRegistryPluginId(id);
        } catch {
          throw new Error('Invalid publish request: dependency id is invalid');
        }
        if (typeof version !== 'string' || version.length < 1 || version.length > 50 || /[\u0000-\u001f\u007f]/.test(version)) {
          throw new Error('Invalid publish request: dependency version is invalid');
        }
      }
    }
    for (const definition of Object.values(data.typeDefinitions ?? {})) {
      if (definition !== undefined && Buffer.byteLength(definition, 'utf8') > 5_000_000) {
        throw new Error('Invalid publish request: a type definition exceeds 5 MB');
      }
    }

    if (data.configSchema !== undefined) {
      this.validateAnyValiDocument(data.configSchema, 'configSchema');
    }
    if (!data.eventSchema || typeof data.eventSchema !== 'object' || Array.isArray(data.eventSchema)) {
      throw new Error('Invalid publish request: eventSchema must be an object');
    }
    const events = (data.eventSchema as Record<string, unknown>).events;
    // Legacy local publications used an empty object. Preserve that shape, but
    // validate every supplied event document when an events map is present.
    if (events !== undefined) {
      if (!events || typeof events !== 'object' || Array.isArray(events)) {
        throw new Error('Invalid publish request: eventSchema.events must be an object');
      }
      const entries = Object.entries(events as Record<string, unknown>);
      if (entries.length > 1_000) {
        throw new Error('Invalid publish request: at most 1000 events are allowed');
      }
      for (const [name, value] of entries) {
        if (!name || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) {
          throw new Error('Invalid publish request: event name is invalid');
        }
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error(`Invalid publish request: event ${name} must be an object`);
        }
        const event = value as Record<string, unknown>;
        this.validateAnyValiDocument(event.inputSchema, `eventSchema.events.${name}.inputSchema`);
        if (event.outputSchema !== null) {
          this.validateAnyValiDocument(event.outputSchema, `eventSchema.events.${name}.outputSchema`);
        }
      }
    }
  }

  private validateAnyValiDocument(value: unknown, label: string): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Invalid publish request: ${label} must be an AnyVali document`);
    }
    try {
      if (label === 'configSchema') configOverridePaths(value);
      else assertNoConfigOverrides(value);
      av.importSchema(value as av.AnyValiDocument);
    } catch (error) {
      throw new Error(`Invalid publish request: ${label}: ${(error as Error).message}`);
    }
  }

  /**
   * Handle get plugin request
   */
  private async handlePluginGet(trace: Observable, data: any): Promise<Types.RegistryEntry> {
    const span = trace.startSpan('registry.plugin.get', { org: data.org, name: data.name });

    try {
      trace.log.debug('Getting plugin {org}/{name}', { org: data.org, name: data.name });

      const readFilter = await this.authManager.createPluginReadFilter(trace, data.token);
      const getSpan = trace.startSpan('storage.get');
      const plugin = await this.storage.get(trace, data.org, data.name, data.version, readFilter, data.language);
      getSpan.end();

      if (!plugin) {
        trace.log.warn('Plugin not found: {org}/{name}', { org: data.org, name: data.name });
        throw new Error(`Plugin not found: ${data.org}/${data.name}`);
      }

      // Add plugin metadata to span for dashboarding
      span.setAttributes({
        version: plugin.version,
        category: plugin.category,
        language: plugin.language,
      });

      trace.log.debug('Plugin retrieved: {id}@{version}', { id: plugin.id, version: plugin.version });
      return plugin;
    } catch (error) {
      trace.log.error('Failed to get plugin: {error}', { error: (error as Error).message });
      throw error;
    } finally {
      span.end();
    }
  }

  /**
   * Handle list plugins request
   */
  private async handlePluginList(trace: Observable, data: Types.ListQuery): Promise<Types.ListResults> {
    const span = trace.startSpan('registry.plugin.list', {
      ...(data.org && { org: data.org }),
      ...(data.language && { language: data.language }),
      ...(data.category && { category: data.category }),
      ...(data.limit && { limit: data.limit }),
      ...(data.offset && { offset: data.offset }),
    });

    try {
      trace.log.debug('Listing plugins');

      const readFilter = await this.authManager.createPluginReadFilter(trace, data.token);
      const listSpan = trace.startSpan('storage.list');
      const result = await this.storage.list(trace, data, readFilter);
      listSpan.end();

      const page = Math.floor((data.offset || 0) / (data.limit || 50)) + 1;

      // Add result metrics to span for dashboarding
      span.setAttributes({
        resultCount: result.total,
        returnedCount: result.results.length,
      });

      trace.log.debug('Listed {count} plugins (total: {total})', {
        count: result.results.length,
        total: result.total,
      });

      return {
        results: result.results,
        total: result.total,
        page,
      };
    } catch (error) {
      trace.log.error('Failed to list plugins: {error}', { error: (error as Error).message });
      throw error;
    } finally {
      span.end();
    }
  }

  /**
   * Handle search plugins request
   */
  private async handlePluginSearch(trace: Observable, data: Types.SearchQuery): Promise<Types.SearchResults> {
    const span = trace.startSpan('registry.plugin.search', {
      query: data.query,
      ...(data.category && { category: data.category }),
      ...(data.language && { language: data.language }),
      limit: data.limit || 20,
      ...(data.offset && { offset: data.offset }),
    });

    try {
      trace.log.debug('Searching plugins: {query}', { query: data.query });

      const readFilter = await this.authManager.createPluginReadFilter(trace, data.token);
      const searchSpan = trace.startSpan('storage.search');
      const result = await this.storage.search(trace, data, readFilter);
      searchSpan.end();

      // Add result count to span for dashboarding
      span.setAttributes({
        resultCount: result.total,
      });

      trace.log.info('Found {count} plugins matching "{query}"', {
        count: result.total,
        query: data.query,
      });

      return {
        results: result.results,
        total: result.total,
        query: data.query,
      };
    } catch (error) {
      trace.log.error('Failed to search plugins: {error}', { error: (error as Error).message });
      throw error;
    } finally {
      span.end();
    }
  }

  /**
   * Handle delete plugin request
   */
  private async handlePluginDelete(trace: Observable, data: any): Promise<{ success: boolean; deleted: number }> {
    const span = trace.startSpan('registry.plugin.delete', { org: data.org, name: data.name });

    try {
      trace.log.debug('Deleting plugin {org}/{name}', { org: data.org, name: data.name });

      await this.authorizePluginWrite(trace, data.org, data.name, data.token, false, data.language);

      // Get current versions count
      const countSpan = trace.startSpan('storage.getVersions');
      const versions = await this.storage.getVersions(trace, data.org, data.name, undefined, undefined, data.language);
      const versionCount = data.version
        ? versions.filter((v: Types.VersionInfo) => v.version === data.version).length
        : versions.length;
      countSpan.end();

      // Perform deletion
      const deleteSpan = trace.startSpan('storage.delete');
      await this.storage.delete(trace, data.org, data.name, data.version, data.language);
      deleteSpan.end();

      trace.log.info('Deleted {count} version(s) of {org}/{name}', {
        count: versionCount,
        org: data.org,
        name: data.name,
      });

      return {
        success: true,
        deleted: versionCount,
      };
    } catch (error) {
      trace.log.error('Failed to delete plugin: {error}', { error: (error as Error).message });
      throw error;
    } finally {
      span.end();
    }
  }

  private async authorizePluginWrite(
    trace: Observable,
    org: string,
    name: string,
    token: string | undefined,
    allowCreate: boolean,
    language?: PluginLanguage,
  ): Promise<string> {
    if (!this.authManager.requireAuth) return 'system';
    if (!token) throw new Error('Authentication required');
    const auth = await this.authManager.resolveToken(trace, token);
    if (!auth || !this.authManager.hasUserPermission(auth, 'write')) throw new Error('Write permission required');

    const existing = await this.storage.get(trace, org, name, undefined, undefined, language);
    if (existing) {
      if (existing.publishedBy === auth.userId) return auth.userId;
      const members = await this.storage.getOrgMembers(trace, org);
      if (this.authManager.hasResourcePermission(auth.userId, 'write', existing.permissions, members)) return auth.userId;
      throw new Error('Package write permission required');
    }

    const organization = await this.storage.getOrganization(trace, org);
    if (organization) {
      const members = await this.storage.getOrgMembers(trace, org);
      if (this.authManager.hasResourcePermission(auth.userId, 'write', undefined, members)) return auth.userId;
      throw new Error('Organization write permission required');
    }
    if (!allowCreate || !this.authManager.hasUserPermission(auth, 'create-org')) {
      throw new Error('Organization creation permission required');
    }
    if (await this.storage.claimOrganization(trace, org, auth.userId)) return auth.userId;
    const members = await this.storage.getOrgMembers(trace, org);
    if (this.authManager.hasResourcePermission(auth.userId, 'write', undefined, members)) return auth.userId;
    throw new Error('Organization write permission required');
  }

  /**
   * Handle get plugin versions request
   */
  private async handlePluginVersions(trace: Observable, data: any): Promise<Types.VersionList> {
    const span = trace.startSpan('registry.plugin.versions', { org: data.org, name: data.name });

    try {
      trace.log.debug('Getting versions for {org}/{name}', { org: data.org, name: data.name });

      const readFilter = await this.authManager.createPluginReadFilter(trace, data.token);
      const versionsSpan = trace.startSpan('storage.getVersions');
      const versions = await this.storage.getVersions(trace, data.org, data.name, data.majorMinor, readFilter, data.language);
      versionsSpan.end();

      const latest = versions.length > 0 ? versions[0].version : '0.0.0';

      // Build major.minor -> latest patch map
      const latestMap: Record<string, string> = {};
      for (const v of versions) {
        if (!latestMap[v.majorMinor] || v.version > latestMap[v.majorMinor]) {
          latestMap[v.majorMinor] = v.version;
        }
      }

      trace.log.debug('Found {count} versions for {org}/{name}', {
        count: versions.length,
        org: data.org,
        name: data.name,
      });

      return {
        versions,
        latest,
        latestForMajorMinor: JSON.stringify(latestMap),
      };
    } catch (error) {
      trace.log.error('Failed to get versions: {error}', { error: (error as Error).message });
      throw error;
    } finally {
      span.end();
    }
  }

  /**
   * Handle get stats request
   */
  private async handleStatsGet(trace: Observable, data: { token?: string }): Promise<Types.RegistryStats> {
    const span = trace.startSpan('registry.stats.get');

    try {
      trace.log.debug('Getting registry statistics');

      const readFilter = await this.authManager.createPluginReadFilter(trace, data.token);
      const statsSpan = trace.startSpan('storage.getStats');
      const stats = await this.storage.getStats(trace, readFilter);
      statsSpan.end();

      trace.log.debug('Registry stats: {totalPlugins} plugins', { totalPlugins: stats.totalPlugins });

      return stats;
    } catch (error) {
      trace.log.error('Failed to get stats: {error}', { error: (error as Error).message });
      throw error;
    } finally {
      span.end();
    }
  }

  /**
   * Handle login request
   */
  private async handleAuthLogin(trace: Observable, data: any): Promise<any> {
    const span = trace.startSpan('registry.auth.login', { username: data.username });

    try {
      trace.log.info('Auth login attempt for user {username}', { username: data.username });

      // TODO: Implement proper user/password authentication with encrypted password storage
      // For now, login is not implemented - use API tokens instead
      trace.log.warn('Login not implemented - use API tokens for authentication');

      return {
        success: false,
        message: 'User/password authentication not implemented. Use API tokens instead.',
      };
    } catch (error) {
      trace.log.error('Login error: {error}', { error: (error as Error).message });
      return {
        success: false,
        message: 'Authentication error',
      };
    } finally {
      span.end();
    }
  }

  /**
   * Handle verify token request
   */
  private async handleAuthVerify(trace: Observable, data: any): Promise<any> {
    const span = trace.startSpan('registry.auth.verify');

    try {
      trace.log.debug('Verifying auth token');

      const verifySpan = trace.startSpan('auth.manager.verify');
      const resolved = await this.authManager.resolveToken(trace, data.token);
      verifySpan.end();

      if (resolved) {
        trace.log.debug('Token is valid for user {userId}', { userId: resolved.userId });
        return {
          valid: true,
          userId: resolved.userId,
          permissions: resolved.effectivePermissions,
        };
      } else {
        trace.log.warn('Token verification failed');
        return {
          valid: false,
        };
      }
    } catch (error) {
      trace.log.error('Token verification error: {error}', { error: (error as Error).message });
      return {
        valid: false,
      };
    } finally {
      span.end();
    }
  }

  // ============================================================================
  // Helpers
  // ============================================================================

  /**
   * Count events by type from an events map (Record<string, EventExportEntry>).
   * The events map is the flat map of event name to definition with `category`.
   * Gracefully returns zeros if the map is invalid.
   */
  private countEvents(eventsMap: any): {
    total: number;
    emit: number;
    on: number;
    returnable: number;
    broadcast: number;
  } {
    const counts = { total: 0, emit: 0, on: 0, returnable: 0, broadcast: 0 };
    if (!eventsMap || typeof eventsMap !== 'object') return counts;

    for (const def of Object.values(eventsMap) as any[]) {
      switch (def.category) {
        case 'emitEvents': counts.emit++; break;
        case 'onEvents': counts.on++; break;
        case 'emitReturnableEvents':
        case 'onReturnableEvents':
          counts.returnable++; break;
        case 'emitBroadcast':
        case 'onBroadcast':
          counts.broadcast++; break;
      }
    }

    counts.total = counts.emit + counts.on + counts.returnable + counts.broadcast;
    return counts;
  }
}

// Export plugin factory
export default Plugin;
