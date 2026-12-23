const assert = require('node:assert');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { createHash } = require('node:crypto');

module.exports = async ({ pluginRoot }) => {
  const av = await import('anyvali');
  const { overrideReview } = await import(pathToFileURL(path.join(pluginRoot, 'lib/plugins/service-config-vault/vault.js')).href);
  const rabbitIdentity = av.object({
    platformKey: av.nullable(av.string()).default(null),
    uniqueId: av.nullable(av.string()).default('worker'),
  });
  assert.deepEqual(rabbitIdentity.parse({}), { platformKey: null, uniqueId: 'worker' });
  for (const [open, close] of [['<script>', '</script>'], ['<SCRIPT nonce="test">', '</SCRIPT >'], ['<script\nnonce="test">', '</script\t\r\n>'], ['<script>', '</script ignored="value">']]) {
    assertScriptsParse(`${open}const valid = 1;${close}`);
    assert.throws(() => assertScriptsParse(`${open}const = ;${close}`), SyntaxError);
  }
  assert.throws(() => assertScriptsParse('<p>No scripts</p>'), /No inline scripts found/);
  const { VaultHttpServer } = await import(pathToFileURL(path.join(pluginRoot, 'lib/plugins/service-config-vault/http-server.js')).href);
  const port = await freePort();
  const registryPort = await freePort();
  const registryAuthorization = [];
  const registryServer = http.createServer((req, res) => {
    if (!req.url.startsWith('/plugins')) {
      res.writeHead(404).end();
      return;
    }
    registryAuthorization.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      plugins: [{
        org: '@bsb',
        name: 'service-api',
        pluginId: 'service-api',
        packageName: '@bsb/service-api',
        version: '1.0.0',
        kind: 'service',
        configSchema: { root: { kind: 'object', properties: { host: { kind: 'string' } } } },
      }, {
        org: '@bsb',
        name: 'service-worker',
        pluginId: 'service-worker',
        packageName: '@bsb/service-worker',
        version: '1.0.0',
        kind: 'service',
        configSchema: { root: { kind: 'object', properties: {} } },
      }, {
        org: 'betterportal',
        name: 'service-betterportal-theme-bootstrap1',
        pluginId: 'betterportal/service-betterportal-theme-bootstrap1',
        package: { nodejs: '@betterportal/theme-bootstrap1' },
        version: '10.0.9',
        category: 'service',
        configSchema: { root: { kind: 'object', properties: {} } },
      }],
    }));
  });
  await new Promise((resolve) => registryServer.listen(registryPort, '127.0.0.1', resolve));
  const calls = [];
  const authBlocks = [{ subjectHash: 'A'.repeat(43), subject: 'login:<script>example</script>', failureCount: 5, resetAt: '2026-09-10T22:00:00.000Z' }];
  const runtimeTraceIds = [];
  const spans = [];
  const logs = [];
  const createTrace = (name, attributes = {}) => {
    const span = {
      name,
      attributes,
      trace: { t: `trace-${spans.length + 1}`, s: `span-${spans.length + 1}` },
      ended: false,
      endAttributes: null,
      errors: [],
    };
    spans.push(span);
    return {
      trace: span.trace,
      traceId: span.trace.t,
      spanId: span.trace.s,
      attributes,
      resource: {},
      log: {
        info(message, meta) { logs.push({ level: 'info', trace: span.trace, message, meta }); },
        debug(message, meta) { logs.push({ level: 'debug', trace: span.trace, message, meta }); },
        warn(message, meta) { logs.push({ level: 'warn', trace: span.trace, message, meta }); },
        error(message, meta) { logs.push({ level: 'error', trace: span.trace, message, meta }); },
      },
      metrics: {},
      startSpan(childName, childAttributes = {}) { return createTrace(childName, { ...attributes, ...childAttributes }); },
      setAttribute(key, value) { return createTrace(name, { ...attributes, [key]: value }); },
      setAttributes(nextAttributes) { return createTrace(name, { ...attributes, ...nextAttributes }); },
      error(error, errorAttributes) { span.errors.push({ error, attributes: errorAttributes }); },
      end(endAttributes) {
        span.ended = true;
        span.endAttributes = endAttributes;
      },
    };
  };
  const server = new VaultHttpServer({
    host: '127.0.0.1',
    port,
    version: '9.9.9',
    publicUrl: `http://127.0.0.1:${port}`,
    registryUrl: `http://127.0.0.1:${registryPort}`,
    registryToken: 'vault-registry-token',
    production: false,
    obs: createTrace('test-root'),
    createTrace,
    vault: {
      async authenticationBlocks() { return authBlocks; },
      async clearAuthenticationBlock(userId, subjectHash) {
        calls.push(['clearAuthenticationBlock', userId, subjectHash]);
        authBlocks.splice(0);
      },
      async assertAuditWritable() {},
      async auditMutationIntent() { return 'mutation-1'; },
      async setupRequired() {
        return false;
      },
      async requireSession(sessionId) {
        if (sessionId !== 'session') throw new Error('Authentication required');
        return { userId: 'user-1', csrfToken: createHash('sha256').update('csrf-token').digest('base64url') };
      },
      async login() {
        return { status: 'passkey_setup_required', setupToken: 'setup-token' };
      },
      async consumePasskeySetupToken(token) {
        assert.equal(token, 'setup-token');
        return 'user-1';
      },
      async startPasskeyRegistration(userId) {
        assert.equal(userId, 'user-1');
        return { challenge: 'registration-challenge' };
      },
      async dashboard() {
        return {
          setupRequired: false,
          applications: [{ id: 'app-1', name: 'App', description: 'Main app' }],
          groups: [{ id: 'group-1', applicationId: 'app-1', name: 'api' }],
          profiles: [{ id: 'profile-1', groupId: 'group-1', name: 'default', activeVersionId: null }],
          plugins: [{
            id: 'service-plugin',
            org: '@bsb',
            name: 'service-api',
            pluginId: 'service-api',
            packageName: '@bsb/service-api',
            version: '1.0.0',
            kind: 'service',
            source: 'manual',
          }, {
            id: 'service-plugin-upload',
            org: '@bsb',
            name: 'service-api',
            pluginId: 'service-api',
            packageName: '@bsb/service-api',
            version: '1.1.0',
            kind: 'service',
            source: 'upload',
          }, {
            id: 'root-plugin',
            org: '_',
            name: 'syslog-client',
            pluginId: 'syslog-client',
            packageName: '@bsb/syslog-client',
            version: '1.0.0',
            kind: 'service',
            source: 'manual',
          }, {
            id: 'bp-theme-old',
            org: 'betterportal',
            name: 'service-betterportal-theme-bootstrap1',
            pluginId: 'service-betterportal-theme-bootstrap1',
            packageName: '@betterportal/theme-bootstrap1',
            version: '10.0.8',
            kind: 'service',
            source: 'registry',
          }, {
            id: 'config-plugin',
            org: '@bsb',
            name: 'config-vault',
            pluginId: 'config-vault',
            packageName: '@bsb/config-vault',
            version: '1.0.0',
            kind: 'config',
            source: 'manual',
          }],
          pluginUsage: {
            'service-plugin': { count: 1, locations: ['draft:profile-1/services/api'] },
            'root-plugin': { count: 0, locations: [] },
          },
          pluginPublishers: [{
            pluginId: 'service-api',
            org: '@bsb',
            name: 'service-api',
            packageName: '@bsb/service-api',
            kind: 'service',
            tokenId: 'pub-service-api',
            createdAt: '2026-01-01T00:00:00.000Z',
            rotatedAt: '2026-01-01T00:00:00.000Z',
          }],
          runtimeKeys: [],
        };
      },
      async updateApplication(userId, id, name, description) {
        calls.push(['updateApplication', userId, id, name, description]);
      },
      async deleteApplication(userId, id) {
        calls.push(['deleteApplication', userId, id]);
      },
      async updateGroup(userId, id, applicationId, name) {
        calls.push(['updateGroup', userId, id, applicationId, name]);
      },
      async deleteGroup(userId, id) {
        calls.push(['deleteGroup', userId, id]);
      },
      async createDeployment(userId, applicationId, name) {
        calls.push(['createDeployment', userId, applicationId, name]);
        return {
          group: { id: 'group-2', applicationId, name },
          profile: { id: 'profile-2', groupId: 'group-2', name: 'default' },
        };
      },
      async updateProfile(userId, id, groupId, name) {
        calls.push(['updateProfile', userId, id, groupId, name]);
      },
      async deleteProfile(userId, id) {
        calls.push(['deleteProfile', userId, id]);
      },
      async createPlugin(userId, input) {
        calls.push(['createPlugin', userId, input.pluginId, input.version, input.packageName]);
        return { id: 'imported-plugin', createdAt: '2026-01-01T00:00:00.000Z', ...input };
      },
      async createPrivatePlugin(userId, input) {
        calls.push(['createPrivatePlugin', userId, input.schemaFileName ?? input.manifestFileName]);
        throw new Error('Schema version is required');
      },
      async publishPrivatePlugin(token, input) {
        calls.push(['publishPrivatePlugin', token, input.name, input.version, input.language, input.package]);
        return { status: 'published', plugin: { version: input.version } };
      },
      async deletePlugin(userId, id) {
        calls.push(['deletePlugin', userId, id]);
      },
      async cleanupUnusedImportedPlugins(userId) {
        calls.push(['cleanupUnusedImportedPlugins', userId]);
        return 1;
      },
      async cleanupUnusedPlugins(userId) {
        calls.push(['cleanupUnusedPlugins', userId]);
        return 2;
      },
      async resolveRuntimeConfig(_keyId, _secret, obs) {
        runtimeTraceIds.push(obs.trace.t);
        throw new Error('database exploded');
      },
      async deploymentProfile(profileId) {
        assert.equal(profileId, 'profile-1');
        const pluginCatalog = [{
          id: 'plugin-1',
          org: '@bsb',
          name: 'service-api',
          pluginId: 'service-api',
          packageName: '@bsb/service-api',
          version: '1.0.0',
          kind: 'service',
          source: 'manual',
          configSchema: {
            root: {
              kind: 'object',
              properties: {
                host: { kind: 'string', metadata: { description: 'HTTP host', 'bsb.pveOverridable': true } },
                network: { kind: 'object', properties: { retry: { kind: 'object', properties: { attempts: { kind: 'int', default: 3 } } } } },
                ...rabbitIdentity.export('extended').root.properties,
                port: { kind: 'int32', default: 3200, metadata: { description: 'HTTP port' } },
                enabled: { kind: 'bool', metadata: { description: 'Feature enabled' } },
                token: { kind: 'optional', inner: { kind: 'string' }, metadata: { description: 'Optional token' } },
                credentials: { kind: 'optional', schema: { kind: 'record', values: { kind: 'string', metadata: { sensitive: true } } } },
                tags: { kind: 'array', items: { kind: 'string' }, metadata: { description: 'Tags' } },
                headers: { kind: 'record', valueSchema: { kind: 'string' }, metadata: { description: 'Headers' } },
                bind: { kind: 'tuple', items: [{ kind: 'string' }, { kind: 'int32' }], metadata: { description: 'Bind Address' } },
                mode: { kind: 'enum', values: ['file', 'postgres'], default: 'file', metadata: { description: 'Storage mode' } },
                storage: {
                  kind: 'union',
                  schemas: [{
                    kind: 'object',
                    properties: {
                      backend: { kind: 'literal', value: 'file' },
                      configPath: { kind: 'string', minLength: 1 },
                    },
                    required: ['backend', 'configPath'],
                  }, {
                    kind: 'object',
                    properties: {
                      backend: { kind: 'literal', value: 'postgres' },
                      connectionString: { kind: 'string', minLength: 1 },
                    },
                    required: ['backend', 'connectionString'],
                  }],
                  default: { backend: 'file', configPath: './config.yaml' },
                },
              },
            },
          },
          eventSchema: null,
        }, {
          id: 'plugin-root',
          org: '_',
          name: 'syslog-client',
          pluginId: 'syslog-client',
          packageName: '@bsb/syslog-client',
          version: '1.0.0',
          kind: 'service',
          source: 'manual',
          configSchema: null,
          eventSchema: null,
        }, {
          id: 'plugin-config',
          org: '@bsb',
          name: 'config-vault',
          pluginId: 'config-vault',
          packageName: '@bsb/config-vault',
          version: '1.0.0',
          kind: 'config',
          source: 'manual',
          configSchema: null,
          eventSchema: null,
        }];
        const oauthPlugin = {
          ...pluginCatalog[0],
          id: 'plugin-oauth',
          name: 'service-oauth',
          pluginId: 'service-oauth',
          packageName: '@bsb/service-oauth',
          configSchema: { root: {
            kind: 'object',
            properties: {
              appsOAuth: { kind: 'optional', inner: {
                kind: 'object',
                required: ['databaseUrl', 'encryption'],
                properties: {
                  databaseUrl: { kind: 'string', pattern: '^postgresql://', metadata: { sensitive: true } },
                  encryption: {
                    kind: 'object', metadata: { sensitive: true }, required: ['key'],
                    properties: { key: { kind: 'string', minLength: 4 } },
                  },
                  extra: { kind: 'optional', inner: { kind: 'string', minLength: 4 } },
                },
              } },
              port: { kind: 'int32', min: 1, default: 3200 },
              filingRetentionPolicies: {
                kind: 'array', default: [],
                items: {
                  kind: 'object', unknownKeys: 'reject', required: ['id', 'minimumDays', 'requiredRoles'],
                  properties: {
                    id: { kind: 'string', minLength: 1, maxLength: 160, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$' },
                    minimumDays: { kind: 'int', min: 1, max: 365000 },
                    requiredRoles: {
                      kind: 'array', minItems: 1, maxItems: 4,
                      items: { kind: 'enum', values: ['plan', 'summary', 'record-of-advice', 'workbook'] },
                    },
                  },
                },
              },
              matrix: {
                kind: 'array', default: [[2, 'two']],
                items: { kind: 'array', items: { kind: 'enum', values: [2, 'two'] } },
              },
            },
          } },
        };
        const pinned = { ...pluginCatalog[0], id: 'api-pinned', version: '0.9.0' };
        pluginCatalog.push(pinned);
        pluginCatalog.push(oauthPlugin, { ...oauthPlugin, id: 'plugin-oauth-latest', version: '1.1.0' });
        return {
          application: { id: 'app-1', name: 'App', description: 'Main app' },
          group: { id: 'group-1', applicationId: 'app-1', name: 'api' },
          profile: { id: 'profile-1', groupId: 'group-1', name: 'default', activeVersionId: null },
          profiles: [{ id: 'profile-1', groupId: 'group-1', name: 'default', activeVersionId: null }],
          allProfiles: [
            { id: 'profile-1', groupId: 'group-1', name: 'default', activeVersionId: null },
            { id: 'profile-2', groupId: 'group-2', name: 'staging', activeVersionId: null },
            { id: 'other-node', groupId: 'group-3', name: 'prod', language: 'nodejs' },
            { id: 'other-python', groupId: 'group-3', name: 'prod', language: 'python' },
          ],
          allApplicationProfiles: [{ id: 'app-profile-1', applicationId: 'app-1', name: 'default' }, { id: 'other-shared', applicationId: 'app-2', name: 'prod' }],
          groups: [
            { id: 'group-1', applicationId: 'app-1', name: 'api' },
            { id: 'group-2', applicationId: 'app-1', name: 'worker' },
            { id: 'group-3', applicationId: 'app-2', name: 'remote' },
          ],
          applications: [{ id: 'app-1', name: 'App', description: 'Main app' }, { id: 'app-2', name: 'Other App' }],
          applicationProfiles: [{ id: 'app-profile-1', applicationId: 'app-1', name: 'default', activeVersionId: null }],
          plugins: pluginCatalog,
          draft: { observable: {}, events: {}, services: {
            api: { plugin: 'service-api', enabled: true, autoPinned: true, allowEnvOverrides: true, pveConsent: overrideReview(pluginCatalog[0]), config: { credentials: { api: 'must-stay-secret' } } },
            pinned: { plugin: 'service-api', version: pinned.version, override: true, allowEnvOverrides: true, pveConsent: overrideReview(pinned) },
            worker: { plugin: 'service-api', enabled: false },
            oauth: { plugin: 'service-oauth', version: '1.0.0', enabled: true, config: {
              appsOAuth: { databaseUrl: 'postgresql://must-stay-secret', encryption: { key: 'must-stay-secret' } },
              filingRetentionPolicies: [{ id: 'existing', minimumDays: 30, requiredRoles: ['summary'] }],
            } },
          } },
          inheritedDraft: { observable: {}, events: {}, services: {
            shared: { plugin: 'service-api', enabled: true, config: { host: 'shared' } },
            pinned: { plugin: 'service-api', version: '1.0.0', enabled: true },
          } },
          configState: { state: 'draft-only', draftUpdatedAt: '2026-01-03T00:00:00.000Z', publishedAt: null },
          inheritedConfigState: { state: 'published', draftUpdatedAt: '2026-01-02T00:00:00.000Z', publishedAt: '2026-01-02T00:00:00.000Z' },
          runtimeKeys: [{ id: 'vk_old', name: 'api-default', profileId: 'profile-1', groupId: 'group-1', applicationId: 'app-1', containerName: null, revokedAt: null }],
        };
      },
      async applicationProfile(applicationId, profileName) {
        assert.equal(applicationId, 'app-1');
        assert.equal(profileName, 'default');
        return {
          application: { id: 'app-1', name: 'App', description: 'Main app' },
          applicationProfile: { id: 'app-profile-1', applicationId: 'app-1', name: 'default', activeVersionId: null },
          applicationProfiles: [{ id: 'app-profile-1', applicationId: 'app-1', name: 'default', activeVersionId: null }],
          allApplicationProfiles: [
            { id: 'app-profile-1', applicationId: 'app-1', name: 'default' },
            { id: 'app-profile-2', applicationId: 'app-2', name: 'staging' },
          ],
          allProfiles: [{ id: 'profile-2', groupId: 'group-2', name: 'default' }, { id: 'other-csharp', groupId: 'group-2', name: 'native', language: 'csharp' }],
          applications: [{ id: 'app-1', name: 'App' }, { id: 'app-2', name: 'Other App' }],
          groups: [{ id: 'group-2', applicationId: 'app-2', name: 'worker' }],
          plugins: [{
            id: 'plugin-1',
            org: '@bsb',
            name: 'service-api',
            pluginId: 'service-api',
            packageName: '@bsb/service-api',
            version: '1.0.0',
            kind: 'service',
            source: 'manual',
            configSchema: { root: { kind: 'object', properties: { host: { kind: 'string' } } } },
            eventSchema: null,
          }, ...['nodejs', 'csharp'].flatMap(language => ['1.0.0', '2.0.0'].map(version => ({
            id: `shared-${language}-${version}`, org: 'acme', name: 'Shared', pluginId: 'service-shared', language,
            packageName: '', version, kind: 'service', source: 'manual', eventSchema: null,
            configSchema: { root: { kind: 'object', properties: { token: { kind: 'string', metadata: { sensitive: language === 'csharp' } } } } },
          })))],
          draft: { observable: {}, events: {}, services: {
            shared: { plugin: 'service-api', enabled: true, config: { host: 'shared' } },
            native: { plugin: 'service-shared', language: 'csharp', version: '1.0.0', enabled: true, config: { token: 'native-secret-must-not-appear' } },
            legacy: { plugin: 'service-shared', version: '1.0.0', enabled: true, config: { token: 'public-node-value' } },
          } },
          configState: { state: 'draft-pending', draftUpdatedAt: '2026-01-03T00:00:00.000Z', publishedAt: '2026-01-02T00:00:00.000Z' },
        };
      },
      async saveProfileDraft(userId, profileId, config) {
        calls.push(['saveProfileDraft', userId, profileId, config]);
      },
      async createProfileRuntimeKey(userId, input) {
        calls.push(['createProfileRuntimeKey', userId, input.profileId, input.name, input.containerName]);
        return { keyId: 'vk_new', secret: 'vs_new' };
      },
      async upsertProfilePlugin(userId, input) {
        if (input.name === 'stale') throw new Error('Review the current plugin override fields before enabling overrides');
        if (input.config?.databaseUrl === 'invalid') {
          const { ValidationError } = await import('anyvali');
          throw new ValidationError([{
            code: 'invalid_string',
            path: ['config', 'databaseUrl'],
            message: 'String does not match pattern: ^postgres(?:ql)?://[^\\s]+$',
            expected: '^postgres(?:ql)?://[^\\s]+$',
            received: input.config.databaseUrl,
          }]);
        }
        calls.push(['upsertProfilePlugin', userId, input.profileId, input.section, input.name, input.plugin, input.config]);
      },
      async removeProfilePlugin(userId, input) {
        calls.push(['removeProfilePlugin', userId, input.profileId, input.section, input.name]);
      },
      async copyProfilePlugin(userId, input) {
        if (input.targetProfileId === 'changed-draft') throw new Error('Draft changed; reload before copying');
        calls.push(['copyProfilePlugin', userId, input.sourceProfileId, input.targetProfileId, input.section, input.name, input.overwrite, input.sourceType, input.targetType]);
      },
      async upsertApplicationProfilePlugin(userId, input) {
        calls.push(['upsertApplicationProfilePlugin', userId, input.applicationProfileId, input.section, input.name, input.plugin, input.config]);
      },
      async removeApplicationProfilePlugin(userId, input) {
        calls.push(['removeApplicationProfilePlugin', userId, input.applicationProfileId, input.section, input.name]);
      },
      async publishApplicationProfileDraft(userId, applicationProfileId) {
        calls.push(['publishApplicationProfileDraft', userId, applicationProfileId]);
        return { versionId: 'app-version-1', version: 1 };
      },
      async rotateProfileRuntimeKey(userId, input) {
        calls.push(['rotateProfileRuntimeKey', userId, input.keyId]);
        return { keyId: 'vk_rotated', secret: 'vs_rotated' };
      },
      async userProfile() {
        return {
          user: { id: 'user-1', email: 'admin@example.com', createdAt: '2026-01-01T00:00:00.000Z' },
          authMethods: [{ id: 'method-1', label: 'Laptop', credentialId: 'credential-1234567890', createdAt: '2026-01-02T00:00:00.000Z' }],
        };
      },
    },
  });

  try {
    await server.start();
    const loginPage = await fetch(`http://127.0.0.1:${port}/login`);
    const loginHtml = await loginPage.text();
    assert.equal(loginPage.status, 200);
    assert.match(loginHtml, /id="setup-totp-form" aria-labelledby="setup-totp-heading" aria-describedby="setup-totp-help login-status"/);
    assert.match(loginHtml, /id="login-totp-form" aria-labelledby="login-totp-heading" aria-describedby="login-totp-help login-status"/);
    assert.match(loginHtml, /id="login-status" class="status" aria-live="polite"/);
    assert.doesNotMatch(loginHtml, /prompt\(/);

    const response = await fetch(`http://127.0.0.1:${port}/login/start`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.com', password: 'password', totpCode: '123456' }),
    });
    assert.equal(response.status, 200);
    const setupCookie = response.headers.get('set-cookie')?.match(/vault_passkey_setup=[^;]+/)?.[0] ?? '';
    assert.match(setupCookie, /vault_passkey_setup=/);
    assert.deepEqual(await response.json(), { status: 'passkey_setup_required', redirect: '/passkeys/setup' });

    const passkeySetup = await fetch(`http://127.0.0.1:${port}/passkeys/setup`, {
      headers: { cookie: setupCookie },
    });
    assert.equal(passkeySetup.status, 200);
    assert.match(await passkeySetup.text(), /Register Passkey/);

    const unrelatedUnauthorized = await fetch(`http://127.0.0.1:${port}/favicon.ico`, {
      headers: { cookie: setupCookie },
      redirect: 'manual',
    });
    assert.equal(unrelatedUnauthorized.status, 302);
    assert.doesNotMatch(unrelatedUnauthorized.headers.get('set-cookie') ?? '', /vault_passkey_setup=/);

    const passkeyOptions = await fetch(`http://127.0.0.1:${port}/api/passkeys/register/options`, {
      method: 'POST',
      headers: { cookie: setupCookie },
    });
    assert.equal(passkeyOptions.status, 200);
    assert.deepEqual(await passkeyOptions.json(), { challenge: 'registration-challenge' });

    const unauthorizedPasskey = await fetch(`http://127.0.0.1:${port}/api/passkeys/register/options`, {
      method: 'POST',
      redirect: 'manual',
    });
    assert.equal(unauthorizedPasskey.status, 401);
    assert.match(unauthorizedPasskey.headers.get('content-type') ?? '', /application\/json/);
    assert.deepEqual(await unauthorizedPasskey.json(), {
      code: 'AUTHENTICATION_REQUIRED',
      message: 'Authentication required',
    });

    const profile = await fetch(`http://127.0.0.1:${port}/profile`, {
      headers: { cookie: 'vault_session=session; vault_csrf=csrf-token' },
    });
    const profileHtml = await profile.text();
    assert.equal(profile.status, 200);
    assert.match(profileHtml, /Paired Authentication Methods/);
    assert.match(profileHtml, /credential\.\.\.567890/);

    const overview = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { cookie: 'vault_session=session; vault_csrf=csrf-token' },
    });
    const overviewHtml = await overview.text();
    assert.equal(overview.status, 200);
    assert.doesNotMatch(overviewHtml, /Use the JSON API/);

    const anyValiModule = await fetch(`http://127.0.0.1:${port}/assets/anyvali/index.js`);
    assert.equal(anyValiModule.status, 200);
    assert.match(anyValiModule.headers.get('content-type') ?? '', /text\/javascript/);
    assert.match(await anyValiModule.text(), /function importSchema/);
    const anyValiFormsModule = await fetch(`http://127.0.0.1:${port}/assets/anyvali/forms/index.js`);
    assert.equal(anyValiFormsModule.status, 200);
    assert.match(await anyValiFormsModule.text(), /function createFormBindings/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/assets/anyvali/package.json`)).status, 404);

    const applications = await fetch(`http://127.0.0.1:${port}/applications`, {
      headers: { cookie: 'vault_session=session; vault_csrf=csrf-token' },
    });
    const applicationsHtml = await applications.text();
    assert.match(applicationsHtml, /\/api\/applications\/update/);
    assert.match(applicationsHtml, /\/api\/applications\/delete/);
    assert.match(applicationsHtml, /Deployment Group Config/);

    const blockedPage = await fetch(`http://127.0.0.1:${port}/auth-blocks`, {
      headers: { cookie: 'vault_session=session' },
    });
    assert.equal(blockedPage.status, 200);
    const blockedHtml = await blockedPage.text();
    assertScriptsParse(blockedHtml);
    assert.match(blockedHtml, /Active auth blocks \(1\)/);
    assert.match(blockedHtml, /login:&lt;script&gt;example&lt;\/script&gt;/);
    assert.match(blockedHtml, /Force Clear/);
    assert.match(blockedHtml, /2026-09-10T22:00:00.000Z/);
    const anonymousBlockedPage = await fetch(`http://127.0.0.1:${port}/auth-blocks`, { redirect: 'manual' });
    assert.equal(anonymousBlockedPage.status, 302);
    const clearUrl = `http://127.0.0.1:${port}/api/auth-blocks/clear`;
    const clearBody = JSON.stringify({ subjectHash: 'A'.repeat(43) });
    for (const [headers, expected] of [[{}, 401], [{ cookie: 'vault_session=session' }, 403], [{ cookie: 'vault_session=session', 'x-csrf-token': 'csrf-token' }, 200]]) {
      const cleared = await fetch(clearUrl, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: clearBody });
      assert.equal(cleared.status, expected);
      if (expected !== 200) assert.equal(authBlocks.length, 1);
    }
    assert.deepEqual(calls.at(-1), ['clearAuthenticationBlock', 'user-1', 'A'.repeat(43)]);
    assert.equal((await fetch(clearUrl, { redirect: 'manual' })).status, 405);
    const invalidClear = await fetch(clearUrl, { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'vault_session=session', 'x-csrf-token': 'csrf-token' }, body: JSON.stringify({ subjectHash: '../invalid' }) });
    assert.equal(invalidClear.status, 400);
    const emptyBlocks = await fetch(`http://127.0.0.1:${port}/auth-blocks`, { headers: { cookie: 'vault_session=session' } });
    assert.match(await emptyBlocks.text(), /No active authentication blocks/);

    const deployments = await fetch(`http://127.0.0.1:${port}/deployments`, {
      headers: { cookie: 'vault_session=session; vault_csrf=csrf-token' },
    });
    const deploymentsHtml = await deployments.text();
    assert.match(deploymentsHtml, /\/api\/groups\/update/);
    assert.match(deploymentsHtml, /\/api\/groups\/delete/);
    assert.match(deploymentsHtml, /\/api\/profiles\/update/);
    assert.match(deploymentsHtml, /\/api\/profiles\/delete/);
    assert.doesNotMatch(deploymentsHtml, /Create Service Group/);
    assert.match(deploymentsHtml, /Create Deployment/);

    const deployment = await fetch(`http://127.0.0.1:${port}/deployment?profileId=profile-1`, {
      headers: { cookie: 'vault_session=session; vault_csrf=csrf-token' },
    });
    const deploymentHtml = await deployment.text();
    assert.equal(deployment.status, 200);
    assertScriptsParse(deploymentHtml);
    assert.match(deploymentHtml, /Profile Config/);
    assert.match(deploymentHtml, /data-config-explorer/);
    assert.match(deploymentHtml, /data-config-source="Local config"/);
    assert.match(deploymentHtml, /data-config-source="Inherited config"/);
    assert.match(deploymentHtml, /data-config-group="network.retry"/);
    assert.ok(deploymentHtml.indexOf('data-config-explorer>') < deploymentHtml.indexOf('<h2>Create Profile'));
    assert.match(deploymentHtml, /state-badge live">Enabled/);
    assert.match(deploymentHtml, /state-badge disabled">Disabled/);
    assert.match(deploymentHtml, /state-badge disabled">Locked/);
    assert.match(deploymentHtml, /state-badge pending">ENV Overrides/);
    assert.match(deploymentHtml, /name="pveReview" value="[a-f0-9]{64}"/);
    assert.match(deploymentHtml, /Draft only/);
    assert.match(deploymentHtml, /Inherited Config/);
    assert.match(deploymentHtml, /Create Override/);
    const pinnedForm = deploymentHtml.match(/<form [^>]*data-inherited-override-form data-current-catalog-id="api-pinned">[\s\S]*?<\/form>/)?.[0];
    assert.ok(pinnedForm);
    assert.match(pinnedForm, /name="version" value="0.9.0"/);
    assert.match(pinnedForm, /data-env-override-toggle checked/);
    assert.match(pinnedForm, /name="pveReview" value="[a-f0-9]{64}"/);
    assert.match(deploymentHtml, /data-enabled-override-toggle/);
    assert.match(deploymentHtml, /data-override-path="host"/);
    assert.match(deploymentHtml, /name="overridePaths"/);
    assert.match(deploymentHtml, /name="baseConfig"/);
    assert.match(deploymentHtml, /These values come from the shared deployment group config/);
    assert.match(deploymentHtml, /Deployment Group Config/);
    assert.match(deploymentHtml, /Live/);
    assert.match(deploymentHtml, /\/api\/profile-plugins\/copy/);
    assert.doesNotMatch(deploymentHtml, /Config JSON/);
    assert.doesNotMatch(deploymentHtml, /\{"default":/);
    assert.match(deploymentHtml, /Add Plugin/);
    assert.match(deploymentHtml, /data-plugin-picker/);
    assert.doesNotMatch(deploymentHtml, /name="catalogId"/);
    assert.match(deploymentHtml, /data-version-lock/);
    assert.doesNotMatch(deploymentHtml, /name="lockVersion"/);
    assert.match(deploymentHtml, /Please correct the following/);
    assert.match(deploymentHtml, /list\.className = 'validation-errors'/);
    assert.doesNotMatch(deploymentHtml, /<select name="section"/);
    assert.match(deploymentHtml, /<input type="hidden" name="section"/);
    assert.match(deploymentHtml, /name="typeDisplay" disabled/);
    assert.match(deploymentHtml, />syslog-client 1\.0\.0 \(nodejs\)</);
    assert.doesNotMatch(deploymentHtml, /_\/syslog-client/);
    assert.doesNotMatch(deploymentHtml, />config-vault 1\.0\.0</);
    assert.match(deploymentHtml, /data-config-path="host"/);
    assert.doesNotMatch(deploymentHtml, /must-stay-secret/);
    assert.match(deploymentHtml, /data-config-path="credentials" data-kind="json" data-sensitive="true" data-secret-set="true"/);
    const storedUrl = deploymentHtml.match(/<input[^>]*data-config-path="appsOAuth\.databaseUrl"[^>]*>/)?.[0];
    assert.match(storedUrl, /\breadonly\b/);
    assert.doesNotMatch(storedUrl, /\s(required|pattern|minlength)=|\srequired[ >]/);
    assert.match(deploymentHtml, /data-optional-content hidden>/);
    assert.match(deploymentHtml, /schema-meta overrideable">overrideable/);
    assert.doesNotMatch(deploymentHtml, /declared path/);
    assert.match(deploymentHtml, /import\('\/assets\/anyvali\/index\.js'\)/);
    assert.match(deploymentHtml, /createFormBindings/);
    assert.match(deploymentHtml, /schema\.safeParse\(validationConfig\)/);
    assert.match(deploymentHtml, /setAttribute\('aria-invalid', 'true'\)/);
    assert.match(deploymentHtml, /field\.willValidate && !field\.validity\.valid/);
    assert.match(deploymentHtml, /HTTP port/);
    assert.match(deploymentHtml, /required/);
    assert.match(deploymentHtml, /default: 3200/);
    assert.match(deploymentHtml, /name="sourceType" value="deployment"/);
    assert.match(deploymentHtml, /value="shared:app-profile-1"\s*>Shared: App \/ default/);
    assert.match(deploymentHtml, /value="deployment:profile-2"/);
    assert.doesNotMatch(deploymentHtml, /value="deployment:profile-1"/);
    assert.match(deploymentHtml, /value="deployment:other-node"\s*>Deployment: Other App \/ remote \/ prod \(nodejs\)/);
    assert.match(deploymentHtml, /value="shared:other-shared"\s*>Shared: Other App \/ prod/);
    assert.doesNotMatch(deploymentHtml, /value="deployment:other-python"/);
    // Exercise server-rendered edits and the actual browser renderer used for new plugins.
    const clientSource = deploymentHtml.slice(deploymentHtml.indexOf('  const objectField = '), deploymentHtml.indexOf('  function recordRow('));
    const renderConfigFields = new Function(clientSource + '; return renderConfigFields;')();
    const renderFields = (properties, required) => renderConfigFields({ root: { kind: 'object', properties, required } }, {});
    const exampleHtml = renderFields({ credentials: { kind: 'record', values: { kind: 'string', default: 'do-not-expose', metadata: { sensitive: true } } } });
    for (const html of [deploymentHtml, exampleHtml]) {
      assert.match(html, /Example JSON structure/);
      assert.match(html, /&quot;key&quot;: &quot;REPLACE_ME&quot;/);
      assert.doesNotMatch(html, /do-not-expose/);
    }
    const escapedExample = renderFields({ values: { kind: 'tuple', items: [{ kind: 'literal', value: '</code><script>alert(1)</script>' }, { kind: 'string', metadata: { sensitive: true } }] } });
    assert.match(escapedExample, /&lt;\/code&gt;&lt;script&gt;/);
    assert.doesNotMatch(escapedExample, /<script\b/i);
    const root = rabbitIdentity.export('extended').root;
    const browserHtml = renderFields({ ...root.properties, host: { kind: 'string' } }, [...root.required, 'host']);
    for (const html of [deploymentHtml, browserHtml]) {
      for (const [key, defaultValue] of [['platformKey', 'null'], ['uniqueId', 'worker']]) {
        const label = html.match(new RegExp('<label>' + key + '[\\s\\S]*?</label>'))?.[0];
        assert.ok(label, 'Missing ' + key + ' control');
        assert.match(label, new RegExp('default: ' + defaultValue));
        assert.doesNotMatch(label, /\brequired\b|Required\./);
      }
      assert.match(html, /<input[^>]*data-config-path="host"[^>]*\brequired\b/);
    }
    const bindingSource = deploymentHtml.slice(deploymentHtml.indexOf('function activeCatalogId('), deploymentHtml.indexOf('function clearAnyValiErrors('));
    const controlPathSource = deploymentHtml.slice(deploymentHtml.indexOf('function configControlPath('), deploymentHtml.indexOf('function configElements('));
    const applyBindings = new Function('vaultPluginCatalog', 'anyValiForms', bindingSource + controlPathSource + '; return applyAnyValiBindings;')(
      { rabbit: { schema: rabbitIdentity.export('extended') } }, await import('anyvali/forms'),
    );
    const fields = Object.keys(root.properties).map(key => ({
      dataset: { configPath: key }, attributes: new Map(),
      closest() { return null; },
      hasAttribute(name) { return this.attributes.has(name); },
      setAttribute(name, value) { this.attributes.set(name, value); },
    }));
    applyBindings({
      dataset: { currentCatalogId: 'rabbit', anyvaliPrefix: 'test', anyvaliEvents: 'true' },
      querySelectorAll(selector) { return selector === '[data-config-path]' ? fields : fields.map(field => ({ dataset: { anyvaliErrorFor: field.dataset.configPath } })); },
    });
    assert.ok(fields.every(field => !field.hasAttribute('required')));
    assert.match(deploymentHtml, /data-optional-field="token"/);
    assert.match(deploymentHtml, /Enable token/);
    assert.match(deploymentHtml, /Enable this field to send it; disable it to omit it/);
    assert.match(deploymentHtml, /data-array-path="tags"/);
    assert.match(deploymentHtml, /data-record-path="headers"/);
    assert.match(deploymentHtml, /data-tuple-path="bind"/);
    assert.match(deploymentHtml, /data-config-path="mode"/);
    assert.match(deploymentHtml, /data-union-path="storage"/);
    assert.match(deploymentHtml, /backend: file/);
    assert.match(deploymentHtml, /backend: postgres/);
    assert.match(deploymentHtml, /class="plugin-card"/);
    assert.match(deploymentHtml, /\/api\/runtime-keys\/rotate/);

    const appConfig = await fetch(`http://127.0.0.1:${port}/application-config?applicationId=app-1&profile=default`, {
      headers: { cookie: 'vault_session=session; vault_csrf=csrf-token' },
    });
    const appConfigHtml = await appConfig.text();
    assert.equal(appConfig.status, 200);
    assertScriptsParse(appConfigHtml);
    assert.match(appConfigHtml, /data-config-source="Shared config"/);
    assert.match(appConfigHtml, /Deployment Group Config/);
    assert.match(appConfigHtml, /<details class="plugin-card"><summary><span>Add Shared Plugin/);
    assert.doesNotMatch(appConfigHtml, /<section><h3>Add Shared Plugin/);
    assert.match(appConfigHtml, /name="sourceType" value="shared"/);
    assert.match(appConfigHtml, /value="shared:app-profile-2"\s*>Shared: Other App \/ staging/);
    assert.match(appConfigHtml, /value="deployment:profile-2"\s*>Deployment: Other App \/ worker \/ default/);
    assert.doesNotMatch(appConfigHtml, /value="shared:app-profile-1"/);
    for (const [name, compatible, incompatible] of [['shared', 'profile-2', 'other-csharp'], ['native', 'other-csharp', 'profile-2']]) {
      const copyForm = [...appConfigHtml.matchAll(/<form data-api="\/api\/profile-plugins\/copy"[\s\S]*?<\/form>/g)]
        .map(match => match[0]).find(form => form.includes(`name="name" value="${name}"`));
      assert.ok(copyForm?.includes(`value="deployment:${compatible}"`));
      assert.ok(!copyForm.includes(`value="deployment:${incompatible}"`));
    }
    assert.doesNotMatch(appConfigHtml, /name="catalogId"/);
    assert.doesNotMatch(appConfigHtml, /name="lockVersion"/);
    assert.match(appConfigHtml, /Unpublished changes/);
    assert.match(appConfigHtml, /\/api\/application-profile-plugins/);
    assert.match(appConfigHtml, /\/api\/application-profile-publish/);
    assert.match(appConfigHtml, /data-current-catalog-id="shared-csharp-1.0.0" data-update-catalog-id="shared-csharp-2.0.0"/);
    assert.match(appConfigHtml, /data-current-catalog-id="shared-nodejs-1.0.0" data-update-catalog-id="shared-nodejs-2.0.0"/);
    assert.doesNotMatch(appConfigHtml, /native-secret-must-not-appear/);
    assert.match(appConfigHtml, /public-node-value/);

    const runtimeKeys = await fetch(`http://127.0.0.1:${port}/runtime-keys?keyId=vk_test&secret=vs_test`, {
      headers: { cookie: 'vault_session=session; vault_csrf=csrf-token' },
    });
    const runtimeKeysHtml = await runtimeKeys.text();
    assert.equal(runtimeKeys.status, 200);
    assert.doesNotMatch(runtimeKeysHtml, /apiKeyId=vk_test/);
    assert.doesNotMatch(runtimeKeysHtml, /apiSecret=vs_test/);
    assert.doesNotMatch(runtimeKeys.headers.get('content-security-policy') ?? '', /unsafe-inline/);
    assert.match(runtimeKeys.headers.get('content-security-policy') ?? '', /script-src 'self' 'nonce-/);

    const pluginsPage = await fetch(`http://127.0.0.1:${port}/plugins`, {
      headers: { cookie: 'vault_session=session; vault_csrf=csrf-token' },
    });
    const pluginsHtml = await pluginsPage.text();
    assert.equal(pluginsPage.status, 200);
    assertScriptsParse(pluginsHtml);
    assert.match(pluginsHtml, /syslog-client/);
    assert.doesNotMatch(pluginsHtml, /_\/syslog-client/);
    assert.doesNotMatch(pluginsHtml, /config-vault/);
    assert.doesNotMatch(pluginsHtml, /<option value="config">config<\/option>/);
    assert.doesNotMatch(pluginsHtml, /name="source"/);
    assert.match(pluginsHtml, /Imported/);
    assert.match(pluginsHtml, /service-worker/);
    assert.match(pluginsHtml, /Not imported/);
    assert.match(pluginsHtml, /In use/);
    assert.match(pluginsHtml, /\/api\/plugins\/delete/);
    assert.match(pluginsHtml, /Sync Imported Plugins/);
    assert.match(pluginsHtml, /Clear Unused Plugins/);
    assert.match(pluginsHtml, /Publishing credentials are also removed when no versions remain/);
    assert.match(pluginsHtml, /<th>Plugin<\/th>/);
    assert.match(pluginsHtml, /Plugin Manifest JSON/);
    assert.match(pluginsHtml, /data-plugin-batch/);
    assert.match(pluginsHtml, /required multiple/);
    assert.match(pluginsHtml, /for \(const file of files\)/);
    assert.match(pluginsHtml, /file\.name \+ ': Not uploaded - '/);
    assert.match(pluginsHtml, /data-submit-on-change/);
    const catalogRows = [...pluginsHtml.matchAll(/<tr>[\s\S]*?<\/tr>/g)].map((match) => match[0]);
    const oldPrivatePluginRow = catalogRows.find((row) => row.includes('service-api') && row.includes('<td>1.0.0</td>') && row.includes('<td>manual</td>'));
    const uploadedPrivatePluginRow = catalogRows.find((row) => row.includes('service-api') && row.includes('<td>1.1.0</td>') && row.includes('<td>upload</td>'));
    assert.ok(oldPrivatePluginRow);
    assert.ok(uploadedPrivatePluginRow);
    assert.doesNotMatch(oldPrivatePluginRow, /Rotate Publish Secret/);
    assert.match(uploadedPrivatePluginRow, /Rotate Publish Secret/);
    assert.match(uploadedPrivatePluginRow, /<button class="secondary" type="button" data-file-picker="plugin-update-service-plugin-upload">Update<\/button>/);
    assert.match(uploadedPrivatePluginRow, /hidden data-submit-on-change/);
    assert.match(pluginsHtml, /\[hidden\]\{display:none!important\}/);
    assert.match(pluginsHtml, /Vault v9\.9\.9/);
    assert.match(pluginsHtml, /BetterCorp \(PTY\) Ltd/);
    assert.match(pluginsHtml, /main\{width:100%;min-width:0;padding:24px\}/);
    assert.doesNotMatch(pluginsHtml, /max-width:1180px/);
    assert.doesNotMatch(pluginsHtml, /section\{background:var\(--panel\);border:1px solid var\(--line\)/);

    const publicationPackages = {
      nodejs: '@example/service-private', csharp: 'Example.ServicePrivate', python: 'example-service-private',
      go: 'example.com/service-private', rust: 'example-service-private', java: 'com.example:service-private',
    };
    for (const [language, packageName] of Object.entries(publicationPackages)) {
      const directPublish = await fetch(`http://127.0.0.1:${port}/api/plugins/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer bv_p_test' },
        body: JSON.stringify({
          org: 'example', name: 'service-private', version: '1.1.0', language,
          metadata: { category: 'service' }, package: { [language]: packageName },
          eventSchema: { pluginName: 'service-private', version: '1.1.0', events: {} },
        }),
      });
      assert.equal(directPublish.status, 200, `${language} publication should reach Vault`);
      assert.equal((await directPublish.json()).status, 'published');
    }

    const invalidPluginSchema = await fetch(`http://127.0.0.1:${port}/api/plugins`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'vault_session=session; vault_csrf=csrf-token',
        'x-csrf-token': 'csrf-token',
      },
      body: JSON.stringify({
        org: 'example',
        packageName: '@example/service-private',
        schemaFileName: 'service-private.json',
        schema: {},
      }),
    });
    assert.equal(invalidPluginSchema.status, 400);
    assert.match((await invalidPluginSchema.json()).message, /not a valid plugin upload: Schema version is required/);

    const manifestPluginUpload = await fetch(`http://127.0.0.1:${port}/api/plugins`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'vault_session=session; vault_csrf=csrf-token',
        'x-csrf-token': 'csrf-token',
      },
      body: JSON.stringify({
        manifestFileName: 'service-private.plugin.json',
        manifest: { id: 'service-private', version: '1.0.1', category: 'service' },
      }),
    });
    assert.equal(manifestPluginUpload.status, 400);
    assert.match((await manifestPluginUpload.json()).message, /not a valid plugin upload: Schema version is required/);
    assert.deepEqual(calls.at(-1), ['createPrivatePlugin', 'user-1', 'service-private.plugin.json']);

    const invalidRequest = await fetch(`http://127.0.0.1:${port}/api/groups`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ applicationId: '../outside', name: 'worker', unexpected: true }),
    });
    assert.equal(invalidRequest.status, 400);
    assert.match(invalidRequest.headers.get('content-type') ?? '', /application\/json/);
    const validationError = await invalidRequest.json();
    assert.equal(validationError.code, 'VALIDATION_ERROR');
    assert.match(validationError.message, /applicationId:/);
    assert.equal(validationError.issues.length, 2);
    assert.deepEqual(Object.keys(validationError.issues[0]).sort(), ['code', 'message', 'path']);
    assert.deepEqual(validationError.issues[0].path, ['applicationId']);
    assert.deepEqual(validationError.issues[1], {
      code: 'unknown_key',
      message: 'This field is not allowed',
      path: ['unexpected'],
    });
    const serializedValidationError = JSON.stringify(validationError);
    assert.doesNotMatch(serializedValidationError, /\.\.\/outside/);
    for (const issue of validationError.issues) {
      assert.equal(Object.hasOwn(issue, 'received'), false);
      assert.equal(Object.hasOwn(issue, 'expected'), false);
      assert.equal(Object.hasOwn(issue, 'meta'), false);
    }

    const wrongMethod = await fetch(`http://127.0.0.1:${port}/api/groups`);
    assert.equal(wrongMethod.status, 405);
    assert.equal((await wrongMethod.json()).code, 'METHOD_NOT_ALLOWED');

    const errorLogsBeforeValidation = logs.filter((entry) => entry.level === 'error').length;
    for (const [route, body, status, message] of [
      ['drafts', { config: { services: { api: { plugin: 'service-api', allowEnvOverrides: true } } } }, 400, /deployment plugin editor/],
      ['profile-plugins', { section: 'services', name: 'stale', plugin: 'service-api', config: {} }, 409, /Review the current plugin/],
    ]) {
      const response = await fetch(`http://127.0.0.1:${port}/api/${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json', cookie: 'vault_session=session; vault_csrf=csrf-token', 'x-csrf-token': 'csrf-token' },
        body: JSON.stringify({ profileId: 'profile-1', ...body }),
      });
      assert.equal(response.status, status);
      assert.match((await response.json()).message, message);
    }
    const invalidConfig = await fetch(`http://127.0.0.1:${port}/api/profile-plugins`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'vault_session=session; vault_csrf=csrf-token',
        'x-csrf-token': 'csrf-token',
      },
      body: JSON.stringify({
        profileId: 'profile-1', section: 'services', name: 'api', plugin: 'service-api', enabled: true,
        config: { databaseUrl: 'invalid' },
      }),
    });
    assert.equal(invalidConfig.status, 400);
    const invalidConfigError = await invalidConfig.json();
    assert.equal(invalidConfigError.code, 'VALIDATION_ERROR');
    assert.deepEqual(invalidConfigError.issues[0], {
      code: 'invalid_string',
      message: 'String does not match pattern: ^postgres(?:ql)?://[^\\s]+$',
      path: ['config', 'databaseUrl'],
    });
    assert.match(invalidConfigError.message, /config\.databaseUrl: String does not match pattern/);
    assert.equal(logs.filter((entry) => entry.level === 'error').length, errorLogsBeforeValidation);

    const runtimeFailure = await fetch(`http://127.0.0.1:${port}/runtime/config`, {
      headers: { 'x-vault-key-id': 'vk_test', 'x-vault-secret': 'vs_test' },
    });
    assert.equal(runtimeFailure.status, 500);
    assert.deepEqual(await runtimeFailure.json(), { code: 'INTERNAL_ERROR', message: 'Vault request failed' });

    await postJson(port, '/api/groups', { applicationId: 'app-1', name: 'worker' });
    await postJson(port, '/api/plugins/sync', {});
    await postJson(port, '/api/plugins/import', { org: '@bsb', name: 'service-worker', pluginId: 'service-worker', packageName: '@bsb/service-worker', version: '1.0.0', kind: 'service', configSchema: {} });
    await postJson(port, '/api/plugins/import', { org: 'betterportal', name: 'service-betterportal-theme-bootstrap1', pluginId: 'service-betterportal-theme-bootstrap1', packageName: '@betterportal/theme-bootstrap1', version: '10.0.9', kind: 'service', configSchema: {} });
    await postJson(port, '/api/plugins/delete', { id: 'root-plugin' });
    await postJson(port, '/api/plugins/cleanup', {});
    await postJson(port, '/api/drafts', { profileId: 'profile-1', config: { services: { api: { plugin: 'service-api', enabled: true } } } });
    await postJson(port, '/api/profile-plugins', { profileId: 'profile-1', section: 'services', name: 'shared', plugin: 'service-api', enabled: true, config: { host: 'service-specific' } }, 202);
    await postJson(port, '/api/profile-plugins', { profileId: 'profile-1', section: 'services', name: 'api', plugin: 'service-api', enabled: true, config: { host: '0.0.0.0', port: 3200 } }, 202);
    await postJson(port, '/api/profile-plugins/delete', { profileId: 'profile-1', section: 'services', name: 'api' });
    await postJson(port, '/api/profile-plugins/copy', { sourceProfileId: 'profile-1', targetProfileId: 'profile-2', section: 'services', name: 'api', overwrite: 'on' });
    await postJson(port, '/api/application-profile-plugins', { applicationProfileId: 'app-profile-1', section: 'services', name: 'shared', plugin: 'service-api', enabled: true, config: { host: 'shared' } }, 202);
    await postJson(port, '/api/application-profile-plugins/delete', { applicationProfileId: 'app-profile-1', section: 'services', name: 'shared' });
    await postJson(port, '/api/application-profile-publish', { applicationProfileId: 'app-profile-1' });
    await postJson(port, '/api/runtime-keys', { profileId: 'profile-1', name: 'api-default', containerName: 'api-1' });
    await postJson(port, '/api/runtime-keys/rotate', { keyId: 'vk_old' });
    await postJson(port, '/api/applications/update', { id: 'app-1', name: 'App 2', description: 'Updated' });
    await postJson(port, '/api/applications/delete', { id: 'app-1' });
    await postJson(port, '/api/groups/update', { id: 'group-1', applicationId: 'app-1', name: 'worker' });
    await postJson(port, '/api/groups/delete', { id: 'group-1' });
    await postJson(port, '/api/profiles/update', { id: 'profile-1', groupId: 'group-1', name: 'prod' });
    await postJson(port, '/api/profiles/delete', { id: 'profile-1' });
    assert.ok(registryAuthorization.length >= 2);
    assert.ok(registryAuthorization.every((value) => value === 'Bearer vault-registry-token'));
    assert.deepEqual(calls, [
      ['clearAuthenticationBlock', 'user-1', 'A'.repeat(43)],
      ...Object.entries(publicationPackages).map(([language, packageName]) =>
        ['publishPrivatePlugin', 'bv_p_test', 'service-private', '1.1.0', language, { [language]: packageName }]),
      ['createPrivatePlugin', 'user-1', 'service-private.json'],
      ['createPrivatePlugin', 'user-1', 'service-private.plugin.json'],
      ['createDeployment', 'user-1', 'app-1', 'worker'],
      ['createPlugin', 'user-1', 'service-betterportal-theme-bootstrap1', '10.0.9', '@betterportal/theme-bootstrap1'],
      ['cleanupUnusedImportedPlugins', 'user-1'],
      ['createPlugin', 'user-1', 'service-worker', '1.0.0', '@bsb/service-worker'],
      ['createPlugin', 'user-1', 'service-betterportal-theme-bootstrap1', '10.0.9', '@betterportal/theme-bootstrap1'],
      ['deletePlugin', 'user-1', 'root-plugin'],
      ['cleanupUnusedPlugins', 'user-1'],
      ['saveProfileDraft', 'user-1', 'profile-1', { services: { api: { plugin: 'service-api', enabled: true } } }],
      ['upsertProfilePlugin', 'user-1', 'profile-1', 'services', 'shared', 'service-api', { host: 'service-specific' }],
      ['upsertProfilePlugin', 'user-1', 'profile-1', 'services', 'api', 'service-api', { host: '0.0.0.0', port: 3200 }],
      ['removeProfilePlugin', 'user-1', 'profile-1', 'services', 'api'],
      ['copyProfilePlugin', 'user-1', 'profile-1', 'profile-2', 'services', 'api', true, 'deployment', undefined],
      ['upsertApplicationProfilePlugin', 'user-1', 'app-profile-1', 'services', 'shared', 'service-api', { host: 'shared' }],
      ['removeApplicationProfilePlugin', 'user-1', 'app-profile-1', 'services', 'shared'],
      ['publishApplicationProfileDraft', 'user-1', 'app-profile-1'],
      ['createProfileRuntimeKey', 'user-1', 'profile-1', 'api-default', 'api-1'],
      ['rotateProfileRuntimeKey', 'user-1', 'vk_old'],
      ['updateApplication', 'user-1', 'app-1', 'App 2', 'Updated'],
      ['deleteApplication', 'user-1', 'app-1'],
      ['updateGroup', 'user-1', 'group-1', 'app-1', 'worker'],
      ['deleteGroup', 'user-1', 'group-1'],
      ['updateProfile', 'user-1', 'profile-1', 'group-1', 'prod'],
      ['deleteProfile', 'user-1', 'profile-1'],
    ]);
    for (const [sourceType, targetType] of [['shared', 'shared'], ['shared', 'deployment'], ['deployment', 'shared'], ['deployment', 'deployment']]) {
      const sourceProfileId = sourceType === 'shared' ? 'app-profile-1' : 'profile-1';
      await postJson(port, '/api/profile-plugins/copy', {
        sourceProfileId, sourceType, target: `${targetType}:destination`,
        section: 'events', name: 'rabbit', overwrite: false,
      });
      assert.deepEqual(calls.at(-1), ['copyProfilePlugin', 'user-1', sourceProfileId, 'destination', 'events', 'rabbit', false, sourceType, targetType]);
    }
    const sharedCopyBody = { sourceProfileId: 'app-profile-1', sourceType: 'shared', target: 'shared:destination', section: 'events', name: 'rabbit' };
    const conflict = await fetch(`http://127.0.0.1:${port}/api/profile-plugins/copy`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: 'vault_session=session', 'x-csrf-token': 'csrf-token' },
      body: JSON.stringify({ ...sharedCopyBody, target: 'shared:changed-draft' }),
    });
    assert.equal(conflict.status, 409);
    for (const body of [{ sourceType: 'invalid' }, { target: 'invalid:destination' }, { target: 'shared:bad/id' }, { targetProfileId: 'ambiguous-target' }]) {
      const response = await fetch(`http://127.0.0.1:${port}/api/profile-plugins/copy`, {
        method: 'POST', headers: { 'content-type': 'application/json', cookie: 'vault_session=session', 'x-csrf-token': 'csrf-token' },
        body: JSON.stringify({ ...sharedCopyBody, ...body }),
      });
      assert.equal(response.status, 400);
    }
    const forbiddenCopy = await fetch(`http://127.0.0.1:${port}/api/profile-plugins/copy`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: 'vault_session=session' }, body: JSON.stringify(sharedCopyBody),
    });
    assert.equal(forbiddenCopy.status, 403);
    assert.ok(spans.length > 1);
    assert.equal(spans.filter((span) => span.name === 'vault.http.request').every((span) => span.ended), true);
    assert.equal(spans.filter((span) => span.name === 'vault.http.request').every((span) => typeof span.endAttributes['http.response.status_code'] === 'number'), true);
    const failedSpan = spans.find((span) => span.errors.some((entry) => entry.error.message === 'database exploded'));
    assert.ok(failedSpan);
    assert.deepEqual(runtimeTraceIds, [failedSpan.trace.t]);
    assert.equal(failedSpan.endAttributes['http.response.status_code'], 500);
    assert.ok(logs.some((entry) => entry.level === 'error' && entry.trace.t === failedSpan.trace.t && /database exploded/.test(entry.meta.error)));
  } finally {
    await server.stop();
    await new Promise((resolve) => registryServer.close(resolve));
  }
};

function assertScriptsParse(html) {
  // Syntax-check this fixture's generated inline scripts; this is not an HTML sanitizer.
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi)];
  assert.ok(scripts.length > 0, 'No inline scripts found');
  for (const script of scripts) new Function(script[1]);
}

async function postJson(port, pathname, body, expectedStatus = 200) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: 'vault_session=session; vault_csrf=csrf-token',
      'x-csrf-token': 'csrf-token',
    },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, expectedStatus, pathname);
  if (expectedStatus === 202) assert.deepEqual(await response.json(), { success: true });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (!address || typeof address === 'string') {
          reject(new Error('Could not allocate test port'));
          return;
        }
        resolve(address.port);
      });
    });
  });
}
