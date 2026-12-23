const assert = require('node:assert');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

module.exports = async ({ pluginRoot }) => {
  const vaultMod = await import(pathToFileURL(path.join(pluginRoot, 'lib/plugins/service-config-vault/vault.js')).href);
  const crypto = await import(pathToFileURL(path.join(pluginRoot, 'lib/plugins/service-config-vault/crypto.js')).href);
  const key = crypto.loadMasterKey('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=');
  const secret = 'vs_test_secret';
  const encrypted = crypto.encryptJson({
    default: {
      services: {
        api: { plugin: 'service-api', enabled: true, override: true, config: { serviceName: 'api' } },
        config: { plugin: 'betterportal/service-betterportal-config-manager', version: '10.0.5', enabled: true },
      },
    },
  }, key);
  const sharedEncrypted = crypto.encryptJson({
    default: {
      services: {
        api: { plugin: 'service-api', enabled: true, config: { url: 'https://axiom.example', serviceName: 'shared' } },
      },
    },
  }, key);
  const siblingEncrypted = crypto.encryptJson({
    default: {
      services: {
        auth: {
          plugin: 'service-auth-local',
          package: '@betterportal/auth-local',
          version: '2.0.0',
          enabled: true,
          config: { secret: 'do-not-send' },
        },
      },
      events: {
        rabbit: {
          plugin: 'events-rabbitmq',
          package: '@bsb/events-rabbitmq',
          enabled: true,
          config: { endpoint: 'amqp://secret' },
        },
      },
    },
  }, key);

  const store = {
    async authenticationAllowed() { return true; },
    async recordAuthenticationFailure() {},
    async clearAuthenticationFailures() {},
    async resolveRuntimeBinding(keyId) {
      assert.equal(keyId, 'vk_test');
      return {
        key: {
          id: 'vk_test',
          secretHash: await crypto.hashSecret(secret),
          configPluginId: 'config-vault',
        },
        application: { id: 'app-1', name: 'App' },
        group: { name: 'api' },
        profile: { id: 'profile-1', name: 'default', activeVersionId: 'version-1' },
      };
    },
    async getVersion(id) {
      if (id === 'sibling-version-1') {
        return {
          id,
          profileId: 'profile-2',
          version: 4,
          ...siblingEncrypted,
          publishedAt: new Date().toISOString(),
          publishedBy: 'admin',
        };
      }
      assert.equal(id, 'version-1');
      return {
        id,
        profileId: 'profile-1',
        version: 3,
        ...encrypted,
        publishedAt: new Date().toISOString(),
        publishedBy: 'admin',
      };
    },
    async listGroups(applicationId) {
      assert.equal(applicationId, 'app-1');
      return [
        { id: 'group-1', applicationId, name: 'api', createdAt: new Date().toISOString() },
        { id: 'group-2', applicationId, name: 'auth', createdAt: new Date().toISOString() },
      ];
    },
    async listProfiles(groupId) {
      if (groupId === 'group-1') return [{ id: 'profile-1', groupId, name: 'default', activeVersionId: 'version-1' }];
      if (groupId === 'group-2') return [{ id: 'profile-2', groupId, name: 'default', activeVersionId: 'sibling-version-1' }];
      return [];
    },
    async getApplicationProfile(applicationId, profileName) {
      assert.equal(applicationId, 'app-1');
      assert.equal(profileName, 'default');
      return { id: 'app-profile-1', applicationId, name: profileName, activeVersionId: 'app-version-1' };
    },
    async getApplicationVersion(id) {
      assert.equal(id, 'app-version-1');
      return {
        id,
        applicationProfileId: 'app-profile-1',
        version: 1,
        ...sharedEncrypted,
        publishedAt: new Date().toISOString(),
        publishedBy: 'admin',
      };
    },
    async listPlugins() {
      return [{
        id: 'plugin-1',
        org: 'betterportal',
        name: 'BetterPortal Config Manager',
        pluginId: 'service-betterportal-config-manager',
        packageName: '@betterportal/config-manager',
        version: '10.0.5',
        kind: 'service',
        source: 'registry',
        configSchema: null,
        eventSchema: null,
        createdAt: new Date().toISOString(),
      }];
    },
    async audit() {},
  };

  const vault = new vaultMod.VaultService({
    store,
    masterKey: key,
    setupCode: 'setup',
    publicUrl: 'http://localhost:8080',
  });
  const resolved = await vault.resolveRuntimeConfig('vk_test', secret);

  assert.equal(resolved.application, 'App');
  assert.equal(resolved.group, 'api');
  assert.equal(resolved.profile, 'default');
  assert.equal(resolved.version, 3);
  assert.equal(resolved.config.default.services.api.plugin, 'service-api');
  assert.equal(resolved.config.default.services.api.override, undefined);
  assert.equal(resolved.config.default.services.api.config.url, 'https://axiom.example');
  assert.equal(resolved.config.default.services.api.config.serviceName, 'api');
  assert.equal(resolved.config.default.services.config.plugin, 'service-betterportal-config-manager');
  assert.equal(resolved.config.default.services.config.package, '@betterportal/config-manager');
  assert.deepEqual(resolved.config.default.services.auth, {
    language: 'nodejs',
    plugin: 'service-auth-local',
    package: '@betterportal/auth-local',
    version: '2.0.0',
    enabled: false,
    config: {},
  });
  assert.equal(resolved.config.default.events.rabbit, undefined);
  // A legacy profile must not gain permissions when a floating catalog is upgraded.
  const catalog = {
    id: 'api-v2', org: 'example', name: 'API', pluginId: 'service-api',
    language: 'nodejs', packageName: '@example/api', kind: 'service', version: '2.0.0',
    configSchema: { root: { kind: 'object', properties: {
      serviceName: { kind: 'string', metadata: { 'bsb.pveOverridable': true } },
      url: { kind: 'string' },
    } } },
  };
  const existing = await store.listPlugins();
  store.listPlugins = async () => [...existing, catalog];
  const local = { plugin: 'service-api', enabled: true, config: { serviceName: 'api' } };
  const resolveEntry = async () => {
    Object.assign(encrypted, crypto.encryptJson({ default: { services: { api: local } } }, key));
    return (await vault.resolveRuntimeConfig('vk_test', secret)).config.default.services.api;
  };
  const legacy = { ...catalog.configSchema, extensions: { bsb: { envOverridePaths: ['url'] } } };
  assert.deepEqual(vaultMod.envOverridePathsFromSchema(legacy), []);
  Object.assign(local, { allowEnvOverrides: true, envOverridePaths: ['url'] });
  assert.equal((await resolveEntry()).envOverridePaths, undefined);
  assert.throws(() => vaultMod.assertNoDraftGrants({ services: { api: local } }), /plugin editor/);
  local.pveConsent = vaultMod.overrideReview(catalog);
  const approved = await resolveEntry();
  assert.deepEqual(approved.envOverridePaths, ['serviceName']);
  assert.equal(approved.pveConsent, undefined);
  assert.equal(approved.allowEnvOverrides, undefined);
  local.allowEnvOverrides = false;
  assert.equal((await resolveEntry()).envOverridePaths, undefined);
  local.allowEnvOverrides = true;
  catalog.configSchema.root.properties.url.metadata = { 'bsb.pveOverridable': true };
  assert.equal((await resolveEntry()).envOverridePaths, undefined);
  local.pveConsent = vaultMod.overrideReview(catalog);
  assert.deepEqual((await resolveEntry()).envOverridePaths, ['serviceName', 'url']);
  catalog.version = '3.0.0';
  assert.equal((await resolveEntry()).envOverridePaths, undefined);
  local.pveConsent = vaultMod.overrideReview(catalog);
  assert.deepEqual((await resolveEntry()).envOverridePaths, ['serviceName', 'url']);
  Object.assign(sharedEncrypted, crypto.encryptJson({ default: { services: { api: local } } }, key));
  delete local.pveConsent;
  delete local.allowEnvOverrides;
  assert.equal((await resolveEntry()).envOverridePaths, undefined);
};
