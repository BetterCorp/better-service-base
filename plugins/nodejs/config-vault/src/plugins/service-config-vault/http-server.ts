import { initConfigExplorer } from './config-explorer.js';
import { unwrapSchema, isSensitiveSchema, sensitiveSchemaPaths, schemaJsonExample } from './schema-secrets.js';
import { PLUGIN_LANGUAGES, normalizePluginLanguage, type PluginLanguage } from '@bsb/base';
import { createServer, type Server } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as av from 'anyvali';
import {
  createApp,
  createError,
  defineEventHandler,
  deleteCookie,
  getCookie,
  getHeader,
  getMethod,
  getQuery,
  getResponseStatus,
  getRequestURL,
  send,
  sendRedirect,
  setCookie,
  setResponseHeader,
  setResponseStatus,
  toNodeListener,
  type H3Event,
} from 'h3';
import type { Observable } from '@bsb/base';
import { envOverridePathsFromSchema, type VaultService } from './vault.js';
import type { RuntimeConfigDefinition, RuntimePluginDefinition } from './types.js';
import { readAndValidateBody, sanitizeValidationIssue, validatedBody } from './http-validation.js';

const anyValiBrowserRoot = dirname(fileURLToPath(import.meta.resolve('anyvali')));

const getOnlyPaths = new Set([
  '/health', '/health/live', '/health/ready', '/login', '/user-setup', '/passkeys/setup', '/',
  '/applications', '/users', '/audit', '/application-config', '/deployments', '/deployment',
  '/configs', '/runtime-keys', '/plugins', '/profile', '/auth-blocks',
]);

export interface VaultHttpOptions {
  host: string;
  port: number;
  version: string;
  publicUrl: string;
  registryUrl: string;
  registryToken?: string;
  production: boolean;
  obs: Observable;
  createTrace: (name: string, attributes?: Record<string, string | number | boolean>) => Observable;
  vault: VaultService;
}

export class VaultHttpServer {
  private readonly options: VaultHttpOptions;
  private server?: Server;

  constructor(options: VaultHttpOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.options.production && new URL(this.options.publicUrl).protocol !== 'https:') {
      throw new Error('Vault production publicUrl must use HTTPS');
    }
    const app = createApp({
      onError: async (error, event) => {
        const pathname = getRequestURL(event).pathname;
        const validationIssues = anyValiValidationIssues(error);
        const statusCode = validationIssues ? 400
          : error.statusCode && error.statusCode !== 500 ? error.statusCode
            : vaultErrorStatus(error.message);
        if (statusCode >= 500) {
          const requestObs = requestObservable(event) ?? this.options.obs;
          const loggedError = errorForObservability(error);
          requestObs.error(loggedError, { 'http.response.status_code': statusCode });
          requestObs.log.error('Vault HTTP request failed {method} {path}: {error}', {
            method: getMethod(event),
            path: pathname,
            error: errorText(loggedError),
          });
        }
        if (statusCode === 401) this.clearSessionCookies(event);
        if (pathname.startsWith('/api/') || pathname === '/runtime/config' || pathname.startsWith('/login/') ||
            pathname.startsWith('/user-setup/') || pathname === '/logout') {
          setResponseStatus(event, statusCode);
          setResponseHeader(event, 'content-type', 'application/json; charset=utf-8');
          const data = objectField(error.data) ?? {};
          const issues = Array.isArray(data.issues) ? data.issues : validationIssues;
          await send(event, JSON.stringify({
            code: typeof data.code === 'string' ? data.code : validationIssues ? 'VALIDATION_ERROR' : vaultErrorCode(statusCode),
            message: statusCode >= 500 ? 'Vault request failed' : validationIssues ? validationMessage(validationIssues) : error.message,
            ...(issues ? { issues } : {}),
            ...(data.replaceable === true ? { replaceable: true } : {}),
            ...(Array.isArray(data.diff) ? { diff: data.diff } : {}),
          }));
          return;
        }
        if (statusCode === 401) await sendRedirect(event, '/login');
      },
    });

    app.use(defineEventHandler(async (event) => {
      const pathname = getRequestURL(event).pathname;
      const method = getMethod(event);
      const requestObs = this.options.createTrace('vault.http.request', {
        'http.request.method': method,
        'url.path': pathname,
      });
      event.context.vaultRequestObs = requestObs;
      requestObs.log.info('Vault HTTP request started {method} {path}', { method, path: pathname });
      let ended = false;
      const endRequest = (aborted: boolean) => {
        if (ended) return;
        ended = true;
        const statusCode = getResponseStatus(event);
        const attrs = {
          'http.response.status_code': statusCode,
          'client.aborted': aborted,
        };
        requestObs.log.info('Vault HTTP request finished {method} {path} {statusCode}', { method, path: pathname, statusCode });
        requestObs.end(attrs);
      };
      event.node.res.once('finish', () => endRequest(false));
      event.node.res.once('close', () => {
        if (!event.node.res.writableEnded) endRequest(true);
      });
      setResponseHeader(event, 'cache-control', 'no-store');
      setResponseHeader(event, 'x-content-type-options', 'nosniff');
      setResponseHeader(event, 'referrer-policy', 'no-referrer');
      setResponseHeader(event, 'x-frame-options', 'DENY');
      setResponseHeader(event, 'permissions-policy', 'camera=(), microphone=(), geolocation=()');
      setResponseHeader(event, 'content-security-policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      if (this.options.production) setResponseHeader(event, 'strict-transport-security', 'max-age=31536000; includeSubDomains');
      if ((pathname.startsWith('/api/') && method !== 'POST') ||
          (pathname === '/runtime/config' && method !== 'GET') ||
          (pathname.startsWith('/login/') && method !== 'POST') ||
          (pathname.startsWith('/user-setup/') && method !== 'POST') ||
          (pathname === '/logout' && method !== 'POST') ||
          (pathname === '/setup' && method !== 'GET' && method !== 'POST') ||
          (getOnlyPaths.has(pathname) && method !== 'GET')) {
        throw createError({ statusCode: 405, statusMessage: 'Method not allowed', message: 'Method not allowed' });
      }
      if (method === 'POST') {
        event.context.vaultValidatedBody = await readAndValidateBody(event, pathname);
      }
      if (method === 'POST') {
        await this.options.vault.assertAuditWritable();
        let actor = 'anonymous';
        const sessionId = getCookie(event, 'vault_session');
        if (sessionId) {
          actor = await this.options.vault.requireSession(sessionId).then((session) => session.userId).catch(() => 'anonymous');
        }
        if (actor !== 'anonymous') {
          event.context.vaultMutationId = await this.options.vault.auditMutationIntent(actor, pathname);
        }
      }
    }));

    app.use('/health/live', defineEventHandler(() => ({ status: 'ok' })));
    app.use('/health/ready', defineEventHandler(async () => {
      await this.options.vault.health();
      return { status: 'ok' };
    }));
    app.use('/health', defineEventHandler(async () => {
      await this.options.vault.health();
      return { status: 'ok' };
    }));

    app.use('/assets/anyvali', defineEventHandler(async (event) => {
      const pathname = getRequestURL(event).pathname;
      const asset = pathname.slice('/assets/anyvali/'.length);
      if (!/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.js$/.test(asset)) {
        throw createError({ statusCode: 404, message: 'Asset not found' });
      }
      const path = resolve(anyValiBrowserRoot, asset);
      const source = await readFile(path, 'utf8').catch(() => {
        throw createError({ statusCode: 404, message: 'Asset not found' });
      });
      setResponseHeader(event, 'content-type', 'text/javascript; charset=utf-8');
      return send(event, source);
    }));

    app.use('/runtime/config', defineEventHandler(async (event) => {
      const keyId = getHeader(event, 'x-vault-key-id') ?? '';
      const secret = getHeader(event, 'x-vault-secret') ?? '';
      if (!/^vk_[A-Za-z0-9_-]{1,64}$/.test(keyId) || !/^vs_[A-Za-z0-9_-]{1,128}$/.test(secret)) {
        throw createError({ statusCode: 401, statusMessage: 'Invalid Vault API key', message: 'Invalid Vault API key' });
      }
      try {
        return await this.options.vault.resolveRuntimeConfig(keyId, secret, requestObservable(event) ?? this.options.obs);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Vault runtime request failed';
        const statusCode = message === 'Invalid Vault API key' ? 401
          : message.includes('Too many authentication attempts') ? 429
          : message.includes('not allowed to use') ? 403
            : message.includes('No active config version') || message.includes('was not found') ? 409
              : 500;
        throw createError({ statusCode, statusMessage: message, message, cause: error });
      }
    }));

    app.use('/setup', defineEventHandler(async (event) => {
      if (getMethod(event) === 'GET') return this.page(event, 'Vault Setup', setupForm(), 'overview', false);
      const body = await readBody<Record<string, unknown>>(event);
      const result = await this.options.vault.createFirstAdmin({
        setupCode: String(body.setupCode ?? ''),
        email: String(body.email ?? ''),
        password: String(body.password ?? ''),
        passwordConfirm: String(body.passwordConfirm ?? ''),
      });
      return this.page(event, 'Vault Setup Complete', setupComplete(result.email, result.totpSecret, result.totpUri), 'overview', false);
    }));

    app.use('/user-setup/exchange', defineEventHandler(async (event) => {
      const body = await readBody<Record<string, unknown>>(event);
      const token = String(body.token ?? '');
      const sessionToken = await this.options.vault.exchangeUserSetupToken(token);
      setCookie(event, 'vault_user_setup', sessionToken, {
        httpOnly: true,
        sameSite: 'strict',
        secure: this.options.production,
        path: '/user-setup',
        maxAge: 24 * 60 * 60,
      });
      return { success: true };
    }));

    app.use('/user-setup/start', defineEventHandler(async (event) => {
      const token = getCookie(event, 'vault_user_setup') ?? '';
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.beginInvitedUserSetup(
        token,
        String(body.password ?? ''),
        String(body.passwordConfirm ?? ''),
        String(body.label ?? ''),
      );
    }));

    app.use('/user-setup/totp', defineEventHandler(async (event) => {
      const token = getCookie(event, 'vault_user_setup') ?? '';
      const userId = await this.options.vault.setupUserId(token);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.verifyAuthMethodEnrollmentTotp(userId, String(body.methodId ?? ''), String(body.totpCode ?? ''));
    }));

    app.use('/user-setup/passkey', defineEventHandler(async (event) => {
      const token = getCookie(event, 'vault_user_setup') ?? '';
      const userId = await this.options.vault.setupUserId(token);
      const body = await readBody<Record<string, unknown>>(event);
      const credential = parseJsonObject(body.credential);
      if (!credential) throw new Error('Passkey credential is required');
      await this.options.vault.finishPasskeyRegistration(userId, credential);
      deleteCookie(event, 'vault_user_setup', { path: '/user-setup' });
      return { success: true, redirect: '/login' };
    }));

    app.use('/user-setup', defineEventHandler(async (event) => {
      if (getMethod(event) !== 'GET') return sendRedirect(event, '/user-setup');
      return this.page(event, 'Complete Vault Setup', invitedUserSetupPage(), 'profile', false);
    }));

    app.use('/login/start', defineEventHandler(async (event) => {
      const body = await readBody<Record<string, unknown>>(event);
      const result = await this.options.vault.login(
        String(body.email ?? ''),
        String(body.password ?? ''),
        String(body.totpCode ?? ''),
      );
      if (result.status === 'passkey_setup_required') {
        setCookie(event, 'vault_passkey_setup', result.setupToken, {
          httpOnly: true,
          sameSite: 'lax',
          secure: this.options.production,
          path: '/',
          maxAge: 10 * 60,
        });
        return { status: result.status, redirect: '/passkeys/setup' };
      }
      if (result.status === 'passkey_required') {
        return result;
      }
      return result;
    }));

    app.use('/login/finish', defineEventHandler(async (event) => {
      const body = await readBody<Record<string, unknown>>(event);
      const credential = parseJsonObject(body.credential);
      if (!credential) throw new Error('Passkey credential is required');
      const pending = await this.options.vault.finishLogin(String(body.challengeId ?? ''), credential);
      return { status: 'totp_required', ...pending };
    }));

    app.use('/login/totp', defineEventHandler(async (event) => {
      const body = await readBody<Record<string, unknown>>(event);
      const session = await this.options.vault.finishTotpLogin(String(body.totpToken ?? ''), String(body.totpCode ?? ''));
      setLoginCookies(event, session.sessionId, session.csrfToken, this.options.production);
      return { status: 'success', redirect: '/' };
    }));

    app.use('/login', defineEventHandler(async (event) => {
      if (getMethod(event) === 'GET') return this.page(event, 'Vault Login', loginForm(), 'overview', false);
      return sendRedirect(event, '/login');
    }));

    app.use('/passkeys/setup', defineEventHandler(async (event) => {
      if (getMethod(event) !== 'GET') return sendRedirect(event, '/passkeys/setup');
      const user = await this.passkeySetupUser(event);
      return this.page(event, 'Set Up Passkey', passkeySetupPage(), 'profile', !user.setupToken);
    }));

    app.use('/api/passkeys/register/options', defineEventHandler(async (event) => {
      const user = await this.passkeySetupUser(event);
      return this.options.vault.startPasskeyRegistration(user.userId);
    }));

    app.use('/api/passkeys/register/verify', defineEventHandler(async (event) => {
      const user = await this.passkeySetupUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      const credential = parseJsonObject(body.credential);
      if (!credential) throw new Error('Passkey credential is required');
      await this.options.vault.finishPasskeyRegistration(user.userId, credential);
      if (user.setupToken) {
        await this.options.vault.clearPasskeySetupToken(user.setupToken);
        deleteCookie(event, 'vault_passkey_setup', { path: '/' });
      }
      return { success: true, relogin: Boolean(user.setupToken), redirect: user.setupToken ? '/login' : '/' };
    }));

    app.use('/logout', defineEventHandler(async (event) => {
      if (getMethod(event) !== 'POST') return sendRedirect(event, '/');
      const user = await this.requireUser(event);
      const sessionId = getCookie(event, 'vault_session');
      if (sessionId) await this.options.vault.logout(sessionId, user.userId);
      deleteCookie(event, 'vault_session', { path: '/' });
      deleteCookie(event, 'vault_csrf', { path: '/' });
      deleteCookie(event, 'vault_passkey_setup', { path: '/' });
      return sendRedirect(event, '/login');
    }));

    app.use('/api/applications/update', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.updateApplication(
        user.userId,
        String(body.id ?? ''),
        String(body.name ?? ''),
        stringOrUndefined(body.description),
      );
      return { success: true };
    }));

    app.use('/api/applications/delete', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.deleteApplication(user.userId, String(body.id ?? ''));
      return { success: true };
    }));

    app.use('/api/applications', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.createApplication(user.userId, String(body.name ?? ''), stringOrUndefined(body.description));
    }));

    app.use('/api/groups/update', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.updateGroup(user.userId, String(body.id ?? ''), String(body.applicationId ?? ''), String(body.name ?? ''));
      return { success: true };
    }));

    app.use('/api/groups/delete', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.deleteGroup(user.userId, String(body.id ?? ''));
      return { success: true };
    }));

    app.use('/api/groups', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.createDeployment(user.userId, String(body.applicationId ?? ''), String(body.name ?? ''), normalizePluginLanguage(body.language ?? 'nodejs'));
    }));

    app.use('/api/profiles/update', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.updateProfile(user.userId, String(body.id ?? ''), String(body.groupId ?? ''), String(body.name ?? ''), body.language === undefined ? undefined : normalizePluginLanguage(body.language));
      return { success: true };
    }));

    app.use('/api/profiles/delete', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.deleteProfile(user.userId, String(body.id ?? ''));
      return { success: true };
    }));

    app.use('/api/profiles', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.createProfile(user.userId, String(body.groupId ?? ''), String(body.name ?? 'default'), normalizePluginLanguage(body.language ?? 'nodejs'));
    }));

    app.use('/api/plugins/publish', defineEventHandler(async (event) => {
      const contentLength = Number(getHeader(event, 'content-length') ?? '0');
      if (contentLength > 1024 * 1024) throw createError({ statusCode: 413, statusMessage: 'Plugin schema payload is too large' });
      const authorization = getHeader(event, 'authorization') ?? '';
      const token = /^Bearer\s+(.+)$/i.exec(authorization)?.[1] ?? '';
      const body = await readBody<Record<string, unknown>>(event);
      if (JSON.stringify(body).length > 1024 * 1024) throw createError({ statusCode: 413, statusMessage: 'Plugin schema payload is too large' });
      try {
        return await this.options.vault.publishPrivatePlugin(token, body);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Plugin publish failed';
        throw createError({ statusCode: pluginPublishStatus(message), statusMessage: message });
      }
    }));

    app.use('/api/plugins/publish-key/rotate', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      const pluginId = String(body.pluginId ?? '');
      const credential = await this.options.vault.rotatePluginPublisher(user.userId, pluginId, normalizePluginLanguage(body.language ?? 'nodejs'));
      return { ...credential, publishCommand: vaultPublishCommand(this.options.publicUrl, pluginId, credential.secret) };
    }));

    app.use('/api/plugins/publish-key/enable', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      const pluginId = String(body.pluginId ?? '');
      const credential = await this.options.vault.enablePluginPublisher(user.userId, pluginId, normalizePluginLanguage(body.language ?? 'nodejs'));
      return { ...credential, publishCommand: vaultPublishCommand(this.options.publicUrl, pluginId, credential.secret) };
    }));

    app.use('/api/plugins/import', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.createPlugin(user.userId, {
        org: String(body.org ?? '_'),
        language: normalizePluginLanguage(body.language ?? 'nodejs'),
        name: String(body.name ?? ''),
        pluginId: String(body.pluginId ?? body.name ?? ''),
        packageName: body.packageName === undefined || body.packageName === '' ? null : String(body.packageName),
        version: String(body.version ?? '0.0.0'),
        kind: parseKind(body.kind),
        source: 'registry',
        configSchema: parseJsonObject(body.configSchema) ?? null,
        eventSchema: parseJsonObject(body.eventSchema) ?? null,
      });
    }));

    app.use('/api/plugins/sync', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const dashboard = await this.options.vault.dashboard();
      const imported = dashboard.plugins.filter((plugin) => plugin.kind !== 'config' && plugin.source === 'registry');
      const groups = latestImportedPluginGroups(imported);
      let importedCount = 0;
      for (const plugin of groups) {
        const registry = await registrySearch(this.options.registryUrl, pluginDisplayName(plugin), this.options.registryToken);
        const candidate = latestRegistryCandidate(registry.filter((item) => registryCandidateMatchesPlugin(item, plugin)));
        if (!candidate || compareVersionStrings(candidate.version, plugin.version) <= 0) continue;
        await this.options.vault.createPlugin(user.userId, {
          org: candidate.org,
          name: candidate.name,
          pluginId: candidate.pluginId,
          packageName: candidate.packageName,
          language: candidate.language,
          version: candidate.version,
          kind: candidate.kind,
          source: 'registry',
          configSchema: candidate.configSchema,
          eventSchema: candidate.eventSchema,
        });
        importedCount += 1;
      }
      const cleanedCount = await this.options.vault.cleanupUnusedImportedPlugins(user.userId);
      return { success: true, imported: importedCount, cleaned: cleanedCount };
    }));

    app.use('/api/plugins/delete', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.deletePlugin(user.userId, String(body.id ?? ''));
      return { success: true };
    }));

    app.use('/api/plugins/cleanup', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      return { success: true, deleted: await this.options.vault.cleanupUnusedPlugins(user.userId) };
    }));

    app.use('/api/plugins', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      const schema = parseJsonObject(body.schema);
      const manifest = parseJsonObject(body.manifest);
      if (!schema && !manifest) throw createError({ statusCode: 400, statusMessage: 'Invalid plugin upload', message: 'Uploaded file is not a valid plugin upload: select a generated lib/schemas/{plugin-id}.plugin.json file' });
      const created = await this.options.vault.createPrivatePlugin(user.userId, {
        org: String(body.org ?? '_'),
        language: body.language === undefined ? undefined : normalizePluginLanguage(body.language),
        packageName: String(body.packageName ?? ''),
        schemaFileName: body.schemaFileName === undefined ? undefined : String(body.schemaFileName),
        schema,
        manifestFileName: body.manifestFileName === undefined ? undefined : String(body.manifestFileName),
        manifest,
        replace: body.replace === true || body.replace === 'true' || body.replace === '1' || body.replace === 'on',
      }).catch((error) => {
        const message = error instanceof Error ? error.message : 'schema validation failed';
        const statusCode = vaultErrorStatus(message);
        const data = {
          ...((error as { replaceable?: boolean }).replaceable ? { code: 'PLUGIN_IDENTITY_MISMATCH', replaceable: true } : {}),
          ...(Array.isArray((error as { diff?: unknown }).diff) ? { diff: (error as { diff: unknown }).diff } : {}),
        };
        if (statusCode === 400) {
          throw createError({ statusCode, statusMessage: 'Invalid plugin upload', message: `Uploaded file is not a valid plugin upload: ${message}`, data, cause: error });
        }
        throw createError({ statusCode, statusMessage: message, message, data, cause: error });
      });
      return {
        ...created,
        publishCommand: created.secret ? vaultPublishCommand(this.options.publicUrl, created.plugin.pluginId, created.secret) : undefined,
      };
    }));

    app.use('/api/drafts', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      const config = parseJsonObject(body.config) as RuntimeConfigDefinition | undefined;
      if (!config) throw new Error('Config must be a JSON object');
      await this.options.vault.saveProfileDraft(user.userId, String(body.profileId ?? ''), config);
      return { success: true };
    }));

    app.use('/api/publish', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.publishDraft(user.userId, String(body.profileId ?? ''));
    }));

    for (const shared of [false, true]) {
      const route = shared ? '/api/application-profile-plugins/rename' : '/api/profile-plugins/rename';
      app.use(route, defineEventHandler(async (event) => {
        const user = await this.requireUser(event);
        const body = await readBody<Record<string, unknown>>(event);
        await this.options.vault.renameConfigPlugin(user.userId, {
          profileId: String(body[shared ? 'applicationProfileId' : 'profileId'] ?? ''),
          shared,
          section: parseConfigSection(body.section),
          originalName: String(body.originalName ?? ''),
          name: String(body.name ?? ''),
        });
        return { success: true };
      }));
    }

    app.use('/api/application-profile-plugins/delete', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.removeApplicationProfilePlugin(user.userId, {
        applicationProfileId: String(body.applicationProfileId ?? ''),
        section: parseConfigSection(body.section),
        name: String(body.name ?? ''),
      });
      return { success: true };
    }));

    app.use('/api/application-profile-plugins', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.upsertApplicationProfilePlugin(user.userId, {
        applicationProfileId: String(body.applicationProfileId ?? ''),
        language: normalizePluginLanguage(body.language ?? 'nodejs'),
        section: parseConfigSection(body.section),
        name: String(body.name ?? ''),
        plugin: String(body.plugin ?? ''),
        packageName: stringOrUndefined(body.packageName) ?? null,
        version: stringOrUndefined(body.version) ?? null,
        enabled: body.enabled === true || body.enabled === 'true' || body.enabled === 'on',
        config: parseJsonObject(body.config) ?? {},
        sensitiveClearPaths: parseStringArray(body.sensitiveClearPaths),
      });
      setResponseStatus(event, 202);
      return { success: true };
    }));

    app.use('/api/application-profile-publish', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.publishApplicationProfileDraft(user.userId, String(body.applicationProfileId ?? ''));
    }));

    app.use('/api/profile-plugins/delete', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.removeProfilePlugin(user.userId, {
        profileId: String(body.profileId ?? ''),
        section: parseConfigSection(body.section),
        name: String(body.name ?? ''),
      });
      return { success: true };
    }));

    app.use('/api/profile-plugins/copy', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      const target = typeof body.target === 'string' ? body.target.split(':') : null;
      await this.options.vault.copyProfilePlugin(user.userId, {
        sourceProfileId: String(body.sourceProfileId ?? ''),
        targetProfileId: target?.[1] ?? String(body.targetProfileId ?? ''),
        sourceType: (body.sourceType ?? 'deployment') as 'deployment' | 'shared',
        targetType: target?.[0] as 'deployment' | 'shared' | undefined,
        section: parseConfigSection(body.section),
        name: String(body.name ?? ''),
        overwrite: body.overwrite === true || body.overwrite === 'true' || body.overwrite === 'on',
      });
      return { success: true };
    }));

    app.use('/api/profile-plugins', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.upsertProfilePlugin(user.userId, {
        profileId: String(body.profileId ?? ''),
        section: parseConfigSection(body.section),
        name: String(body.name ?? ''),
        plugin: String(body.plugin ?? ''),
        packageName: stringOrUndefined(body.packageName) ?? null,
        version: stringOrUndefined(body.version) ?? null,
        enabled: parseOptionalBoolean(body.enabled),
        config: parseJsonObject(body.config) ?? {},
        baseEnabled: parseOptionalBoolean(body.baseEnabled),
        baseConfig: parseJsonObject(body.baseConfig),
        overridePaths: parseStringArray(body.overridePaths),
        sensitiveClearPaths: parseStringArray(body.sensitiveClearPaths),
        allowEnvOverrides: parseOptionalBoolean(body.allowEnvOverrides),
      });
      setResponseStatus(event, 202);
      return { success: true };
    }));

    app.use('/api/runtime-keys/rotate', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.rotateProfileRuntimeKey(user.userId, {
        keyId: String(body.keyId ?? ''),
        name: stringOrUndefined(body.name),
      });
    }));

    app.use('/api/runtime-keys', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.createProfileRuntimeKey(user.userId, {
        name: String(body.name ?? ''),
        profileId: String(body.profileId ?? ''),
        containerName: body.containerName === undefined ? null : String(body.containerName),
      });
    }));

    app.use('/api/users/deactivate', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.deactivateUser(user.userId, String(body.userId ?? ''));
      return { success: true };
    }));

    app.use('/api/auth-blocks/clear', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.clearAuthenticationBlock(user.userId, String(body.subjectHash ?? ''));
      return { success: true };
    }));

    app.use('/api/users/reset', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.resetUser(user.userId, String(body.userId ?? ''));
    }));

    app.use('/api/users', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.inviteUser(user.userId, String(body.email ?? ''));
    }));

    app.use('/api/auth-methods/start', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.startAuthMethodEnrollment(user.userId, String(body.label ?? ''));
    }));

    app.use('/api/auth-methods/totp', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      return this.options.vault.verifyAuthMethodEnrollmentTotp(user.userId, String(body.methodId ?? ''), String(body.totpCode ?? ''));
    }));

    app.use('/api/auth-methods/delete', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      const body = await readBody<Record<string, unknown>>(event);
      await this.options.vault.deleteOwnAuthMethod(user.userId, String(body.methodId ?? ''));
      return { success: true };
    }));

    app.use('/applications', defineEventHandler(async (event) => {
      await this.requireUser(event);
      const dashboard = await this.options.vault.dashboard();
      return this.page(event, 'Deployment Groups', applicationsPage(dashboard), 'applications');
    }));

    app.use('/users', defineEventHandler(async (event) => {
      await this.requireUser(event);
      return this.page(event, 'Users', usersPage(await this.options.vault.users()), 'users');
    }));

    app.use('/audit', defineEventHandler(async (event) => {
      await this.requireUser(event);
      const query = getQuery(event);
      const before = Number(query.before);
      return this.page(event, 'Audit Log', auditPage(await this.options.vault.auditLog(Number.isFinite(before) ? before : undefined)), 'audit');
    }));

    app.use('/auth-blocks', defineEventHandler(async (event) => {
      await this.requireUser(event);
      return this.page(event, 'Blocked Requests', authenticationBlocksPage(await this.options.vault.authenticationBlocks()), 'auth-blocks');
    }));

    app.use('/application-config', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      await this.options.vault.assertAuditWritable();
      const query = getQuery(event);
      const applicationId = String(query.applicationId ?? '');
      const profile = String(query.profile ?? 'default');
      if (!applicationId) return sendRedirect(event, '/applications');
      const data = await this.options.vault.applicationProfile(applicationId, profile, user.userId);
      return this.page(event, 'Deployment Group Config', applicationConfigPage(data), 'applications');
    }));

    app.use('/deployments', defineEventHandler(async (event) => {
      await this.requireUser(event);
      const dashboard = await this.options.vault.dashboard();
      return this.page(event, 'Deployments', deploymentsPage(dashboard), 'deployments');
    }));

    app.use('/deployment', defineEventHandler(async (event) => {
      const user = await this.requireUser(event);
      await this.options.vault.assertAuditWritable();
      const query = getQuery(event);
      const profileId = String(query.profileId ?? '');
      if (!profileId) return sendRedirect(event, '/deployments');
      const profile = await this.options.vault.deploymentProfile(profileId, user.userId);
      return this.page(
        event,
        'Deployment',
        deploymentDetailPage(profile, {
          publicUrl: this.options.publicUrl,
          keyId: '',
          secret: '',
        }),
        'deployments',
      );
    }));

    app.use('/configs', defineEventHandler(async (event) => {
      await this.requireUser(event);
      const dashboard = await this.options.vault.dashboard();
      const firstProfile = dashboard.profiles[0];
      return firstProfile ? sendRedirect(event, `/deployment?profileId=${encodeURIComponent(firstProfile.id)}`) : sendRedirect(event, '/deployments');
    }));

    app.use('/runtime-keys', defineEventHandler(async (event) => {
      await this.requireUser(event);
      const dashboard = await this.options.vault.dashboard();
      const firstProfile = dashboard.profiles[0];
      if (firstProfile) {
        return sendRedirect(event, `/deployment?profileId=${encodeURIComponent(firstProfile.id)}`);
      }
      return this.page(
        event,
        'Container Key',
        runtimeKeysPage(dashboard, {
          publicUrl: this.options.publicUrl,
          keyId: '',
          secret: '',
        }),
        'runtime-keys',
      );
    }));

    app.use('/plugins', defineEventHandler(async (event) => {
      await this.requireUser(event);
      const query = getQuery(event);
      const dashboard = await this.options.vault.dashboard();
      const registry = await registrySearch(this.options.registryUrl, String(query.query ?? ''), this.options.registryToken);
      return this.page(event, 'Plugins', pluginsPage(dashboard, registry, String(query.query ?? '')), 'plugins');
    }));

    app.use('/profile', defineEventHandler(async (event) => {
      const session = await this.requireUser(event);
      const profile = await this.options.vault.userProfile(session.userId);
      return this.page(event, 'Profile', profilePage(profile), 'profile');
    }));

    app.use('/', defineEventHandler(async (event) => {
      if (await this.options.vault.setupRequired()) return sendRedirect(event, '/setup');
      await this.requireUser(event);
      const dashboard = await this.options.vault.dashboard();
      return this.page(event, 'Vault', overviewPage(dashboard), 'overview');
    }));

    app.use(defineEventHandler((event) => {
      setResponseStatus(event, 404);
      return this.page(event, 'Not Found', '<p>Not found.</p>');
    }));

    this.server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => {
      this.server?.listen(this.options.port, this.options.host, resolve);
    });
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close((error) => error ? reject(error) : resolve());
    });
  }

  private async requireUser(event: Parameters<typeof getCookie>[0]): Promise<{ userId: string; csrfToken: string }> {
    let session: { userId: string; csrfToken: string };
    try {
      session = await this.options.vault.requireSession(getCookie(event, 'vault_session'));
    } catch {
      this.clearSessionCookies(event);
      throw createError({
        statusCode: 401,
        statusMessage: 'Authentication required',
        message: 'Authentication required',
      });
    }
    const headerCsrf = getHeader(event, 'x-csrf-token');
    if (getMethod(event) !== 'GET' && hashToken(headerCsrf ?? '') !== session.csrfToken) {
      throw createError({
        statusCode: 403,
        statusMessage: 'Invalid CSRF token',
        message: 'Invalid CSRF token',
      });
    }
    return session;
  }

  private clearSessionCookies(event: Parameters<typeof deleteCookie>[0]): void {
    deleteCookie(event, 'vault_session', { path: '/' });
    deleteCookie(event, 'vault_csrf', { path: '/' });
  }

  private async passkeySetupUser(event: Parameters<typeof getCookie>[0]): Promise<{ userId: string; setupToken?: string }> {
    const setupToken = getCookie(event, 'vault_passkey_setup');
    if (setupToken) {
      return {
        userId: await this.options.vault.consumePasskeySetupToken(setupToken),
        setupToken,
      };
    }
    const session = await this.requireUser(event);
    return { userId: session.userId };
  }

  private page(event: Parameters<typeof setResponseHeader>[0], title: string, body: string, active: NavItem = 'overview', authenticated = true): string {
    const nonce = randomBytes(18).toString('base64url');
    setResponseHeader(event, 'content-security-policy', `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    return html(title, body, active, authenticated, this.options.version)
      .replaceAll('<script>', `<script nonce="${nonce}">`)
      .replace('<style>', `<style nonce="${nonce}">`);
  }
}

function readBody<T>(event: Parameters<typeof validatedBody>[0]): Promise<T> {
  return Promise.resolve(validatedBody(event) as T);
}

function anyValiValidationIssues(error: Error & { cause?: unknown }): ReturnType<typeof sanitizeValidationIssue>[] | undefined {
  const validationError = error instanceof av.ValidationError ? error
    : error.cause instanceof av.ValidationError ? error.cause
      : undefined;
  return validationError?.issues.map(sanitizeValidationIssue);
}

function validationMessage(issues: ReturnType<typeof sanitizeValidationIssue>[]): string {
  const issue = issues[0];
  if (!issue) return 'Request validation failed';
  const path = issue.path.reduce<string>((value, part) => typeof part === 'number'
    ? `${value}[${part}]`
    : value ? `${value}.${part}` : String(part), '');
  return `Request validation failed: ${path}${path ? ': ' : ''}${issue.message}`;
}

function vaultErrorStatus(message: string): number {
  if (/authentication required|invalid login|invalid vault api key/i.test(message)) return 401;
  if (/not authorized|not allowed to use|csrf/i.test(message)) return 403;
  if (/too many authentication attempts/i.test(message)) return 429;
  if (/not found/i.test(message)) return 404;
  if (/already exists|cannot |no longer available|no active config|no draft|draft changed|expired|replay/i.test(message)) return 409;
  if (/audit log integrity|audit.*unavailable/i.test(message)) return 503;
  if (/invalid|required|must |too short|too long|unsupported|expected|schema contains|schema exceeds/i.test(message)) return 400;
  return 500;
}

function vaultErrorCode(statusCode: number): string {
  return ({ 400: 'INVALID_REQUEST', 401: 'AUTHENTICATION_REQUIRED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 405: 'METHOD_NOT_ALLOWED', 409: 'CONFLICT', 413: 'PAYLOAD_TOO_LARGE', 429: 'RATE_LIMITED', 503: 'SERVICE_UNAVAILABLE' } as Record<number, string>)[statusCode] ?? 'INTERNAL_ERROR';
}

function requestObservable(event: H3Event): Observable | undefined {
  return event.context.vaultRequestObs as Observable | undefined;
}

function errorForObservability(error: Error & { cause?: unknown }): Error {
  return error.cause instanceof Error ? error.cause : error;
}

function errorText(error: Error): string {
  return error.stack || error.message;
}

function hashToken(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

type NavItem = 'overview' | 'applications' | 'deployments' | 'runtime-keys' | 'plugins' | 'users' | 'audit' | 'profile' | 'auth-blocks';
type DashboardData = Awaited<ReturnType<VaultService['dashboard']>>;
type UserProfileData = Awaited<ReturnType<VaultService['userProfile']>>;
type DeploymentProfileData = Awaited<ReturnType<VaultService['deploymentProfile']>>;
type ApplicationProfileData = Awaited<ReturnType<VaultService['applicationProfile']>>;
type RegistryCandidate = {
  language: PluginLanguage;
  org: string;
  name: string;
  pluginId: string;
  packageName: string | null;
  version: string;
  kind: 'service' | 'events' | 'observable' | 'config';
  configSchema: Record<string, unknown> | null;
  eventSchema: Record<string, unknown> | null;
};

function html(title: string, body: string, active: NavItem, authenticated: boolean, version: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root{--bg:#f5f7fb;--panel:#fff;--text:#15181c;--muted:#637083;--line:#d9dee8;--primary:#155eef;--danger:#b42318;--ok:#067647;--sidebar:#101828}
    *{box-sizing:border-box}
    body{font-family:Inter,ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif;margin:0;background:var(--bg);color:var(--text)}
    header{background:var(--sidebar);color:#fff;padding:14px 24px;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #1d2939}
    header a{color:#d0d5dd;text-decoration:none}
    .shell{display:grid;grid-template-columns:230px minmax(0,1fr);min-height:calc(100vh - 54px)}
    nav{background:#fff;border-right:1px solid var(--line);padding:14px}
    nav a{display:block;color:#344054;text-decoration:none;padding:9px 10px;border-radius:6px;margin:2px 0;font-weight:600;font-size:14px}
    nav a.active{background:#eaf1ff;color:#155eef}
    main{width:100%;min-width:0;padding:24px}
    section{padding:18px 0;margin:0;border-top:1px solid var(--line)}
    section:first-child,.page-head+section{border-top:0;padding-top:0}
    h1,h2,h3{margin:0 0 12px} h1{font-size:26px} h2{font-size:18px} h3{font-size:15px;color:#344054}
    label{display:block;font-size:13px;font-weight:650;color:#344054;margin:12px 0 6px}
    input,textarea,select{display:block;width:100%;margin:0 0 12px;padding:10px 11px;border:1px solid #b9c0ca;border-radius:6px;font:inherit;background:#fff}
    [hidden]{display:none!important}
    textarea{min-height:140px;font-family:ui-monospace,Consolas,monospace}
    button,.button{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:var(--primary);color:#fff;border:1px solid transparent;border-radius:6px;padding:10px 13px;font:inherit;font-weight:650;cursor:pointer;text-decoration:none;min-height:38px}
    button:hover,.button:hover{filter:brightness(.97)}
    button:disabled,.button:disabled{cursor:not-allowed;opacity:.58;filter:none}
    button.secondary,.button.secondary{background:#fff;color:#344054;border-color:var(--line)}
    button.success,.button.success{background:var(--ok);color:#fff;border-color:var(--ok)}
    button.danger,.button.danger{background:var(--danger);color:#fff;border-color:var(--danger)}
    button.ghost,.button.ghost{background:transparent;color:#344054;border-color:transparent}header button.ghost{color:#fff}
    .actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
    table{width:100%;border-collapse:collapse;font-size:14px}td,th{border-bottom:1px solid #e3e6eb;text-align:left;padding:8px;vertical-align:top}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:16px}
    .form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}
    .metric{font-size:28px;font-weight:750}.page-head{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;margin:0 0 18px}
    .inline-form{display:flex;gap:10px;align-items:end;flex-wrap:wrap}.inline-form label{min-width:190px}
    .tabs{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 16px}.tabs a{padding:8px 10px;border:1px solid var(--line);border-radius:6px;text-decoration:none;color:#344054;background:#fff;font-weight:650}.tabs a.active{background:#eaf1ff;color:#155eef;border-color:#b8cdfd}
    .muted{color:var(--muted)}.danger{color:var(--danger)}.ok{color:var(--ok)}
    .auth{max-width:480px;margin:32px auto}.stack{display:flex;flex-direction:column;gap:12px}.actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
    .status{margin-top:12px;color:var(--muted);font-size:14px}.validation-errors{display:block;margin-top:6px}.validation-errors span{display:list-item;margin-left:20px;padding:2px 0}.code{word-break:break-all;background:#f2f4f7;border:1px solid var(--line);border-radius:6px;padding:10px}
    .schema-box{border:1px solid var(--line);border-radius:6px;margin:12px 0;padding:10px}.schema-box legend{font-weight:750;color:#344054}
    .schema-help{display:block;color:var(--muted);font-size:12px;font-weight:500;margin:-6px 0 10px}.schema-help.danger{color:var(--danger)}.schema-meta{color:var(--muted);font-size:12px;font-weight:500}.schema-meta.overrideable{display:inline-block;border:1px solid #fedf89;border-radius:999px;background:#fffaeb;color:#b54708;padding:1px 6px}
    .schema-optional,.schema-override{border-left:3px solid #d0d5dd;margin:12px 0;padding-left:10px}.schema-override{border-left-color:#84c5a8}.schema-toggle{display:flex;gap:8px;align-items:center;margin:0 0 8px}.schema-toggle input{width:auto;margin:0}
    .schema-repeat{border:1px solid #edf0f5;border-radius:6px;margin:12px 0;padding:10px;background:#fbfcfe}.repeat-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;gap:8px;align-items:start}.schema-repeat[data-array-path] .repeat-row{grid-template-columns:minmax(0,1fr) auto}
    .schema-json-example pre{max-height:320px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;padding:10px;border:1px solid var(--line);border-radius:6px;background:#f9fafb;font-size:12px}
    .schema-union{border:1px solid var(--line);border-radius:6px;margin:12px 0;padding:10px;background:#fbfcfe}.schema-union-panel[hidden]{display:none}
    details.plugin-card{border:1px solid var(--line);border-radius:6px;margin:10px 0;background:#fff}details.plugin-card>summary{display:flex;justify-content:space-between;gap:12px;align-items:center;cursor:pointer;padding:12px 14px;font-weight:750;color:#344054}.plugin-card-body{border-top:1px solid var(--line);padding:14px}.chip{display:inline-flex;align-items:center;border:1px solid #d0d5dd;border-radius:999px;padding:2px 8px;font-size:12px;font-weight:650;color:#344054;background:#f9fafb}
    .callout{border:1px solid #fedf89;background:#fffaeb;color:#93370d;border-radius:6px;padding:10px 12px;margin:10px 0;font-size:13px}
    .usage-list{margin:8px 0 0;padding-left:18px}.usage-list a{color:var(--primary);text-decoration:none}.usage-list a:hover{text-decoration:underline}
    .state-badge{display:inline-flex;align-items:center;border-radius:999px;padding:3px 9px;font-size:12px;font-weight:750;border:1px solid #d0d5dd;background:#f9fafb;color:#344054}.state-badge.live{border-color:#abefc6;background:#ecfdf3;color:#067647}.state-badge.disabled{border-color:#fecdca;background:#fef3f2;color:#b42318}.state-badge.pending,.state-badge.draft{border-color:#fedf89;background:#fffaeb;color:#b54708}.state-badge.empty{border-color:#d0d5dd;background:#f9fafb;color:#637083}
    .config-explorer-ready{display:grid;grid-template-columns:260px minmax(0,1fr);border:1px solid var(--line);border-radius:8px;background:#fff;align-items:start}
    [data-config-navigation]{position:sticky;top:12px;max-height:calc(100vh - 24px);overflow:auto;padding:14px;background:#f9fafb;border-right:1px solid var(--line);border-radius:8px 0 0 8px;min-width:0}
    [data-config-navigation] label{margin-top:0}[data-config-tree] summary{padding:9px 0;cursor:pointer;font-size:13px;font-weight:700;color:#475467}
    [data-config-tree] [data-category]{margin-left:12px}[data-config-tree] button{display:block;width:100%;text-align:left;overflow-wrap:anywhere;border-radius:4px;padding:8px 10px;min-height:34px;font-size:13px;background:transparent;color:#344054;font-weight:500}
    [data-config-tree] button[aria-current="true"]{background:#eaf1ff;color:#155eef;font-weight:700}[data-config-tree] button:focus-visible{outline:2px solid var(--primary);outline-offset:-2px}
    .config-outline{margin-left:14px;border-left:1px solid var(--line)}[data-config-tree] .config-outline button{font-size:12px;color:var(--muted)}
    .config-explorer-ready .config-editors{min-width:0;padding:18px}.config-explorer-ready .config-editors section{border:0;padding:0}.config-explorer-ready .config-editors section>h3{display:none}
    .config-explorer-ready details.plugin-card{margin:0;border:0}.config-explorer-ready details.plugin-card>summary{padding:0 0 14px;flex-wrap:wrap}.config-explorer-ready .plugin-card-body{padding:14px 0 0}
    .config-context{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin:0 0 20px;padding:12px 0;border-bottom:1px solid var(--line)}.config-context>div{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
    .config-management{margin:20px 0}.config-management>summary{cursor:pointer;font-weight:650;padding:12px 0}[data-config-group]{scroll-margin-top:16px}
    @media(max-width:1100px){.config-explorer-ready{grid-template-columns:210px minmax(0,1fr)}}
    @media(max-width:760px){.config-explorer-ready{grid-template-columns:minmax(0,1fr)}[data-config-navigation]{position:static;max-height:280px;border-right:0;border-bottom:1px solid var(--line)}.repeat-row{grid-template-columns:minmax(0,1fr)}.config-explorer-ready .form-grid{grid-template-columns:minmax(0,1fr)}}
    footer{padding:14px 24px;color:var(--muted);font-size:12px;border-top:1px solid var(--line)}
    @media(max-width:760px){.shell{display:block}nav{border-right:0;border-bottom:1px solid var(--line)}main{padding:16px}.page-head{display:block}}
  </style>
</head>
<body>
  <script>
  function vaultApiError(result, fallback) {
    const error = new Error(result && result.message || fallback);
    error.issues = result && Array.isArray(result.issues) ? result.issues : [];
    error.replaceable = Boolean(result && result.replaceable);
    error.diff = result && Array.isArray(result.diff) ? result.diff : [];
    return error;
  }
  function appendReplaceAction(status, error) {
    if (!error || !error.replaceable) return;
    const form = status.closest('form[data-api]');
    if (!form) return;
    if (error.diff && error.diff.length) {
      const diff = document.createElement('pre');
      diff.className = 'code';
      diff.textContent = error.diff.map((row) => '- ' + row.field + ': ' + row.existing + '\\n+ ' + row.field + ': ' + row.uploaded).join('\\n');
      status.appendChild(diff);
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = 'Replace and migrate configs';
    button.addEventListener('click', () => {
      let replace = form.querySelector('input[name="replace"]');
      if (!replace) {
        replace = document.createElement('input');
        replace.type = 'hidden';
        replace.name = 'replace';
        form.appendChild(replace);
      }
      replace.value = 'true';
      form.requestSubmit();
    });
    status.appendChild(button);
  }
  function showVaultError(status, error, fallback) {
    if (!status) return;
    status.replaceChildren();
    status.className = 'status danger';
    status.setAttribute('role', 'alert');
    const issues = error && Array.isArray(error.issues) ? error.issues : [];
    if (!issues.length) {
      status.textContent = error instanceof Error ? error.message : fallback;
      appendReplaceAction(status, error);
      return;
    }
    const heading = document.createElement('strong');
    heading.textContent = 'Please correct the following:';
    const list = document.createElement('span');
    list.className = 'validation-errors';
    list.setAttribute('role', 'list');
    for (const issue of issues) {
      const item = document.createElement('span');
      item.setAttribute('role', 'listitem');
      const path = Array.isArray(issue.path) ? issue.path.reduce((value, part) => typeof part === 'number' ? value + '[' + part + ']' : value ? value + '.' + part : String(part), '') : '';
      item.textContent = (path ? path + ': ' : '') + (issue.message || 'Invalid value');
      list.appendChild(item);
    }
    status.append(heading, list);
    appendReplaceAction(status, error);
  }
  </script>
  <header><strong>Vault</strong>${authenticated ? '<form data-logout><button class="ghost">Logout</button></form>' : ''}</header>
  ${authenticated ? `<div class="shell">${nav(active)}<main>${body}</main></div>` : `<main>${body}</main>`}
  <footer>Vault v${escapeHtml(version)} &copy; BetterCorp (PTY) Ltd</footer>
  ${authenticated ? `<script>document.querySelector('[data-logout]').addEventListener('submit',async(event)=>{event.preventDefault();const csrf=document.cookie.split('; ').find((item)=>item.startsWith('vault_csrf='))?.split('=')[1]||'';await fetch('/logout',{method:'POST',headers:{'x-csrf-token':csrf}});location.href='/login';});</script>` : ''}
</body>
</html>`;
}

function nav(active: NavItem): string {
  const items: Array<[NavItem, string, string]> = [
    ['overview', 'Overview', '/'],
    ['applications', 'Deployment Groups', '/applications'],
    ['deployments', 'Deployments', '/deployments'],
    ['plugins', 'Plugins', '/plugins'],
    ['users', 'Users', '/users'],
    ['audit', 'Audit', '/audit'],
    ['auth-blocks', 'Blocked Requests', '/auth-blocks'],
    ['profile', 'Profile', '/profile'],
  ];
  return `<nav>${items.map(([id, label, href]) => `<a class="${id === active ? 'active' : ''}" href="${href}">${label}</a>`).join('')}</nav>`;
}

function setLoginCookies(event: Parameters<typeof setCookie>[0], sessionId: string, csrfToken: string, production: boolean): void {
  setCookie(event, 'vault_session', sessionId, {
    httpOnly: true,
    sameSite: 'lax',
    secure: production,
    path: '/',
  });
  setCookie(event, 'vault_csrf', csrfToken, {
    sameSite: 'lax',
    secure: production,
    path: '/',
  });
}

function setupForm(): string {
  return `<section class="auth"><h1>First Admin Setup</h1>
    <p class="muted">Enter the one-time setup code printed in the service logs. Vault will generate TOTP enrollment details after the admin user is created.</p>
    <form method="post">
      <label>Setup Code</label><input name="setupCode" autocomplete="one-time-code" required>
      <label>Admin Email</label><input name="email" type="email" autocomplete="username" required>
      <label>Password</label><input name="password" type="password" autocomplete="new-password" minlength="12" required>
      <label>Confirm Password</label><input name="passwordConfirm" type="password" autocomplete="new-password" minlength="12" required>
      <button>Create Admin</button>
    </form>
  </section>`;
}

function setupComplete(email: string, totpSecret: string, totpUri: string): string {
  return `<section class="auth"><h1>Admin Created</h1>
    <p>Add this TOTP secret to your authenticator app before logging in as <strong>${escapeHtml(email)}</strong>.</p>
    <p><strong>TOTP secret:</strong></p>
    <p class="code"><code>${escapeHtml(totpSecret)}</code></p>
    <p><strong>Authenticator URI:</strong></p>
    <p class="code"><code>${escapeHtml(totpUri)}</code></p>
    <p class="muted">On first login, Vault will require passkey enrollment before dashboard access.</p>
    <p><a class="button" href="/login">Continue to login</a></p>
  </section>`;
}

function invitedUserSetupPage(): string {
  return `<section class="auth"><h1>Complete Account Setup</h1>
    <p class="muted">Choose a password, then enroll one paired TOTP authenticator and passkey. Dashboard access stays blocked until all steps finish.</p>
    <form id="invited-setup-form">
      <label>Password</label><input name="password" type="password" autocomplete="new-password" minlength="12" required>
      <label>Confirm Password</label><input name="passwordConfirm" type="password" autocomplete="new-password" minlength="12" required>
      <label>Authentication Method Name</label><input name="label" placeholder="Work laptop + authenticator" maxlength="100" required>
      <button>Start Enrollment</button>
    </form>
    <div id="invited-totp" hidden>
      <p>Add this secret to your authenticator app:</p><p class="code"><code id="invited-secret"></code></p>
      <p class="code"><code id="invited-uri"></code></p>
      <form id="invited-totp-form"><label>Current 6-digit Code</label><input name="totpCode" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,}" required><button>Verify and Add Passkey</button></form>
    </div>
    <p id="invited-status" class="status"></p>
  </section>
  <script>${webauthnClientScript()}
  const setupStatus = document.getElementById('invited-status');
  const setupForm = document.getElementById('invited-setup-form');
  const totpForm = document.getElementById('invited-totp-form');
  let methodId = '';
  (async () => {
    const token = new URLSearchParams(location.hash.slice(1)).get('token');
    if (!token) return;
    const exchanged = await fetch('/user-setup/exchange', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
    history.replaceState(null, '', '/user-setup');
    if (!exchanged.ok) setupStatus.textContent = 'Setup link is invalid or expired.';
  })().catch(() => { setupStatus.textContent = 'Could not validate setup link.'; });
  setupForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const response = await fetch('/user-setup/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.fromEntries(new FormData(setupForm).entries())) });
      const result = await response.json();
      if (!response.ok) throw vaultApiError(result, 'Could not start setup');
      methodId = result.methodId;
      document.getElementById('invited-secret').textContent = result.totpSecret;
      document.getElementById('invited-uri').textContent = result.totpUri;
      document.getElementById('invited-totp').hidden = false;
      setupForm.hidden = true;
    } catch (error) { showVaultError(setupStatus, error, 'Setup failed'); }
  });
  totpForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      setupStatus.textContent = 'Verifying TOTP...';
      const code = new FormData(totpForm).get('totpCode');
      const optionsRes = await fetch('/user-setup/totp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ methodId, totpCode: code }) });
      const options = await optionsRes.json();
      if (!optionsRes.ok) throw vaultApiError(options, 'Invalid TOTP code');
      const credential = await navigator.credentials.create({ publicKey: publicKeyCreationToBrowser(options) });
      const verifyRes = await fetch('/user-setup/passkey', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ credential: credentialToJSON(credential) }) });
      const result = await verifyRes.json();
      if (!verifyRes.ok) throw vaultApiError(result, 'Passkey registration failed');
      location.href = result.redirect || '/login';
    } catch (error) { showVaultError(setupStatus, error, 'Setup failed'); }
  });
  </script>`;
}

function loginForm(): string {
  return `<section class="auth"><h1>Login</h1>
    <p class="muted">Vault verifies your password, then passkey, then the TOTP paired with that passkey.</p>
    <form id="login-form" aria-describedby="login-status">
      <label for="login-email">Email</label><input id="login-email" name="email" type="email" autocomplete="username" required>
      <label for="login-password">Password</label><input id="login-password" name="password" type="password" autocomplete="current-password" required>
      <div class="actions"><button>Continue</button></div>
      <p id="login-status" class="status" aria-live="polite"></p>
    </form>
    <div id="setup-totp-panel" hidden>
      <h2 id="setup-totp-heading">Verify authenticator</h2>
      <p id="setup-totp-help" class="muted">Enter the current code from your authenticator to finish initial passkey setup.</p>
      <form id="setup-totp-form" aria-labelledby="setup-totp-heading" aria-describedby="setup-totp-help login-status">
        <label for="setup-totp-code">One-time code</label><input id="setup-totp-code" name="totpCode" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,}" required>
        <div class="actions"><button>Continue to passkey setup</button></div>
      </form>
    </div>
    <div id="login-totp-panel" hidden>
      <h2 id="login-totp-heading">Verify authenticator</h2>
      <p id="login-totp-help" class="muted">Enter the current code paired with <strong id="login-totp-method"></strong>.</p>
      <form id="login-totp-form" aria-labelledby="login-totp-heading" aria-describedby="login-totp-help login-status">
        <label for="login-totp-code">One-time code</label><input id="login-totp-code" name="totpCode" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,}" required>
        <div class="actions"><button>Finish login</button></div>
      </form>
    </div>
  </section>
  <script>${webauthnClientScript()}
  const loginFormEl = document.getElementById('login-form');
  const loginStatus = document.getElementById('login-status');
  const setupTotpPanel = document.getElementById('setup-totp-panel');
  const setupTotpForm = document.getElementById('setup-totp-form');
  const setupTotpCode = document.getElementById('setup-totp-code');
  const loginTotpPanel = document.getElementById('login-totp-panel');
  const loginTotpForm = document.getElementById('login-totp-form');
  const loginTotpCode = document.getElementById('login-totp-code');
  const loginTotpMethod = document.getElementById('login-totp-method');
  let pendingLoginData = null;
  let pendingTotpToken = null;
  function showTotp(panel, input) {
    panel.hidden = false;
    input.value = '';
    input.focus();
  }
  loginFormEl.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      loginStatus.textContent = 'Checking credentials...';
      setupTotpPanel.hidden = true;
      loginTotpPanel.hidden = true;
      const data = Object.fromEntries(new FormData(loginFormEl).entries());
      const started = await fetch('/login/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
      const result = await started.json();
      if (!started.ok) throw vaultApiError(result, 'Login failed');
      if (result.status === 'totp_setup_verification_required') {
        pendingLoginData = data;
        loginStatus.textContent = 'Enter your authenticator code to finish initial passkey setup.';
        showTotp(setupTotpPanel, setupTotpCode);
        return;
      }
      if (result.status === 'passkey_setup_required') {
        location.href = result.redirect;
        return;
      }
      if (result.status === 'passkey_required') {
        loginStatus.textContent = 'Use your passkey to finish login...';
        const credential = await navigator.credentials.get({ publicKey: publicKeyRequestToBrowser(result.options) });
        const finished = await fetch('/login/finish', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ challengeId: result.challengeId, credential: credentialToJSON(credential) }),
        });
        const done = await finished.json();
        if (!finished.ok) throw vaultApiError(done, 'Passkey login failed');
        pendingTotpToken = done.totpToken;
        loginTotpMethod.textContent = done.methodLabel || 'this passkey';
        loginStatus.textContent = 'Enter the authenticator code paired with ' + loginTotpMethod.textContent + '.';
        showTotp(loginTotpPanel, loginTotpCode);
        return;
      }
    } catch (error) {
      showVaultError(loginStatus, error, 'Login failed');
      return;
    }
  });
  setupTotpForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      if (!pendingLoginData) throw new Error('Start login again');
      loginStatus.textContent = 'Checking authenticator code...';
      const totpCode = new FormData(setupTotpForm).get('totpCode');
      const retry = await fetch('/login/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...pendingLoginData, totpCode }) });
      const setup = await retry.json();
      if (!retry.ok) throw vaultApiError(setup, 'Invalid TOTP code');
      if (setup.status !== 'passkey_setup_required') throw new Error('Could not start passkey setup');
      location.href = setup.redirect;
    } catch (error) {
      showVaultError(loginStatus, error, 'TOTP verification failed');
    }
  });
  loginTotpForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      if (!pendingTotpToken) throw new Error('Use your passkey again');
      loginStatus.textContent = 'Checking authenticator code...';
      const totpCode = new FormData(loginTotpForm).get('totpCode');
      const completed = await fetch('/login/totp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ totpToken: pendingTotpToken, totpCode }),
      });
      const login = await completed.json();
      if (!completed.ok) throw vaultApiError(login, 'TOTP login failed');
      location.href = login.redirect || '/';
    } catch (error) {
      showVaultError(loginStatus, error, 'TOTP login failed');
    }
  });
  </script>`;
}

function passkeySetupPage(): string {
  return `<section class="auth"><h1>Set Up Passkey</h1>
    <p class="muted">Register a device passkey. After this succeeds, Vault will force a fresh login with password, TOTP, and passkey.</p>
    <div class="actions"><button id="register-passkey">Register Passkey</button></div>
    <p id="passkey-status" class="status"></p>
  </section>
  <script>${webauthnClientScript()}
  const statusEl = document.getElementById('passkey-status');
  const passkeyCsrf = () => decodeURIComponent(document.cookie.split('; ').find((x) => x.startsWith('vault_csrf='))?.split('=')[1] || '');
  document.getElementById('register-passkey').addEventListener('click', async () => {
    try {
      statusEl.textContent = 'Preparing passkey registration...';
      const optionsRes = await fetch('/api/passkeys/register/options', { method: 'POST', headers: { 'x-csrf-token': passkeyCsrf() } });
      if (optionsRes.status === 401) { location.href = '/login'; return; }
      const options = await optionsRes.json();
      if (!optionsRes.ok) throw vaultApiError(options, 'Could not start passkey registration');
      statusEl.textContent = 'Use your device passkey prompt...';
      const credential = await navigator.credentials.create({ publicKey: publicKeyCreationToBrowser(options) });
      const verifyRes = await fetch('/api/passkeys/register/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': passkeyCsrf() },
        body: JSON.stringify({ credential: credentialToJSON(credential) }),
      });
      const verified = await verifyRes.json();
      if (!verifyRes.ok) throw vaultApiError(verified, 'Passkey registration failed');
      statusEl.textContent = verified.relogin ? 'Passkey registered. Redirecting to login...' : 'Passkey registered.';
      statusEl.className = 'status ok';
      location.href = verified.redirect || '/login';
    } catch (error) {
      showVaultError(statusEl, error, 'Passkey registration failed');
    }
  });
  </script>`;
}

function overviewPage(data: DashboardData): string {
  return `<div class="page-head"><div><h1>Overview</h1><p class="muted">Current Vault inventory and deployment configuration status.</p></div></div>
  <div class="grid">
    ${metric('Deployment Groups', data.applications.length)}
    ${metric('Deployments', data.groups.length)}
    ${metric('Deployment Profiles', data.profiles.length)}
    ${metric('Container Keys', data.runtimeKeys.length)}
  </div>
  <section><h2>Recent Container Keys</h2>${runtimeKeyTable(data.runtimeKeys.slice(0, 8), data)}</section>`;
}

function applicationsPage(data: DashboardData): string {
  return `<div class="page-head"><div><h1>Deployment Groups</h1><p class="muted">Create boundaries that contain related deployments and profiles.</p></div></div>
  <section><h2>Create Deployment Group</h2>
    <form data-api="/api/applications" data-redirect="/applications">
      <div class="form-grid">
        ${input('name', 'Name', true)}
        ${input('description', 'Description')}
      </div>
      <button class="success">Create Deployment Group</button><p class="status"></p>
    </form>
  </section>
  <section><h2>Deployment Groups</h2>${applicationsTable(data)}</section>
  ${formScript()}`;
}

function deploymentsPage(data: DashboardData): string {
  return `<div class="page-head"><div><h1>Deployments</h1><p class="muted">A deployment represents the container group that will receive one selected profile.</p></div></div>
  <section><h2>Create Deployment</h2>
      <form data-api="/api/groups" data-redirect="/deployments">
        ${select('applicationId', 'Deployment Group', data.applications.map((x) => [x.id, x.name]))}
        ${input('name', 'Deployment Name', true)}
        ${select('language', 'Host Language', PLUGIN_LANGUAGES.map(language => [language, language]))}
        <button class="success">Create Deployment</button><p class="status"></p>
      </form>
    </section>
  <section><h2>Deployments</h2>${groupsTable(data)}</section>
  <section><h2>Profiles</h2>${profilesTable(data)}</section>
  ${formScript()}`;
}

function runtimeKeysPage(
  data: DashboardData,
  credential: { publicUrl: string; keyId: string; secret: string },
): string {
  return `<div class="page-head"><div><h1>Container Key</h1><p class="muted">Use these env vars in the target BSB container.</p></div></div>
  ${credential.secret ? runtimeEnvBlock(credential) : ''}
  <section><h2>Container Keys</h2>${runtimeKeyTable(data.runtimeKeys, data)}</section>`;
}

function deploymentDetailPage(
  data: DeploymentProfileData,
  credential: { publicUrl: string; keyId: string; secret: string },
): string {
  const draft: RuntimeConfigDefinition = data.draft ?? { observable: {}, events: {}, services: {} };
  const inherited: RuntimeConfigDefinition = data.inheritedDraft ?? { observable: {}, events: {}, services: {} };
  const redirect = `/deployment?profileId=${encodeURIComponent(data.profile.id)}`;
  return `<div class="page-head"><div><h1>${escapeHtml(data.group.name)}</h1><p class="muted">${escapeHtml(data.application.name)} / ${escapeHtml(data.profile.name)}</p></div><a class="button secondary" href="/deployments">Back</a></div>
  <div class="tabs">${data.profiles.map((profile) => `<a class="${profile.id === data.profile.id ? 'active' : ''}" href="/deployment?profileId=${encodeURIComponent(profile.id)}">${escapeHtml(profile.name)}</a>`).join('')}</div>
  ${credential.secret ? runtimeEnvBlock(credential) : ''}
  <div class="config-context">
    <div><strong>Deployment Group Config</strong> ${configStateBadge(data.inheritedConfigState)}
      <span class="muted">Inherited from ${escapeHtml(data.application.name)} / ${escapeHtml(data.profile.name)}</span></div>
    <a class="button secondary" href="/application-config?applicationId=${encodeURIComponent(data.application.id)}&profile=${encodeURIComponent(data.profile.name)}">Edit Shared Config</a>
  </div>
  <section><div class="page-head"><div><h2>Profile Config</h2><p>${configStateBadge(data.configState)} <span class="chip">${escapeHtml(data.profile.language ?? 'nodejs')}</span></p></div>
    <form data-api="/api/publish" data-redirect="${escapeHtml(redirect)}">
      <input type="hidden" name="profileId" value="${escapeHtml(data.profile.id)}">
      <button class="secondary">Publish Draft</button><p class="status"></p>
    </form>
  </div>
  ${configExplorer(`
    <div data-config-source="Local config">${profileConfigEditor(data, draft, redirect)}</div>
    ${hasConfigEntries(inherited) ? `<div data-config-source="Inherited config"><h3>Inherited Config</h3>
      <p class="muted">These values come from the shared deployment group config. Save an override here to customize any field for this deployment profile.</p>
      ${inheritedOverrideEditor(data, inherited, draft, redirect)}
    </div>` : ''}
  `)}
  </section>
  <details class="config-management"><summary>Profiles and container keys</summary>
  <div class="grid">
    <section><h2>Create Profile</h2>
      <form data-api="/api/profiles" data-redirect="${escapeHtml(redirect)}">
        <input type="hidden" name="groupId" value="${escapeHtml(data.group.id)}">
        ${input('name', 'Profile Name', true)}${select('language', 'Host Language', PLUGIN_LANGUAGES.map(language => [language, language]))}
        <button class="success">Create Profile</button><p class="status"></p>
      </form>
    </section>
    <section><h2>Container Key</h2>
      <form data-api="/api/runtime-keys" data-secret-redirect="${escapeHtml(redirect)}">
        <input type="hidden" name="profileId" value="${escapeHtml(data.profile.id)}">
        ${input('name', 'Key Name', true, `${data.group.name}-${data.profile.name}`)}
        ${input('containerName', 'Container Name')}
        <button class="success">Create Key</button><p class="status"></p>
      </form>
    </section>
  </div>
  <section><h2>Container Keys</h2>${profileRuntimeKeyTable(data.runtimeKeys, data)}</section>
  </details>
  ${environmentOverridesSummary(data, inherited, draft)}
  ${pluginEditorScript(data.plugins)}
  ${formScript()}`;
}

function applicationConfigPage(data: ApplicationProfileData): string {
  const draft: RuntimeConfigDefinition = data.draft ?? { observable: {}, events: {}, services: {} };
  const redirect = `/application-config?applicationId=${encodeURIComponent(data.application.id)}&profile=${encodeURIComponent(data.applicationProfile.name)}`;
  return `<div class="page-head"><div><h1>${escapeHtml(data.application.name)}</h1><p class="muted">Shared config for deployment profile ${escapeHtml(data.applicationProfile.name)}.</p></div><a class="button secondary" href="/applications">Back</a></div>
  <div class="tabs">${data.applicationProfiles.map((profile) => `<a class="${profile.id === data.applicationProfile.id ? 'active' : ''}" href="/application-config?applicationId=${encodeURIComponent(data.application.id)}&profile=${encodeURIComponent(profile.name)}">${escapeHtml(profile.name)}</a>`).join('')}</div>
  <section><h2>Deployment Group Config</h2>
    <p>${configStateBadge(data.configState)} <span class="muted">Published values are inherited by deployments with the same profile name.</span></p>
    <form data-api="/api/application-profile-publish" data-redirect="${escapeHtml(redirect)}">
      <input type="hidden" name="applicationProfileId" value="${escapeHtml(data.applicationProfile.id)}">
      <button class="secondary">Publish Shared Draft</button><p class="status"></p>
    </form>
    ${configExplorer(`<div data-config-source="Shared config">${applicationProfileConfigEditor(data, draft, redirect)}</div>`)}
  </section>
  ${pluginEditorScript(data.plugins)}
  ${formScript()}`;
}

function pluginsPage(data: DashboardData, registry: RegistryCandidate[], query: string): string {
  const visiblePlugins = data.plugins.filter((plugin) => plugin.kind !== 'config');
  const visibleRegistry = registry.filter((plugin) => plugin.kind !== 'config');
  return `<div class="page-head"><div><h1>Plugin Catalog</h1><p class="muted">Import registry plugins for config authoring, or create private plugin entries manually.</p></div></div>
  <section><h2>Sync</h2>
    <p class="muted">Import newer registry versions for existing imported plugins and clean unused registry imports older than 12 hours.</p>
    <form data-api="/api/plugins/sync" data-redirect="/plugins">
      <button class="success">Sync Imported Plugins</button><p class="status"></p>
    </form>
  </section>
  <section><h2>Registry Search</h2>
    <form method="get" action="/plugins" class="inline-form">
      ${input('query', 'Search', false, query)}
      <button>Search Registry</button>
    </form>
    ${visibleRegistry.length === 0 ? '<p class="muted">No configurable registry results loaded.</p>' : registryTable(visibleRegistry, visiblePlugins)}
  </section>
  <section><h2>Private Plugin</h2>
    <p class="muted">Upload one or more generated <code>lib/schemas/{plugin-id}.plugin.json</code> manifests. Vault reads each plugin identity and config schema from its file.</p>
    <form data-api="/api/plugins" data-plugin-batch>
      <label>Plugin Manifest JSON<input name="manifestFile" type="file" accept="application/json,.json" required multiple></label>
      <button class="success">Upload Plugins</button><div class="status"></div>
    </form>
  </section>
  <section><div class="page-head"><h2>Catalog</h2><form data-api="/api/plugins/cleanup" data-redirect="/plugins" data-confirm="Delete every unused plugin version? Publishing credentials are also removed when no versions remain."><button class="danger">Clear Unused Plugins</button><p class="status"></p></form></div>${pluginCatalogTable(visiblePlugins, data.pluginUsage, data.pluginPublishers ?? [])}</section>
  ${formScript()}`;
}

function pluginCatalogTable(
  plugins: DashboardData['plugins'],
  usage: DashboardData['pluginUsage'],
  publishers: DashboardData['pluginPublishers'],
): string {
  if (plugins.length === 0) return '<p class="muted">No plugins imported.</p>';
  const publisherByPlugin = new Map(publishers.map((publisher) => [`${publisher.pluginId}:${publisher.language ?? 'nodejs'}`, publisher]));
  const publisherRowByPlugin = new Map(publishers.map((publisher) => [`${publisher.pluginId}:${publisher.language ?? 'nodejs'}`, publisherCatalogRow(plugins, publisher)?.id]));
  const renderedPublishers = new Set<string>();
  return `<table><thead><tr><th>Plugin</th><th>Version</th><th>Kind</th><th>Source</th><th>Package</th><th>Usage</th><th>Publishing</th><th>Update</th><th>Delete</th></tr></thead><tbody>${plugins.map((plugin) => {
    const variantId = `${plugin.pluginId}:${plugin.language ?? 'nodejs'}`;
    const used = usage[plugin.id]?.count ?? 0;
    const publisher = publisherByPlugin.get(variantId);
    const showPublisher = publisher
      ? publisherRowByPlugin.get(variantId) === plugin.id
      : !renderedPublishers.has(variantId) && plugin.source !== 'registry';
    if (showPublisher) renderedPublishers.add(variantId);
    const publisherAction = !showPublisher ? '' : publisher
      ? `<form data-api="/api/plugins/publish-key/rotate" data-confirm="Rotate this publish secret? The current CI secret will stop working immediately."><input type="hidden" name="pluginId" value="${escapeHtml(plugin.pluginId)}"><input type="hidden" name="language" value="${escapeHtml(plugin.language ?? 'nodejs')}"><button class="secondary">Rotate Publish Secret</button><p class="status"></p></form>`
      : `<form data-api="/api/plugins/publish-key/enable" data-confirm="Enable CI schema publishing for this private plugin?"><input type="hidden" name="pluginId" value="${escapeHtml(plugin.pluginId)}"><input type="hidden" name="language" value="${escapeHtml(plugin.language ?? 'nodejs')}"><button class="secondary">Enable CI Publishing</button><p class="status"></p></form>`;
    const updateId = `plugin-update-${plugin.id.replace(/[^A-Za-z0-9_-]/g, '-')}`;
    const updateAction = plugin.source === 'registry' ? '<span class="muted">Registry</span>' : `<form data-api="/api/plugins" data-redirect="/plugins"><button class="secondary" type="button" data-file-picker="${escapeHtml(updateId)}">Update</button><input id="${escapeHtml(updateId)}" name="manifestFile" type="file" accept="application/json,.json" required hidden data-submit-on-change><p class="status"></p></form>`;
    return `<tr>
      <td>${escapeHtml(pluginDisplayName(plugin))}</td>
      <td>${escapeHtml(plugin.version)}</td>
      <td>${escapeHtml(plugin.kind)} (${escapeHtml(plugin.language ?? 'nodejs')})</td>
      <td>${escapeHtml(plugin.source)}</td>
      <td>${escapeHtml(plugin.packageName ?? '')}</td>
      <td>${pluginUsageDetails(usage[plugin.id])}</td>
      <td>${publisherAction}</td>
      <td>${updateAction}</td>
      <td>${used === 0 ? `<form data-api="/api/plugins/delete" data-redirect="/plugins" data-confirm="Delete this unused plugin version?"><input type="hidden" name="id" value="${escapeHtml(plugin.id)}"><button class="danger">Delete</button><p class="status"></p></form>` : '<span class="muted">In use</span>'}</td>
    </tr>`;
  }).join('')}</tbody></table>`;
}

function publisherCatalogRow(
  plugins: DashboardData['plugins'],
  publisher: DashboardData['pluginPublishers'][number],
): DashboardData['plugins'][number] | undefined {
  const privatePlugins = plugins.filter((plugin) => plugin.pluginId === publisher.pluginId && plugin.source !== 'registry');
  const matching = privatePlugins.filter((plugin) =>
    plugin.org === publisher.org &&
    plugin.name === publisher.name &&
    plugin.packageName === publisher.packageName &&
    (plugin.language ?? 'nodejs') === (publisher.language ?? 'nodejs') &&
    plugin.kind === publisher.kind
  );
  return latestCatalogPlugin(matching) ?? latestCatalogPlugin(privatePlugins);
}

function pluginUsageDetails(usage: DashboardData['pluginUsage'][string] | undefined): string {
  if (!usage?.count) return '0';
  const items = usage.locations.map((location) => {
    if (typeof location === 'string') return `<li>${escapeHtml(location)}</li>`;
    return `<li><a href="${escapeHtml(location.href)}">${escapeHtml(location.label)}</a></li>`;
  }).join('');
  return `<details><summary>${usage.count} config${usage.count === 1 ? '' : 's'}</summary><ul class="usage-list">${items}</ul></details>`;
}

function registryTable(items: RegistryCandidate[], importedPlugins: DashboardData['plugins']): string {
  return `<table>${items.map((item) => {
    const imported = registryPluginImported(item, importedPlugins);
    return `<tr>
    <td>${escapeHtml(pluginDisplayName(item))}</td>
    <td>${escapeHtml(item.version)}</td>
    <td>${escapeHtml(item.kind)} (${escapeHtml(item.language)})</td>
    <td>${escapeHtml(item.packageName ?? '')}</td>
    <td>${imported ? '<span class="state-badge live">Imported</span>' : '<span class="muted">Not imported</span>'}</td>
    <td>
      ${imported ? '<button class="secondary" disabled>Imported</button>' : `<form data-api="/api/plugins/import" data-redirect="/plugins">
        <input type="hidden" name="org" value="${escapeHtml(item.org)}">
        <input type="hidden" name="language" value="${escapeHtml(item.language)}">
        <input type="hidden" name="name" value="${escapeHtml(item.name)}">
        <input type="hidden" name="pluginId" value="${escapeHtml(item.pluginId)}">
        <input type="hidden" name="packageName" value="${escapeHtml(item.packageName ?? '')}">
        <input type="hidden" name="version" value="${escapeHtml(item.version)}">
        <input type="hidden" name="kind" value="${escapeHtml(item.kind)}">
        <input type="hidden" name="configSchema" value="${escapeHtml(JSON.stringify(item.configSchema ?? {}))}">
        <input type="hidden" name="eventSchema" value="${escapeHtml(JSON.stringify(item.eventSchema ?? {}))}">
        <button class="success">Import</button><p class="status"></p>
      </form>`}
    </td>
  </tr>`;
  }).join('')}</table>`;
}

function registryPluginImported(item: RegistryCandidate, importedPlugins: DashboardData['plugins']): boolean {
  return importedPlugins.some((plugin) =>
    plugin.pluginId === item.pluginId &&
    (plugin.language ?? 'nodejs') === item.language &&
    plugin.version === item.version &&
    (item.packageName ? plugin.packageName === item.packageName : true)
  );
}

function profilePage(data: UserProfileData): string {
  return `<div class="page-head"><div><h1>Profile</h1><p class="muted">Account security and admin authentication settings.</p></div></div>
  <section><h2>Account</h2>${table([[data.user.email, data.user.createdAt]])}</section>
  <section><h2>Paired Authentication Methods</h2>
    <table>${data.authMethods.map((method) => `<tr><td>${escapeHtml(method.label)}</td><td>${escapeHtml(shortId(method.credentialId ?? ''))}</td><td>${escapeHtml(method.createdAt)}</td><td>${data.authMethods.length > 1 ? `<form data-api="/api/auth-methods/delete" data-redirect="/profile" data-confirm="Delete this TOTP and passkey pair?"><input type="hidden" name="methodId" value="${escapeHtml(method.id)}"><button class="danger">Delete</button><p class="status"></p></form>` : 'Required'}</td></tr>`).join('')}</table>
  </section>
  <section><h2>Add Authentication Method</h2>
    <form id="auth-method-start"><label>Method Name</label><input name="label" placeholder="Work laptop + authenticator" maxlength="100" required><button>Start</button></form>
    <div id="auth-method-totp" hidden><p class="code"><code id="auth-method-secret"></code></p><p class="code"><code id="auth-method-uri"></code></p>
      <form id="auth-method-totp-form"><label>Current 6-digit Code</label><input name="totpCode" inputmode="numeric" autocomplete="one-time-code" required><button>Verify and Add Passkey</button></form></div>
    <p id="auth-method-status" class="status"></p>
  </section>
  ${formScript()}
  <script>${webauthnClientScript()}
  let authMethodId = '';
  const authStatus = document.getElementById('auth-method-status');
  const csrf = () => decodeURIComponent(document.cookie.split('; ').find((x) => x.startsWith('vault_csrf='))?.split('=')[1] || '');
  document.getElementById('auth-method-start').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const form = event.currentTarget;
      const response = await fetch('/api/auth-methods/start', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf() }, body: JSON.stringify(Object.fromEntries(new FormData(form).entries())) });
      const result = await response.json(); if (!response.ok) throw vaultApiError(result, 'Could not start enrollment');
      authMethodId = result.methodId; document.getElementById('auth-method-secret').textContent = result.totpSecret; document.getElementById('auth-method-uri').textContent = result.totpUri;
      document.getElementById('auth-method-totp').hidden = false; form.hidden = true;
    } catch (error) { showVaultError(authStatus, error, 'Enrollment failed'); }
  });
  document.getElementById('auth-method-totp-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const code = new FormData(event.currentTarget).get('totpCode');
      const optionsRes = await fetch('/api/auth-methods/totp', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf() }, body: JSON.stringify({ methodId: authMethodId, totpCode: code }) });
      const options = await optionsRes.json(); if (!optionsRes.ok) throw vaultApiError(options, 'Invalid TOTP code');
      const credential = await navigator.credentials.create({ publicKey: publicKeyCreationToBrowser(options) });
      const verifyRes = await fetch('/api/passkeys/register/verify', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf() }, body: JSON.stringify({ credential: credentialToJSON(credential) }) });
      const result = await verifyRes.json(); if (!verifyRes.ok) throw vaultApiError(result, 'Passkey registration failed'); location.reload();
    } catch (error) { showVaultError(authStatus, error, 'Enrollment failed'); }
  });
  </script>`;
}

function usersPage(users: Awaited<ReturnType<VaultService['users']>>): string {
  return `<div class="page-head"><div><h1>Users</h1><p class="muted">All active users are Vault administrators. Deactivation preserves audit identity.</p></div></div>
  <section><h2>Invite User</h2><form data-api="/api/users"><label>Email</label><input name="email" type="email" required><button>Generate One-time Setup Link</button><p class="status"></p></form></section>
  <section><h2>Users</h2><table>${users.map((user) => `<tr><td>${escapeHtml(user.email)}</td><td>${escapeHtml(user.status)}</td><td>${user.authMethodCount} paired method(s)</td><td>${escapeHtml(user.createdAt)}</td><td class="actions">
    ${user.status === 'active' ? `<form data-api="/api/users/deactivate" data-redirect="/users" data-confirm="Deactivate this user and revoke all sessions?"><input type="hidden" name="userId" value="${escapeHtml(user.id)}"><button class="danger">Deactivate</button><p class="status"></p></form>` : ''}
    <form data-api="/api/users/reset"><input type="hidden" name="userId" value="${escapeHtml(user.id)}"><button class="secondary">Reset Access</button><p class="status"></p></form>
  </td></tr>`).join('')}</table></section>${formScript()}`;
}

function authenticationBlocksPage(blocks: Awaited<ReturnType<VaultService['authenticationBlocks']>>): string {
  return `<div class="page-head"><div><h1>Blocked Requests</h1><p class="muted">Authentication is temporarily blocked after five failures within five minutes. Force clear resets the failure counter; valid credentials are still required.</p></div><a class="button secondary" href="/auth-blocks">Refresh</a></div>
    <section><h2>Active auth blocks (${blocks.length})</h2>
    ${blocks.length ? `<div style="overflow-x:auto"><table><thead><tr><th>Subject</th><th>Type</th><th>Failures</th><th>Expires (UTC)</th><th>Action</th></tr></thead><tbody>${blocks.map((block) => `<tr>
      <td>${escapeHtml(block.subject ?? 'Unknown subject (older record)')}<br><small class="muted">${escapeHtml(block.subjectHash)}</small></td>
      <td><span class="state-badge pending">Temporary</span></td><td>${block.failureCount}</td><td>${escapeHtml(block.resetAt)}</td>
      <td><form data-api="/api/auth-blocks/clear" data-redirect="/auth-blocks" data-confirm="Clear this auth block and allow another authentication attempt?">
        <input type="hidden" name="subjectHash" value="${escapeHtml(block.subjectHash)}"><button class="secondary">Force Clear</button><p class="status"></p>
      </form></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No active authentication blocks.</p>'}</section>${formScript()}`;
}

function auditPage(data: Awaited<ReturnType<VaultService['auditLog']>>): string {
  const rows = data.entries.map((entry) => `<tr><td>${entry.ordinal ?? ''}</td><td>${escapeHtml(entry.createdAt)}</td><td>${escapeHtml(entry.actorEmail ?? entry.actor)}</td><td>${escapeHtml(entry.action)}</td><td>${escapeHtml(entry.target)}</td><td><code>${escapeHtml(JSON.stringify(entry.details))}</code></td><td>${entry.entryHash ? shortId(entry.entryHash) : 'legacy unsigned'}</td></tr>`).join('');
  return `<div class="page-head"><div><h1>Audit Log</h1><p class="${data.valid ? 'ok' : 'danger'}">${data.valid ? 'Signed chain verified.' : 'Audit integrity verification failed. Administrative mutations are blocked.'}</p></div></div><section><table>${rows}</table></section>`;
}

function applicationsTable(data: DashboardData): string {
  if (data.applications.length === 0) return '<p class="muted">None</p>';
  return `<table>${data.applications.map((app) => `<tr><td>
    <form data-api="/api/applications/update" data-redirect="/applications" class="inline-form">
      <input type="hidden" name="id" value="${escapeHtml(app.id)}">
      ${input('name', 'Name', true, app.name)}
      ${input('description', 'Description', false, app.description ?? '')}
      <button>Save</button><p class="status"></p>
    </form>
  </td><td class="actions">
    <a class="button secondary" href="/application-config?applicationId=${encodeURIComponent(app.id)}&profile=default">Deployment Group Config</a>
    <a class="button secondary" href="/deployments">Deployments</a>
    ${deleteForm('/api/applications/delete', app.id, '/applications', 'Delete deployment group and related deployments, profiles, configs, and keys?')}
  </td></tr>`).join('')}</table>`;
}

function groupsTable(data: DashboardData): string {
  if (data.groups.length === 0) return '<p class="muted">None</p>';
  const defaultProfileFor = (groupId: string) => data.profiles.find((profile) => profile.groupId === groupId && profile.name === 'default') ?? data.profiles.find((profile) => profile.groupId === groupId);
  return `<table>${data.groups.map((group) => `<tr><td>
    <form data-api="/api/groups/update" data-redirect="/deployments" class="inline-form">
      <input type="hidden" name="id" value="${escapeHtml(group.id)}">
      ${select('applicationId', 'Deployment Group', selectedOptions(data.applications.map((x) => [x.id, x.name]), group.applicationId))}
      ${input('name', 'Name', true, group.name)}
      <button>Save</button><p class="status"></p>
    </form>
  </td><td class="actions">
    ${defaultProfileFor(group.id) ? `<a class="button secondary" href="/deployment?profileId=${encodeURIComponent(defaultProfileFor(group.id)!.id)}">Open</a>` : ''}
    ${deleteForm('/api/groups/delete', group.id, '/deployments', 'Delete deployment and related profiles, configs, and keys?')}
  </td></tr>`).join('')}</table>`;
}

function profilesTable(data: DashboardData): string {
  if (data.profiles.length === 0) return '<p class="muted">None</p>';
  return `<table>${data.profiles.map((profile) => `<tr><td>
    <form data-api="/api/profiles/update" data-redirect="/deployments" class="inline-form">
      <input type="hidden" name="id" value="${escapeHtml(profile.id)}">
      ${select('groupId', 'Deployment', selectedOptions(data.groups.map((x) => [x.id, groupLabel(x, data)]), profile.groupId))}
      ${input('name', 'Name', true, profile.name)}
      ${select('language', 'Host Language', selectedOptions(PLUGIN_LANGUAGES.map(language => [language, language]), profile.language ?? 'nodejs'))}
      <span class="muted">${profile.activeVersionId ? 'published' : 'no published config'}</span>
      <button>Save</button><p class="status"></p>
    </form>
  </td><td class="actions">
    <a class="button secondary" href="/deployment?profileId=${encodeURIComponent(profile.id)}">Open</a>
    ${deleteForm('/api/profiles/delete', profile.id, '/deployments', 'Delete deployment profile and related configs and keys?')}
  </td></tr>`).join('')}</table>`;
}

function deleteForm(action: string, id: string, redirect: string, confirm: string): string {
  return `<form data-api="${escapeHtml(action)}" data-redirect="${escapeHtml(redirect)}" data-confirm="${escapeHtml(confirm)}">
    <input type="hidden" name="id" value="${escapeHtml(id)}">
    <button class="danger" type="submit">Delete</button><p class="status"></p>
  </form>`;
}

function metric(label: string, value: number): string {
  return `<section><p class="muted">${escapeHtml(label)}</p><div class="metric">${value}</div></section>`;
}

function input(name: string, label: string, required = false, value = ''): string {
  return `<label>${escapeHtml(label)}<input name="${escapeHtml(name)}" value="${escapeHtml(value)}" ${required ? 'required' : ''}></label>`;
}

function select(name: string, label: string, options: Array<[string, string]>): string {
  const body = options.length === 0
    ? '<option value="">Create the required parent record first</option>'
    : options.map(([value, optionLabel]) => {
      const selected = optionLabel.endsWith('\u0000selected');
      const labelText = selected ? optionLabel.slice(0, -9) : optionLabel;
      return `<option value="${escapeHtml(value)}" ${selected ? 'selected' : ''}>${escapeHtml(labelText)}</option>`;
    }).join('');
  return `<label>${escapeHtml(label)}<select name="${escapeHtml(name)}" ${options.length === 0 ? 'disabled' : 'required'}>${body}</select></label>`;
}

function selectedOptions(options: Array<[string, string]>, selectedValue: string): Array<[string, string]> {
  return options.map(([value, label]) => [value, value === selectedValue ? `${label}\u0000selected` : label]);
}

function groupLabel(group: { id: string; applicationId: string; name: string }, data: Pick<DashboardData, 'applications'>): string {
  const app = data.applications.find((candidate) => candidate.id === group.applicationId);
  return `${app?.name ?? 'Unknown'} / ${group.name}`;
}

function profileLabel(profile: { id: string; groupId: string; name: string }, data: Pick<DashboardData, 'applications' | 'groups'>): string {
  const group = data.groups.find((candidate) => candidate.id === profile.groupId);
  return `${group ? groupLabel(group, data) : 'Unknown'} / ${profile.name}`;
}

function runtimeKeyTable(keys: DashboardData['runtimeKeys'], data: DashboardData): string {
  return table(keys.map((key) => [
    key.name,
    key.id,
    profileLabel({ id: key.profileId, groupId: key.groupId, name: data.profiles.find((profile) => profile.id === key.profileId)?.name ?? key.profileId }, data),
    key.containerName ?? '',
    key.revokedAt ?? 'active',
  ]));
}

function configStateBadge(configState?: { state: string; draftUpdatedAt: string | null; publishedAt: string | null }): string {
  configState ??= { state: 'empty', draftUpdatedAt: null, publishedAt: null };
  const labels: Record<string, string> = {
    empty: 'No config',
    'draft-only': 'Draft only',
    published: 'Live',
    'draft-pending': 'Unpublished changes',
  };
  const css = configState.state === 'published'
    ? 'live'
    : configState.state === 'draft-pending'
      ? 'pending'
      : configState.state === 'draft-only'
        ? 'draft'
        : 'empty';
  const detail = configState.state === 'draft-pending'
    ? `Draft saved ${configState.draftUpdatedAt ?? ''}; live ${configState.publishedAt ?? ''}`
    : configState.state === 'published'
      ? `Live since ${configState.publishedAt ?? ''}`
      : configState.state === 'draft-only'
        ? `Draft saved ${configState.draftUpdatedAt ?? ''}`
        : 'No draft or live config';
  return `<span class="state-badge ${css}" title="${escapeHtml(detail)}">${escapeHtml(labels[configState.state] ?? configState.state)}</span>`;
}

function enabledBadge(enabled: boolean | undefined): string {
  return `<span class="state-badge ${enabled ? 'live' : 'disabled'}">${enabled ? 'Enabled' : 'Disabled'}</span>`;
}

function lockedBadge(entry: RuntimePluginDefinition): string {
  return entry.autoPinned ? '<span class="state-badge disabled">Locked</span>' : '';
}

function envOverridesBadge(entry: RuntimePluginDefinition): string {
  return entry.allowEnvOverrides ? '<span class="state-badge pending">ENV Overrides</span>' : '';
}

function hasConfigEntries(config: RuntimeConfigDefinition): boolean {
  return ['services', 'events', 'observable'].some((section) =>
    Object.keys(config[section as keyof RuntimeConfigDefinition] ?? {}).length > 0
  );
}

function configExplorer(editors: string): string {
  return `<div data-config-explorer>
    <aside data-config-navigation hidden aria-label="Configuration explorer">
      <label>Find config<input type="search" placeholder="Name, plugin or field" autocomplete="off"></label>
      <div data-config-tree></div><p class="muted" data-config-empty hidden>No matching configs.</p>
    </aside>
    <div class="config-editors">${editors}</div>
  </div>`;
}

function profileConfigEditor(data: DeploymentProfileData, draft: RuntimeConfigDefinition, redirect: string): string {
  return `
    ${addPluginForm(data, redirect)}
    ${configSectionEditor(data, draft, 'services', 'Services', redirect)}
    ${configSectionEditor(data, draft, 'events', 'Events', redirect)}
    ${configSectionEditor(data, draft, 'observable', 'Observable', redirect)}
  `;
}

function applicationProfileConfigEditor(data: ApplicationProfileData, draft: RuntimeConfigDefinition, redirect: string): string {
  return `
    ${addApplicationPluginForm(data, redirect)}
    ${applicationConfigSectionEditor(data, draft, 'services', 'Services', redirect)}
    ${applicationConfigSectionEditor(data, draft, 'events', 'Events', redirect)}
    ${applicationConfigSectionEditor(data, draft, 'observable', 'Observable', redirect)}
  `;
}

function addPluginForm(data: DeploymentProfileData, redirect: string): string {
  const configurablePlugins = data.plugins.filter((plugin) => plugin.kind !== 'config');
  if (configurablePlugins.length === 0) {
    return '<p class="muted">Import or create plugins in the Plugin Catalog before adding profile config.</p>';
  }
  return `<details class="plugin-card"><summary><span>Add Plugin</span><span class="chip">${configurablePlugins.length} available</span></summary><div class="plugin-card-body">
    <form data-api="/api/profile-plugins" data-redirect="${escapeHtml(redirect)}" data-config-form>
      <input type="hidden" name="profileId" value="${escapeHtml(data.profile.id)}">
      <input type="hidden" name="plugin"><input type="hidden" name="language">
      <input type="hidden" name="packageName">
      <input type="hidden" name="version">
      <input type="hidden" name="section">
      <input type="hidden" name="config">
      <input type="hidden" name="sensitiveClearPaths">
      <input type="hidden" name="allowEnvOverrides" value="false">
      <div class="form-grid">
        <label>Plugin<select data-plugin-picker required>${configurablePlugins.map((plugin) => `<option value="${escapeHtml(plugin.id)}">${escapeHtml(pluginDisplayName(plugin))} ${escapeHtml(plugin.version)} (${escapeHtml(plugin.language ?? 'nodejs')})</option>`).join('')}</select></label>
        <label>Type<input name="typeDisplay" disabled></label>
        ${input('name', 'Config Name', true)}
        <label>Enabled<select name="enabled"><option value="true">Enabled</option><option value="false">Disabled</option></select></label>
        <label class="schema-toggle"><input type="checkbox" data-version-lock>Lock Version</label>
        <div data-env-override-control><label class="schema-toggle"><input type="checkbox" name="allowEnvOverrides" value="true" data-env-override-toggle disabled>Allow environment overrides</label><span class="muted" data-env-override-status>Plugin does not declare overrideable paths.</span></div>
      </div>
      <div data-config-fields></div>
      <button class="success">Add Plugin</button><p class="status"></p>
    </form>
  </div></details>`;
}

function addApplicationPluginForm(data: ApplicationProfileData, redirect: string): string {
  const configurablePlugins = data.plugins.filter((plugin) => plugin.kind !== 'config');
  if (configurablePlugins.length === 0) {
    return '<p class="muted">Import or create plugins in the Plugin Catalog before adding shared config.</p>';
  }
  return `<details class="plugin-card"><summary><span>Add Shared Plugin</span><span class="chip">${configurablePlugins.length} available</span></summary><div class="plugin-card-body">
    <form data-api="/api/application-profile-plugins" data-redirect="${escapeHtml(redirect)}" data-config-form>
      <input type="hidden" name="applicationProfileId" value="${escapeHtml(data.applicationProfile.id)}">
      <input type="hidden" name="plugin"><input type="hidden" name="language">
      <input type="hidden" name="packageName">
      <input type="hidden" name="version">
      <input type="hidden" name="section">
        <input type="hidden" name="config">
        <input type="hidden" name="sensitiveClearPaths">
      <div class="form-grid">
        <label>Plugin<select data-plugin-picker required>${configurablePlugins.map((plugin) => `<option value="${escapeHtml(plugin.id)}">${escapeHtml(pluginDisplayName(plugin))} ${escapeHtml(plugin.version)} (${escapeHtml(plugin.language ?? 'nodejs')})</option>`).join('')}</select></label>
        <label>Type<input name="typeDisplay" disabled></label>
        ${input('name', 'Config Name', true)}
        <label>Enabled<select name="enabled"><option value="true">Enabled</option><option value="false">Disabled</option></select></label>
        <label class="schema-toggle"><input type="checkbox" data-version-lock>Lock Version</label>
      </div>
      <div data-config-fields></div>
      <button class="success">Add Shared Plugin</button><p class="status"></p>
    </form>
  </div></details>`;
}

function renamePluginForm(profileId: string, shared: boolean, section: string, name: string, redirect: string): string {
  let suggested = name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[^A-Za-z0-9]+/, '').slice(0, 100) || 'config';
  if (['__proto__', 'prototype', 'constructor'].includes(suggested)) suggested = `config-${suggested}`;
  return `<form data-api="${shared ? '/api/application-profile-plugins/rename' : '/api/profile-plugins/rename'}" data-redirect="${escapeHtml(redirect)}">
    <input type="hidden" name="${shared ? 'applicationProfileId' : 'profileId'}" value="${escapeHtml(profileId)}">
    <input type="hidden" name="section" value="${escapeHtml(section)}">
    <input type="hidden" name="originalName" value="${escapeHtml(name)}">
    ${input('name', 'Config Name', true, suggested)}
    <button>Rename Config</button><p class="status"></p>
  </form>`;
}

function configSectionEditor(
  data: DeploymentProfileData,
  draft: RuntimeConfigDefinition,
  section: 'services' | 'events' | 'observable',
  title: string,
  redirect: string,
): string {
  const entries = Object.entries(draft[section] ?? {}).filter(([, entry]) => !entry.override);
  return `<section><h3>${escapeHtml(title)}</h3>
    ${entries.length === 0 ? '<p class="muted">No plugins configured.</p>' : entries.map(([name, entry]) => {
      const catalog = findCatalogPlugin(data, entry.plugin, entry.version, entry.package, entry.language);
      const latestCatalog = findCatalogPlugin(data, entry.plugin, undefined, entry.package, entry.language);
      const updateCatalog = lockedUpdateCatalog(entry, latestCatalog);
      const pluginLabel = catalog ? pluginDisplayName(catalog) : entry.plugin;
      return `<details class="plugin-card">
        <summary><span>${escapeHtml(name)}</span><span class="actions"><span class="chip">${escapeHtml(pluginLabel)} ${escapeHtml(entry.version ?? catalog?.version ?? '')}</span>${enabledBadge(entry.enabled)}${lockedBadge(entry)}${envOverridesBadge(entry)}</span></summary>
        <div class="plugin-card-body">
        <form data-api="/api/profile-plugins" data-redirect="${escapeHtml(redirect)}" data-config-form data-current-catalog-id="${escapeHtml(catalog?.id ?? '')}" data-update-catalog-id="${escapeHtml(updateCatalog?.id ?? '')}" data-current-config="${escapeHtml(JSON.stringify(redactSensitiveConfig(catalog?.configSchema, entry.config ?? {})))}">
          <input type="hidden" name="profileId" value="${escapeHtml(data.profile.id)}">
          <input type="hidden" name="section" value="${escapeHtml(section)}">
          <input type="hidden" name="name" value="${escapeHtml(name)}">
          <input type="hidden" name="plugin" value="${escapeHtml(catalog?.pluginId ?? entry.plugin)}"><input type="hidden" name="language" value="${escapeHtml(entry.language ?? 'nodejs')}">
          <input type="hidden" name="packageName" value="${escapeHtml(entry.package ?? '')}">
          <input type="hidden" name="version" value="${escapeHtml(entry.version ?? '')}">
          <input type="hidden" name="config">
          <input type="hidden" name="sensitiveClearPaths">
          <input type="hidden" name="allowEnvOverrides" value="false">
          <div class="form-grid">
            ${input('displayName', 'Config Name', false, name).replace('name="displayName"', 'name="displayName" disabled')}
            ${input('pluginDisplay', 'Plugin', false, pluginLabel).replace('name="pluginDisplay"', 'name="pluginDisplay" disabled')}
            <label>Enabled<select name="enabled">${entry.enabled ? '<option value="true" selected>Enabled</option><option value="false">Disabled</option>' : '<option value="true">Enabled</option><option value="false" selected>Disabled</option>'}</select></label>
            <label class="schema-toggle"><input type="checkbox" data-version-lock ${entry.version ? 'checked' : ''}>Lock Version ${escapeHtml(entry.version ?? catalog?.version ?? 'latest')}</label>
            ${envOverrideControl(catalog?.configSchema, entry.allowEnvOverrides === true)}
          </div>
          ${updateCatalog ? `<div class="callout" data-version-update-note><strong>Update available:</strong> unlock this config to edit against ${escapeHtml(updateCatalog.version)} before saving.</div>` : ''}
          <div data-config-fields>${renderSchemaFields(catalog?.configSchema, entry.config ?? {})}</div>
          <button>Save</button><p class="status"></p>
        </form>
        ${renamePluginForm(data.profile.id, false, section, name, redirect)}
        ${copyPluginForm(data, section, name, entry.language ?? 'nodejs', redirect)}
        <form data-api="/api/profile-plugins/delete" data-redirect="${escapeHtml(redirect)}" data-confirm="Remove this plugin from the profile?">
          <input type="hidden" name="profileId" value="${escapeHtml(data.profile.id)}">
          <input type="hidden" name="section" value="${escapeHtml(section)}">
          <input type="hidden" name="name" value="${escapeHtml(name)}">
          <button class="danger">Remove</button><p class="status"></p>
        </form>
        </div>
      </details>`;
    }).join('')}
  </section>`;
}

function applicationConfigSectionEditor(
  data: ApplicationProfileData,
  draft: RuntimeConfigDefinition,
  section: 'services' | 'events' | 'observable',
  title: string,
  redirect: string,
): string {
  const entries = Object.entries(draft[section] ?? {});
  return `<section><h3>${escapeHtml(title)}</h3>
    ${entries.length === 0 ? '<p class="muted">No shared plugins configured.</p>' : entries.map(([name, entry]) => {
      const catalog = findCatalogPlugin(data, entry.plugin, entry.version, entry.package, entry.language);
      const latestCatalog = findCatalogPlugin(data, entry.plugin, undefined, entry.package, entry.language);
      const updateCatalog = lockedUpdateCatalog(entry, latestCatalog);
      const pluginLabel = catalog ? pluginDisplayName(catalog) : entry.plugin;
      return `<details class="plugin-card">
        <summary><span>${escapeHtml(name)}</span><span class="actions"><span class="chip">${escapeHtml(pluginLabel)} ${escapeHtml(entry.version ?? catalog?.version ?? '')}</span>${enabledBadge(entry.enabled)}${lockedBadge(entry)}</span></summary>
        <div class="plugin-card-body">
        <form data-api="/api/application-profile-plugins" data-redirect="${escapeHtml(redirect)}" data-config-form data-current-catalog-id="${escapeHtml(catalog?.id ?? '')}" data-update-catalog-id="${escapeHtml(updateCatalog?.id ?? '')}" data-current-config="${escapeHtml(JSON.stringify(redactSensitiveConfig(catalog?.configSchema, entry.config ?? {})))}">
          <input type="hidden" name="applicationProfileId" value="${escapeHtml(data.applicationProfile.id)}">
          <input type="hidden" name="section" value="${escapeHtml(section)}">
          <input type="hidden" name="name" value="${escapeHtml(name)}">
          <input type="hidden" name="plugin" value="${escapeHtml(catalog?.pluginId ?? entry.plugin)}"><input type="hidden" name="language" value="${escapeHtml(entry.language ?? 'nodejs')}">
          <input type="hidden" name="packageName" value="${escapeHtml(entry.package ?? '')}">
          <input type="hidden" name="version" value="${escapeHtml(entry.version ?? '')}">
          <input type="hidden" name="config">
          <input type="hidden" name="sensitiveClearPaths">
          <div class="form-grid">
            ${input('displayName', 'Config Name', false, name).replace('name="displayName"', 'name="displayName" disabled')}
            ${input('pluginDisplay', 'Plugin', false, pluginLabel).replace('name="pluginDisplay"', 'name="pluginDisplay" disabled')}
            <label>Enabled<select name="enabled">${entry.enabled ? '<option value="true" selected>Enabled</option><option value="false">Disabled</option>' : '<option value="true">Enabled</option><option value="false" selected>Disabled</option>'}</select></label>
            <label class="schema-toggle"><input type="checkbox" data-version-lock ${entry.version ? 'checked' : ''}>Lock Version ${escapeHtml(entry.version ?? catalog?.version ?? 'latest')}</label>
          </div>
          ${updateCatalog ? `<div class="callout" data-version-update-note><strong>Update available:</strong> unlock this shared config to edit against ${escapeHtml(updateCatalog.version)} before saving.</div>` : ''}
          <div data-config-fields>${renderSchemaFields(catalog?.configSchema, entry.config ?? {})}</div>
          <button>Save</button><p class="status"></p>
        </form>
        ${renamePluginForm(data.applicationProfile.id, true, section, name, redirect)}
        ${copyPluginForm(data, section, name, entry.language ?? 'nodejs', redirect)}
        <form data-api="/api/application-profile-plugins/delete" data-redirect="${escapeHtml(redirect)}" data-confirm="Remove this shared plugin from the deployment group profile?">
          <input type="hidden" name="applicationProfileId" value="${escapeHtml(data.applicationProfile.id)}">
          <input type="hidden" name="section" value="${escapeHtml(section)}">
          <input type="hidden" name="name" value="${escapeHtml(name)}">
          <button class="danger">Remove</button><p class="status"></p>
        </form>
        </div>
      </details>`;
    }).join('')}
  </section>`;
}

function inheritedOverrideEditor(
  data: DeploymentProfileData,
  inherited: RuntimeConfigDefinition,
  local: RuntimeConfigDefinition,
  redirect: string,
): string {
  return `
    ${inheritedOverrideSection(data, inherited, local, 'services', 'Services', redirect)}
    ${inheritedOverrideSection(data, inherited, local, 'events', 'Events', redirect)}
    ${inheritedOverrideSection(data, inherited, local, 'observable', 'Observable', redirect)}
  `;
}

function inheritedOverrideSection(
  data: DeploymentProfileData,
  inherited: RuntimeConfigDefinition,
  local: RuntimeConfigDefinition,
  section: 'services' | 'events' | 'observable',
  title: string,
  redirect: string,
): string {
  const entries = Object.entries(inherited[section] ?? {});
  if (entries.length === 0) return '';
  return `<section><h3>${escapeHtml(title)}</h3>${entries.map(([name, entry]) => {
    const localEntry = local[section]?.[name];
    const effective = localEntry ? mergePluginEntry(entry, localEntry) : entry;
    const catalog = findCatalogPlugin(data, entry.plugin, entry.version, entry.package, entry.language);
    const pluginLabel = catalog ? pluginDisplayName(catalog) : entry.plugin;
    const enabledOverridden = localEntry?.enabled !== undefined;
    return `<details class="plugin-card">
      <summary><span>${escapeHtml(name)}</span><span class="actions"><span class="chip">${escapeHtml(pluginLabel)} / ${localEntry ? 'overridden' : 'inherited'}</span>${enabledBadge(effective.enabled)}${lockedBadge(effective)}${envOverridesBadge(effective)}</span></summary>
      <div class="plugin-card-body">
        <form data-api="/api/profile-plugins" data-redirect="${escapeHtml(redirect)}" data-config-form data-inherited-override-form data-current-catalog-id="${escapeHtml(catalog?.id ?? '')}">
          <input type="hidden" name="profileId" value="${escapeHtml(data.profile.id)}">
          <input type="hidden" name="section" value="${escapeHtml(section)}">
          <input type="hidden" name="name" value="${escapeHtml(name)}">
          <input type="hidden" name="plugin" value="${escapeHtml(catalog?.pluginId ?? entry.plugin)}"><input type="hidden" name="language" value="${escapeHtml(entry.language ?? 'nodejs')}">
          <input type="hidden" name="packageName" value="${escapeHtml(entry.package ?? '')}">
          <input type="hidden" name="version" value="${escapeHtml(entry.version ?? '')}">
          <input type="hidden" name="config">
          <input type="hidden" name="sensitiveClearPaths">
          <input type="hidden" name="baseConfig" value="${escapeHtml(JSON.stringify(redactSensitiveConfig(catalog?.configSchema, entry.config ?? {})))}">
          <input type="hidden" name="baseEnabled" value="${entry.enabled ? 'true' : 'false'}">
          <input type="hidden" name="overridePaths">
          <input type="hidden" name="allowEnvOverrides" value="false">
          <div class="form-grid">
            ${input('displayName', 'Config Name', false, name).replace('name="displayName"', 'name="displayName" disabled')}
            ${input('pluginDisplay', 'Plugin', false, pluginLabel).replace('name="pluginDisplay"', 'name="pluginDisplay" disabled')}
            <div class="schema-optional" data-enabled-override>
              <label class="schema-toggle"><input type="checkbox" data-enabled-override-toggle ${enabledOverridden ? 'checked' : ''}>Override enabled</label>
              <label data-enabled-override-content ${enabledOverridden ? '' : 'hidden'}>Enabled<select name="enabled">${effective.enabled ? '<option value="true" selected>Enabled</option><option value="false">Disabled</option>' : '<option value="true">Enabled</option><option value="false" selected>Disabled</option>'}</select></label>
            </div>
            ${envOverrideControl(catalog?.configSchema, localEntry?.allowEnvOverrides === true)}
          </div>
          <div data-config-fields>${renderSchemaFields(catalog?.configSchema, effective.config ?? {}, { overrideMode: true, overrideConfig: localEntry?.config ?? {} })}</div>
          <button class="${localEntry ? '' : 'success'}">${localEntry ? 'Save Override' : 'Create Override'}</button><p class="status"></p>
        </form>
        ${localEntry ? `<form data-api="/api/profile-plugins/delete" data-redirect="${escapeHtml(redirect)}" data-confirm="Remove the local override and inherit the shared config again?">
          <input type="hidden" name="profileId" value="${escapeHtml(data.profile.id)}">
          <input type="hidden" name="section" value="${escapeHtml(section)}">
          <input type="hidden" name="name" value="${escapeHtml(name)}">
          <button class="danger">Remove Override</button><p class="status"></p>
        </form>` : ''}
      </div>
    </details>`;
  }).join('')}</section>`;
}

function mergePluginEntry(base: RuntimePluginDefinition, override: RuntimePluginDefinition): RuntimePluginDefinition {
  return {
    ...base,
    ...override,
    config: mergeConfigObjects(base.config ?? {}, override.config ?? {}),
  };
}

function envOverrideControl(schema: Record<string, unknown> | null | undefined, checked: boolean): string {
  const paths = envOverridePathsFromSchema(schema);
  const supported = paths.length > 0;
  return `<div data-env-override-control>
    <label class="schema-toggle"><input type="checkbox" name="allowEnvOverrides" value="true" data-env-override-toggle ${checked && supported ? 'checked' : ''} ${supported ? '' : 'disabled'}>Allow environment overrides</label>
    <span class="muted" data-env-override-status ${supported ? 'hidden' : ''}>${supported ? '' : 'Plugin does not declare overrideable paths.'}</span>
  </div>`;
}

function environmentOverridesSummary(
  data: DeploymentProfileData,
  inherited: RuntimeConfigDefinition,
  local: RuntimeConfigDefinition,
): string {
  const labels = { services: 'Service', events: 'Events', observable: 'Observable' } as const;
  const rows: string[] = [];
  for (const section of ['services', 'events', 'observable'] as const) {
    const names = new Set([...Object.keys(inherited[section] ?? {}), ...Object.keys(local[section] ?? {})]);
    for (const name of names) {
      const base = inherited[section]?.[name];
      const override = local[section]?.[name];
      const entry = base && override ? mergePluginEntry(base, override) : override ?? base;
      if (!entry?.allowEnvOverrides) continue;
      const catalog = findCatalogPlugin(data, entry.plugin, entry.version, entry.package, entry.language);
      const paths = envOverridePathsFromSchema(catalog?.configSchema);
      if (paths.length === 0) continue;
      rows.push(`<tr><td>${escapeHtml(labels[section])}</td><td>${escapeHtml(name)}</td><td>${escapeHtml(catalog ? pluginDisplayName(catalog) : entry.plugin)}</td><td>${paths.map((path) => `<code>${escapeHtml(path)}</code>`).join('<br>')}</td></tr>`);
    }
  }
  return `<section><h2>Environment Overrides</h2>${rows.length > 0
    ? `<table><thead><tr><th>Type</th><th>Config</th><th>Plugin</th><th>Allowed paths</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
    : '<p class="muted">No plugins allow environment overrides.</p>'}</section>`;
}

function mergeConfigObjects(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const output = cloneConfig(base);
  for (const [key, value] of Object.entries(override)) {
    const existing = output[key];
    output[key] = isRecord(existing) && isRecord(value) ? mergeConfigObjects(existing, value) : cloneConfig(value);
  }
  return output;
}

function cloneConfig<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}

function copyPluginForm(data: DeploymentProfileData | ApplicationProfileData, section: 'services' | 'events' | 'observable', name: string, language: PluginLanguage, redirect: string): string {
  const shared = 'applicationProfile' in data;
  const sourceId = shared ? data.applicationProfile.id : data.profile.id;
  const targets: Array<[string, string]> = data.allProfiles
    .filter((profile) => (shared || profile.id !== sourceId) && (profile.language ?? 'nodejs') === language)
    .map((profile) => [`deployment:${profile.id}`, `Deployment: ${profileLabel(profile, data)} (${language})`]);
  targets.unshift(...data.allApplicationProfiles.filter(profile => !shared || profile.id !== sourceId).map((profile): [string, string] => [
    `shared:${profile.id}`,
    `Shared: ${data.applications.find(application => application.id === profile.applicationId)?.name ?? profile.applicationId} / ${profile.name}`,
  ]));
  if (targets.length === 0) return '';
  return `<form data-api="/api/profile-plugins/copy" data-redirect="${escapeHtml(redirect)}" data-confirm="Copy this config to the selected profile? Existing config is only overwritten when selected.">
    <input type="hidden" name="sourceProfileId" value="${escapeHtml(sourceId)}">
    <input type="hidden" name="sourceType" value="${shared ? 'shared' : 'deployment'}">
    <input type="hidden" name="section" value="${escapeHtml(section)}">
    <input type="hidden" name="name" value="${escapeHtml(name)}">
    ${select('target', 'Copy To', targets)}
    <label class="schema-toggle"><input type="checkbox" name="overwrite">Overwrite existing config</label>
    <button class="secondary">Copy</button><p class="status"></p>
  </form>`;
}

function findCatalogPlugin(
  data: Pick<DeploymentProfileData, 'plugins'>,
  pluginId: string,
  version?: string,
  packageName?: string,
  language: PluginLanguage = 'nodejs',
): DeploymentProfileData['plugins'][number] | undefined {
  const matches = data.plugins.filter((plugin) =>
    (plugin.pluginId === pluginId || `${plugin.org}/${plugin.pluginId}` === pluginId) &&
    plugin.kind !== 'config' &&
    (plugin.language ?? 'nodejs') === language &&
    (packageName ? plugin.packageName === packageName : true)
  );
  return version
    ? matches.find((plugin) => plugin.version === version)
    : latestCatalogPlugin(matches);
}

function latestCatalogPlugin<T extends { version: string }>(plugins: T[]): T | undefined {
  return [...plugins].sort((left, right) => compareVersionStrings(right.version, left.version))[0];
}

function lockedUpdateCatalog(
  entry: RuntimePluginDefinition,
  latest: DeploymentProfileData['plugins'][number] | undefined,
): DeploymentProfileData['plugins'][number] | undefined {
  if (!entry.version || !latest || compareVersionStrings(latest.version, entry.version) <= 0) return undefined;
  return latest;
}

function latestImportedPluginGroups(plugins: DashboardData['plugins']): DashboardData['plugins'] {
  const byKey = new Map<string, DashboardData['plugins'][number]>();
  for (const plugin of plugins) {
    const key = `${plugin.kind}:${plugin.org}:${plugin.pluginId}:${plugin.language ?? 'nodejs'}:${plugin.packageName ?? ''}`;
    const existing = byKey.get(key);
    if (!existing || compareVersionStrings(plugin.version, existing.version) > 0) byKey.set(key, plugin);
  }
  return [...byKey.values()];
}

function latestRegistryCandidate(plugins: RegistryCandidate[]): RegistryCandidate | undefined {
  return [...plugins].sort((left, right) => compareVersionStrings(right.version, left.version))[0];
}

function registryCandidateMatchesPlugin(candidate: RegistryCandidate, plugin: DashboardData['plugins'][number]): boolean {
  return candidate.kind === plugin.kind &&
    candidate.pluginId === plugin.pluginId &&
    candidate.language === (plugin.language ?? 'nodejs') &&
    candidate.org === plugin.org &&
    (plugin.packageName ? candidate.packageName === plugin.packageName : true);
}

function compareVersionStrings(left: string, right: string): number {
  const leftParts = left.split(/[.-]/).map(versionPart);
  const rightParts = right.split(/[.-]/).map(versionPart);
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const a = leftParts[index] ?? 0;
    const b = rightParts[index] ?? 0;
    if (typeof a === 'number' && typeof b === 'number' && a !== b) return a - b;
    const textA = String(a);
    const textB = String(b);
    if (textA !== textB) return textA.localeCompare(textB);
  }
  return 0;
}

function versionPart(value: string): number | string {
  return /^\d+$/.test(value) ? Number(value) : value;
}

function pluginDisplayName(plugin: { org?: string; pluginId: string; name?: string }): string {
  if (!plugin.org || plugin.org === '_') return plugin.pluginId;
  return plugin.pluginId.startsWith(`${plugin.org}/`) ? plugin.pluginId : `${plugin.org}/${plugin.pluginId}`;
}

function pluginKindLabel(kind: string): string {
  if (kind === 'service') return 'Service';
  if (kind === 'events') return 'Events';
  if (kind === 'observable') return 'Observable';
  return kind;
}

type RenderSchemaOptions = {
  overrideMode?: boolean;
  overrideConfig?: Record<string, unknown>;
  envOverridePaths?: Set<string>;
};

function renderSchemaFields(schema: Record<string, unknown> | null | undefined, config: Record<string, unknown>, options: RenderSchemaOptions = {}): string {
  const root = objectField(objectField(schema)?.root);
  if (!root || root.kind !== 'object' || !objectField(root.properties)) {
    return '<p class="muted">No config schema available for this plugin.</p>';
  }
  if (isSensitiveSchema(root)) return '<p class="muted">This entire config is write-only. Replace it through the Vault API.</p>';
  return renderProperties(root.properties as Record<string, unknown>, config, '', requiredSet(root), false, {
    ...options,
    envOverridePaths: new Set(envOverridePathsFromSchema(schema)),
  });
}

function renderProperties(
  properties: Record<string, unknown>,
  config: Record<string, unknown>,
  prefix: string,
  required: Set<string>,
  hideLiteralFields = false,
  options: RenderSchemaOptions = {},
): string {
  return Object.entries(properties).map(([key, schema]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    const value = prefix ? objectField(config)?.[key] : valueAtPath(config, path);
    return renderSchemaControl(key, objectField(schema), path, value, required.has(key), hideLiteralFields, options);
  }).join('');
}

function renderSchemaControl(
  key: string,
  rawNode: Record<string, unknown> | null,
  path: string,
  rawValue: unknown,
  required: boolean,
  hideLiteralField = false,
  options: RenderSchemaOptions = {},
): string {
  const node = unwrapSchema(rawNode);
  if (!node) return '';
  required = required && rawNode?.kind !== 'optional' && !Object.hasOwn(node, 'default');
  const value = rawValue ?? node.default ?? '';
  const sensitive = isSensitiveSchema(rawNode);
  const help = sensitive ? '' : schemaHelp(rawNode, node, required);
  let control = '';
  if (sensitive) {
    control = renderSensitiveField(escapeHtml, key, path, node.kind === 'string' ? 'string' : 'json', required, rawValue !== undefined);
    if (node.kind !== 'string') control += `<div class="schema-json-example"><span class="schema-help">Example JSON structure (includes optional fields). Replace placeholders and adjust values for your setup.</span><pre><code>${escapeHtml(JSON.stringify(schemaJsonExample(rawNode), null, 2))}</code></pre></div>`;
  } else if (node.kind === 'object' && objectField(node.properties)) {
    control = `<fieldset class="schema-box" data-config-group="${escapeHtml(path)}"><legend>${fieldLabel(key, rawNode, node, required, options.envOverridePaths?.has(path))}</legend>${help}${renderProperties(node.properties as Record<string, unknown>, isRecord(value) ? value : {}, path, requiredSet(node), false, options)}</fieldset>`;
  } else if (node.kind === 'bool' || node.kind === 'boolean') {
    control = `<label>${fieldLabel(key, rawNode, node, required, options.envOverridePaths?.has(path))}<select data-config-path="${escapeHtml(path)}" data-kind="bool" ${required ? 'required' : ''}><option value="true" ${value === true ? 'selected' : ''}>true</option><option value="false" ${value === false ? 'selected' : ''}>false</option></select>${help}</label>`;
  } else if (node.kind === 'enum' && Array.isArray(node.values)) {
    control = `<label>${fieldLabel(key, rawNode, node, required, options.envOverridePaths?.has(path))}<select data-config-path="${escapeHtml(path)}" data-kind="string" ${required ? 'required' : ''}>${node.values.map((item) => `<option value="${escapeHtml(String(item))}" ${String(value) === String(item) ? 'selected' : ''}>${escapeHtml(String(item))}</option>`).join('')}</select>${help}</label>`;
  } else if (node.kind === 'literal') {
    control = hideLiteralField
      ? `<input type="hidden" data-config-path="${escapeHtml(path)}" data-kind="string" value="${escapeHtml(String(node.value ?? ''))}">`
      : `<label>${fieldLabel(key, rawNode, node, required, options.envOverridePaths?.has(path))}<input data-config-path="${escapeHtml(path)}" data-kind="string" value="${escapeHtml(String(node.value ?? ''))}" readonly ${required ? 'required' : ''}>${help}</label>`;
  } else if (node.kind === 'array') {
    const itemNode = unwrapSchema(objectField(node.items) ?? objectField(node.item));
    const kind = inputKind(itemNode);
    const values = Array.isArray(value) ? value : [];
    const rows = (values.length ? values : ['']).map((item) => `<div class="repeat-row"><input data-array-item data-kind="${escapeHtml(kind)}" ${kind === 'number' ? 'type="number"' : ''} value="${escapeHtml(String(item ?? ''))}"><button type="button" class="secondary" data-remove-row>Remove</button></div>`).join('');
    control = `<div class="schema-repeat" data-array-path="${escapeHtml(path)}" data-item-kind="${escapeHtml(kind)}"><label>${fieldLabel(key, rawNode, node, required, options.envOverridePaths?.has(path))}</label>${help}<div data-repeat-rows>${rows}</div><button type="button" class="secondary" data-add-array-item>Add Item</button></div>`;
  } else if (node.kind === 'record') {
    const valueNode = unwrapSchema(objectField(node.valueSchema) ?? objectField(node.values) ?? objectField(node.value));
    const kind = inputKind(valueNode);
    const entries = isRecord(value) ? Object.entries(value) : [];
    const rows = (entries.length ? entries : [['', '']]).map(([recordKey, recordValue]) => `<div class="repeat-row"><input data-record-key placeholder="Key" value="${escapeHtml(String(recordKey))}"><input data-record-value data-kind="${escapeHtml(kind)}" ${kind === 'number' ? 'type="number"' : ''} placeholder="Value" value="${escapeHtml(String(recordValue ?? ''))}"><button type="button" class="secondary" data-remove-row>Remove</button></div>`).join('');
    control = `<div class="schema-repeat" data-record-path="${escapeHtml(path)}" data-value-kind="${escapeHtml(kind)}"><label>${fieldLabel(key, rawNode, node, required, options.envOverridePaths?.has(path))}</label>${help}<div data-repeat-rows>${rows}</div><button type="button" class="secondary" data-add-record-row>Add Entry</button></div>`;
  } else if (node.kind === 'tuple') {
    const items = (Array.isArray(node.items) ? node.items : Array.isArray(node.elements) ? node.elements : []).map((item) => objectField(item));
    const values = Array.isArray(value) ? value : [];
    control = `<fieldset class="schema-box" data-tuple-path="${escapeHtml(path)}"><legend>${fieldLabel(key, rawNode, node, required, options.envOverridePaths?.has(path))}</legend>${help}${items.map((item, index) => {
      const child = unwrapSchema(item);
      const kind = inputKind(child);
      return `<label>Item ${index + 1}<input data-tuple-index="${index}" data-kind="${escapeHtml(kind)}" ${kind === 'number' ? 'type="number"' : ''} value="${escapeHtml(String(values[index] ?? child?.default ?? ''))}"></label>`;
    }).join('')}</fieldset>`;
  } else if (node.kind === 'union' && Array.isArray(node.variants ?? node.schemas)) {
    control = renderUnionControl(key, rawNode, node, path, value, required, help, options);
  } else {
    const kind = inputKind(node);
    control = `<label>${fieldLabel(key, rawNode, node, required, options.envOverridePaths?.has(path))}<input data-config-path="${escapeHtml(path)}" data-kind="${escapeHtml(kind)}" ${inputAttrs(node, required, kind)} value="${escapeHtml(String(value ?? ''))}">${help}</label>`;
  }
  if (rawNode?.kind === 'optional') control = optionalShell(key, path, control, rawValue !== undefined);
  if (options.overrideMode && node.kind !== 'object' && !(node.kind === 'literal' && hideLiteralField)) {
    control = overrideShell(path, control, valueAtPath(options.overrideConfig ?? {}, path) !== undefined);
  }
  return control;
}

function renderSensitiveField(escape: (value: string) => string, key: string, path: string, kind: string, required: boolean, isSet: boolean): string {
  const state = isSet ? 'readonly placeholder="(encrypted value set)"' : required ? 'required' : '';
  return '<div class="schema-sensitive" data-sensitive-field="' + escape(path) + '"><label>' + escape(key)
    + '<input type="password" data-config-path="' + escape(path) + '" data-kind="' + kind
    + '" data-sensitive="true" data-secret-set="' + isSet + '" data-sensitive-required="' + required + '" ' + state + '>'
    + (kind === 'json' ? '<span class="schema-help">Enter the complete value as JSON.</span>' : '') + '</label>'
    + (isSet ? '<label class="schema-toggle"><input type="checkbox" data-sensitive-replace>Replace encrypted value</label>' : '') + '</div>';
}

function renderUnionControl(
  key: string,
  rawNode: Record<string, unknown> | null,
  node: Record<string, unknown>,
  path: string,
  value: unknown,
  required: boolean,
  help: string,
  options: RenderSchemaOptions = {},
): string {
  const variants = ((node.variants ?? node.schemas) as unknown[])
    .map((variant) => unwrapSchema(objectField(variant)))
    .filter((variant): variant is Record<string, unknown> => variant !== null);
  if (variants.length === 0) return '';
  const selectedIndex = selectUnionVariant(variants, value);
  const optionHtml = variants.map((variant, index) => {
    const label = unionVariantLabel(variant, index);
    return `<option value="${index}" ${index === selectedIndex ? 'selected' : ''}>${escapeHtml(label)}</option>`;
  }).join('');
  const panels = variants.map((variant, index) => {
    const variantValue = index === selectedIndex && isRecord(value) ? value : {};
    const childOptions = { ...options, overrideMode: false };
    const fields = variant.kind === 'object' && objectField(variant.properties)
      ? renderProperties(variant.properties as Record<string, unknown>, variantValue, path, requiredSet(variant), true, childOptions)
      : renderSchemaControl(key, variant, path, variantValue, required, false, childOptions);
    return `<div class="schema-union-panel" data-union-variant="${index}" ${index === selectedIndex ? '' : 'hidden'}>${fields}</div>`;
  }).join('');
  return `<div class="schema-union" data-union-path="${escapeHtml(path)}">
    <label>${fieldLabel(key, rawNode, node, required, options.envOverridePaths?.has(path))}<select data-union-picker ${required ? 'required' : ''}>${optionHtml}</select>${help}</label>
    ${panels}
  </div>`;
}

function selectUnionVariant(variants: Record<string, unknown>[], value: unknown): number {
  if (!isRecord(value)) return 0;
  const matched = variants.findIndex((variant) => {
    if (variant.kind !== 'object' || !objectField(variant.properties)) return false;
    return Object.values(variant.properties as Record<string, unknown>).some((raw) => {
      const property = unwrapSchema(objectField(raw));
      return property?.kind === 'literal' && Object.values(value).includes(property.value);
    });
  });
  return matched >= 0 ? matched : 0;
}

function unionVariantLabel(variant: Record<string, unknown>, index: number): string {
  if (variant.kind === 'object' && objectField(variant.properties)) {
    for (const [name, raw] of Object.entries(variant.properties as Record<string, unknown>)) {
      const property = unwrapSchema(objectField(raw));
      if (property?.kind === 'literal') return `${name}: ${String(property.value)}`;
    }
  }
  return `Option ${index + 1}`;
}

function inputAttrs(node: Record<string, unknown>, required: boolean, kind: 'number' | 'bool' | 'string'): string {
  const attrs = [];
  if (kind === 'number') attrs.push('type="number"');
  if (required) attrs.push('required');
  if (typeof node.minLength === 'number') attrs.push(`minlength="${node.minLength}"`);
  if (typeof node.maxLength === 'number') attrs.push(`maxlength="${node.maxLength}"`);
  if (typeof node.min === 'number') attrs.push(`min="${node.min}"`);
  if (typeof node.max === 'number') attrs.push(`max="${node.max}"`);
  return attrs.join(' ');
}

function fieldLabel(key: string, rawNode: Record<string, unknown> | null, node: Record<string, unknown>, required: boolean, overrideable = false): string {
  const meta = fieldMeta(rawNode, node, required);
  return `${escapeHtml(key)}${meta ? ` <span class="schema-meta">${escapeHtml(meta)}</span>` : ''}${overrideable ? ' <span class="schema-meta overrideable">overrideable</span>' : ''}`;
}

function schemaHelp(rawNode: Record<string, unknown> | null, node: Record<string, unknown>, required: boolean): string {
  const description = node.metadata && typeof node.metadata === 'object' && 'description' in node.metadata
    ? String((node.metadata as Record<string, unknown>).description)
    : '';
  const notes = [
    description,
    rawNode?.kind === 'optional' ? 'Enable this field to send it; disable it to omit it.' : required ? 'Required.' : '',
    'default' in node ? `Default: ${formatDefault(node.default)}.` : '',
  ].filter(Boolean).join(' ');
  return notes ? `<span class="schema-help">${escapeHtml(notes)}</span>` : '';
}

function redactSensitiveConfig(schema: Record<string, unknown> | null | undefined, config: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(config);
  const root = objectField(objectField(schema?.root) ?? schema);
  if (!root) return copy;
  for (const path of sensitiveSchemaPaths(root)) {
    if (!path) return {};
    deleteValueAtPath(copy, path);
  }
  return copy;
}

function deleteValueAtPath(target: Record<string, unknown>, path: string): void {
  const parts = path.split('.');
  let current: Record<string, unknown> | null = target;
  for (const part of parts.slice(0, -1)) current = objectField(current?.[part]);
  if (current) delete current[parts.at(-1)!];
}

function fieldMeta(rawNode: Record<string, unknown> | null, node: Record<string, unknown>, required: boolean): string {
  if (rawNode?.kind === 'optional') return 'optional';
  if ('default' in node) return `default: ${formatDefault(node.default)}`;
  return required ? 'required' : 'optional';
}

function optionalShell(key: string, path: string, control: string, enabled: boolean): string {
  return `<div class="schema-optional" data-optional-field="${escapeHtml(path)}">
    <label class="schema-toggle"><input type="checkbox" data-optional-toggle ${enabled ? 'checked' : ''}>Enable ${escapeHtml(key)}</label>
    <div data-optional-content ${enabled ? '' : 'hidden'}>${control}</div>
  </div>`;
}

function overrideShell(path: string, control: string, enabled: boolean): string {
  return `<div class="schema-override" data-override-field="${escapeHtml(path)}">
    <label class="schema-toggle"><input type="checkbox" data-override-toggle data-override-path="${escapeHtml(path)}" ${enabled ? 'checked' : ''}>Override this value</label>
    <div data-override-content ${enabled ? '' : 'hidden'}>${control}</div>
  </div>`;
}

function requiredSet(node: Record<string, unknown>): Set<string> {
  if (Array.isArray(node.required)) return new Set(node.required.map(String));
  const properties = objectField(node.properties) ?? {};
  return new Set(Object.entries(properties)
    .filter(([, value]) => objectField(value)?.kind !== 'optional')
    .map(([key]) => key));
}

function formatDefault(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function inputKind(node: Record<string, unknown> | null): 'number' | 'bool' | 'string' {
  if (!node) return 'string';
  if (node.kind === 'bool' || node.kind === 'boolean') return 'bool';
  return ['int', 'int32', 'int64', 'number', 'float', 'float32', 'float64'].includes(String(node.kind)) ? 'number' : 'string';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function valueAtPath(source: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, part) => objectField(acc)?.[part], source);
}

function profileRuntimeKeyTable(keys: DeploymentProfileData['runtimeKeys'], data: DeploymentProfileData): string {
  if (keys.length === 0) return '<p class="muted">No container keys created for this profile.</p>';
  return `<table>${keys.map((key) => `<tr>
    <td>${escapeHtml(key.name)}</td>
    <td>${escapeHtml(key.id)}</td>
    <td>${escapeHtml(data.profile.name)}</td>
    <td>${escapeHtml(key.containerName ?? '')}</td>
    <td>${escapeHtml(key.revokedAt ?? 'active')}</td>
    <td>${key.revokedAt ? '' : `<form data-api="/api/runtime-keys/rotate" data-secret-redirect="/deployment?profileId=${escapeHtml(data.profile.id)}"><input type="hidden" name="keyId" value="${escapeHtml(key.id)}"><button class="secondary">Rotate</button><p class="status"></p></form>`}</td>
  </tr>`).join('')}</table>`;
}

function runtimeEnvBlock(credential: { publicUrl: string; keyId: string; secret: string }): string {
  const env = [
    'BSB_CONFIG_PLUGIN=config-vault',
    'BSB_CONFIG_PLUGIN_PACKAGE=@bsb/config-vault',
    `vaultUrl=${credential.publicUrl}`,
    `apiKeyId=${credential.keyId}`,
    `apiSecret=${credential.secret}`,
  ].join('\n');
  return `<section><h2>Container Environment</h2>
    <p class="muted">Shown once. Add these env vars to the BSB container that should load this deployment profile.</p>
    <pre class="code"><code>${escapeHtml(env)}</code></pre>
  </section>`;
}

function shortId(value: string): string {
  return value.length > 18 ? `${value.slice(0, 10)}...${value.slice(-6)}` : value;
}

function formScript(): string {
  return `<script>
  async function uploadPluginFile(form, file, item, replace) {
    item.className = '';
    item.textContent = file.name + ': Checking...';
    try {
      if (file.size > 1024 * 1024) throw new Error('File must be 1 MB or smaller');
      const data = { manifestFileName: file.name, manifest: JSON.parse(await file.text()) };
      if (replace) data.replace = true;
      const csrf = document.cookie.split('; ').find((x) => x.startsWith('vault_csrf='))?.split('=')[1] || '';
      const res = await fetch(form.dataset.api, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify(data),
      });
      const result = await res.json();
      if (!res.ok) throw vaultApiError(result, 'Upload failed');
      item.className = 'ok';
      item.textContent = file.name + ': Uploaded';
      if (result.publishCommand) {
        const command = document.createElement('pre');
        command.className = 'code';
        command.textContent = 'Shown once - CI command: ' + result.publishCommand;
        item.appendChild(command);
      }
      return;
    } catch (error) {
      item.className = 'danger';
      item.textContent = file.name + ': Not uploaded - ' + (error instanceof Error ? error.message : 'Upload failed');
      if (!error || !error.replaceable) return;
      if (error.diff && error.diff.length) {
        const diff = document.createElement('pre');
        diff.className = 'code';
        diff.textContent = error.diff.map((row) => '- ' + row.field + ': ' + row.existing + '\\n+ ' + row.field + ': ' + row.uploaded).join('\\n');
        item.appendChild(diff);
      }
      const replaceButton = document.createElement('button');
      replaceButton.type = 'button';
      replaceButton.className = 'secondary';
      replaceButton.textContent = 'Replace and migrate configs';
      replaceButton.addEventListener('click', () => uploadPluginFile(form, file, item, true));
      item.appendChild(replaceButton);
    }
  }
  async function uploadPluginBatch(form, status) {
    const input = form.querySelector('input[type="file"][multiple]');
    const files = Array.from(input && input.files || []);
    if (!files.length) throw new Error('Select at least one plugin manifest');
    const list = document.createElement('ul');
    status.replaceChildren(list);
    const submit = form.querySelector('button[type="submit"],button:not([type])');
    if (submit) submit.disabled = true;
    try {
      for (const file of files) {
        const item = document.createElement('li');
        list.appendChild(item);
        await uploadPluginFile(form, file, item, false);
      }
    } finally {
      if (submit) submit.disabled = false;
    }
  }
  document.querySelectorAll('form[data-api]').forEach((form) => {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (form.dataset.confirm && !confirm(form.dataset.confirm)) return;
      const status = form.querySelector('.status');
      try {
        if (window.validateVaultConfig && !await window.validateVaultConfig(form)) return;
        if (status) { status.textContent = 'Saving...'; status.className = 'status'; }
        if (form.hasAttribute('data-plugin-batch')) {
          await uploadPluginBatch(form, status);
          return;
        }
        const data = {};
        for (const [key, value] of new FormData(form).entries()) {
          if (value instanceof File) {
            if (!value.size) continue;
            if (value.size > 1024 * 1024) throw new Error('Plugin schema file must be 1 MB or smaller');
            if (key === 'manifestFile') {
              data.manifestFileName = value.name;
              data.manifest = JSON.parse(await value.text());
            } else {
              data.schemaFileName = value.name;
              data.schema = JSON.parse(await value.text());
            }
            continue;
          }
          if (value.trim() === '') continue;
          data[key] = value;
        }
        const csrf = document.cookie.split('; ').find((x) => x.startsWith('vault_csrf='))?.split('=')[1] || '';
        const res = await fetch(form.dataset.api, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
          body: JSON.stringify(data),
        });
        const result = await res.json();
        if (!res.ok) throw vaultApiError(result, 'Save failed');
        if (result.secret) {
          if (status) {
            if (result.publishCommand) {
              status.textContent = 'Shown once - CI command: ' + result.publishCommand;
              status.className = 'status code ok';
              return;
            }
            status.textContent = 'Shown once — key id: ' + (result.keyId || result.id || '') + ' secret: ' + result.secret;
            status.className = 'status code ok';
          }
          return;
        }
        if (result.setupUrl) {
          if (status) {
            status.textContent = 'Shown once — setup link: ' + result.setupUrl;
            status.className = 'status code ok';
          }
          return;
        }
        if (status) {
          status.textContent = 'Saved.';
          status.className = 'status ok';
          status.setAttribute('role', 'status');
        }
        form.dispatchEvent(new Event('vault:saved', { bubbles: true }));
        const redirect = new URL(form.dataset.redirect || location.pathname, location.href);
        if (redirect.origin === location.origin && redirect.pathname === location.pathname && redirect.search === location.search) {
          // A hash-only navigation does not fetch the updated form.
          if (redirect.hash !== location.hash) history.replaceState(history.state, '', redirect);
          location.reload();
        } else {
          location.assign(redirect);
        }
      } catch (error) {
        if (status) {
          showVaultError(status, error, 'Save failed');
        }
      }
    });
  });
  document.querySelectorAll('[data-file-picker]').forEach((button) => {
    button.addEventListener('click', () => {
      document.getElementById(button.dataset.filePicker)?.click();
    });
  });
  document.querySelectorAll('input[type="file"][data-submit-on-change]').forEach((input) => {
    input.addEventListener('change', () => {
      if (input.files && input.files.length > 0) input.closest('form[data-api]')?.requestSubmit();
    });
  });
  </script>`;
}

function pluginEditorScript(plugins: DeploymentProfileData['plugins']): string {
  const catalog = plugins.reduce((acc, plugin) => {
    acc[plugin.id] = {
      id: plugin.id,
      plugin: plugin.pluginId,
      language: plugin.language ?? 'nodejs',
      packageName: plugin.packageName ?? '',
      version: plugin.version,
      kind: plugin.kind,
      kindLabel: pluginKindLabel(plugin.kind),
      schema: plugin.configSchema ?? null,
      envOverridePaths: envOverridePathsFromSchema(plugin.configSchema),
    };
    return acc;
  }, {} as Record<string, unknown>);
  return `<script>
  const vaultPluginCatalog = ${jsonForScript(catalog)};
  const anyValiSchemas = new Map();
  const sensitiveBindingAttrs = new WeakMap();
  let anyValiForms;
  let importAnyValiSchema;
  let anyValiLoadError;
  let anyValiFormSequence = 0;
  const anyValiReady = Promise.all([
    import('/assets/anyvali/index.js'),
    import('/assets/anyvali/forms/index.js'),
  ]).then(([anyVali, forms]) => {
    anyValiForms = forms;
    importAnyValiSchema = anyVali.importSchema;
    document.querySelectorAll('form[data-config-form]').forEach(applyAnyValiBindings);
  }).catch((error) => {
    anyValiLoadError = error;
  });
  function activeCatalogId(form) {
    return form.dataset.validationCatalogId || form.dataset.currentCatalogId || form.querySelector('[data-plugin-picker]')?.value || '';
  }
  const browserSchemas = new WeakMap();
  function browserSchema(doc) {
    if (!browserSchemas.has(doc)) {
      const retained = new Set();
      const definitions = Object.fromEntries(Object.entries(doc.definitions || {}).map(([key, node]) =>
        [key, schemaForEditableFields(node, retained)]));
      browserSchemas.set(doc, { ...doc, definitions, root: schemaForEditableFields(doc.root || doc, retained) });
    }
    return browserSchemas.get(doc);
  }
  function schemaForEditableFields(node, retained, path = '') {
    if (retained.has(path)) return { kind: 'unknown' };
    if (node.kind === 'optional' || node.kind === 'nullable') {
      const { schema, ...wrapper } = node;
      return { ...wrapper, inner: schemaForEditableFields(schema || node.inner, retained, path) };
    }
    if (node.kind === 'object') {
      const properties = Object.fromEntries(Object.entries(node.properties || {}).map(([key, child]) =>
        [key, schemaForEditableFields(child, retained, path ? path + '.' + key : key)]));
      return { ...node, properties, required: node.required || [] };
    }
    if (node.kind === 'union') {
      return { ...node, variants: (node.variants || node.schemas).map((child) => schemaForEditableFields(child, retained, path)) };
    }
    return node;
  }
  function anyValiPath(path) {
    return path.map((part, index) => typeof part === 'number' ? '[' + part + ']' : index ? '.' + part : String(part)).join('');
  }
  function anyValiSlot(form, path) {
    return Array.from(form.querySelectorAll('[data-anyvali-error-for]')).find((slot) => slot.dataset.anyvaliErrorFor === path);
  }
  function isRetainedSecret(field) {
    return field.dataset.secretSet === 'true' && field.readOnly;
  }
  function applyAnyValiBindings(form) {
    const item = vaultPluginCatalog[activeCatalogId(form)];
    if (!item?.schema || !anyValiForms) return;
    form.dataset.anyvaliPrefix ||= 'vault-config-' + (++anyValiFormSequence);
    if (!form.dataset.anyvaliEvents) {
      form.dataset.anyvaliEvents = 'true';
      form.addEventListener('input', (event) => {
        const field = event.target;
        if (field.hasAttribute('data-anyvali-invalid')) clearFieldError(form, field);
      });
    }
    const bindings = anyValiForms.createFormBindings({ schema: browserSchema(item.schema), errorIdPrefix: form.dataset.anyvaliPrefix });
    form.querySelectorAll('[data-config-path]').forEach((field) => {
      const path = field.dataset.configPath;
      if (!path || isRetainedSecret(field)) return;
      const attrs = bindings.field(path);
      const applied = [];
      for (const [name, value] of Object.entries(attrs)) {
        // The renderer accounts for defaults; portable required lists include defaulted fields.
        if (name === 'name' || name === 'required' || value === undefined || value === null || field.hasAttribute(name)) continue;
        if (value === false) continue;
        field.setAttribute(name, value === true ? '' : String(value));
        applied.push(name);
      }
      if (field.dataset.secretSet === 'true' && applied.length) {
        sensitiveBindingAttrs.set(field, [...(sensitiveBindingAttrs.get(field) || []), ...applied]);
      }
      if (anyValiSlot(form, field.dataset.anyvaliPath || path)) return;
      const slot = document.createElement('span');
      for (const [name, value] of Object.entries(bindings.errorSlot(path))) slot.setAttribute(name, String(value));
      slot.className = 'schema-help danger';
      slot.hidden = true;
      field.insertAdjacentElement('afterend', slot);
    });
  }
  function clearFieldError(form, field) {
    field.removeAttribute('aria-invalid');
    field.removeAttribute('data-anyvali-invalid');
    const slot = anyValiSlot(form, field.dataset.anyvaliPath || field.dataset.configPath);
    if (slot) {
      slot.textContent = '';
      slot.hidden = true;
    }
  }
  function clearAnyValiErrors(form) {
    form.querySelectorAll('[data-anyvali-invalid]').forEach((field) => {
      field.removeAttribute('aria-invalid');
      field.removeAttribute('data-anyvali-invalid');
    });
    form.querySelectorAll('[data-anyvali-error-for]').forEach((slot) => {
      slot.textContent = '';
      slot.hidden = true;
    });
  }
  function fieldForAnyValiIssue(form, issue) {
    const path = anyValiPath(issue.path || []);
    const fields = Array.from(form.querySelectorAll('[data-config-path]')).filter((field) => !field.disabled && !isRetainedSecret(field));
    const exact = fields.find((field) => field.dataset.configPath === path);
    if (exact) return exact;
    const jsonField = fields.find((field) => field.dataset.kind === 'json' &&
      (path.startsWith(field.dataset.configPath + '.') || path.startsWith(field.dataset.configPath + '[')));
    if (jsonField) return jsonField;
    const group = Array.from(form.querySelectorAll('[data-array-path],[data-record-path],[data-tuple-path]')).find((item) => {
      const groupPath = item.dataset.arrayPath || item.dataset.recordPath || item.dataset.tuplePath;
      return path === groupPath || path.startsWith(groupPath + '.') || path.startsWith(groupPath + '[');
    });
    return group?.querySelector('input:not(:disabled),select:not(:disabled),textarea:not(:disabled)') || null;
  }
  function showAnyValiIssues(form, issues) {
    let first;
    for (const issue of issues) {
      const field = issue.field || fieldForAnyValiIssue(form, issue);
      if (!field) continue;
      first ||= field;
      field.setAttribute('aria-invalid', 'true');
      field.setAttribute('data-anyvali-invalid', 'true');
      const path = field.dataset.anyvaliPath || field.dataset.configPath || anyValiPath(issue.path || []);
      const slot = anyValiSlot(form, path);
      if (slot) {
        slot.textContent = issue.message || 'Invalid value';
        slot.hidden = false;
      }
    }
    const status = form.querySelector('.status');
    if (status) showVaultError(status, { issues }, 'Config validation failed');
    first?.focus({ preventScroll: true });
  }
  window.validateVaultConfig = async (form) => {
    if (!form.matches('[data-config-form]')) return true;
    await anyValiReady;
    if (anyValiLoadError) {
      const status = form.querySelector('.status');
      if (status) showVaultError(status, new Error('Config validation could not load'), 'Config validation could not load');
      return false;
    }
    applyAnyValiBindings(form);
    clearAnyValiErrors(form);
    const issues = Array.from(form.elements).filter((field) => field.willValidate && !field.validity.valid)
      .map((field) => ({ field, path: [field.dataset.configPath || field.name || 'Field'], message: field.validationMessage }));
    const config = issues.length ? null : readConfigForm(form, issues);
    if (!issues.length) {
      const id = activeCatalogId(form);
      const doc = vaultPluginCatalog[id]?.schema;
      if (doc && !form.hasAttribute('data-inherited-override-form')) {
        const schemaDoc = browserSchema(doc);
        const retained = retainedSecretPaths(form);
        let schema;
        let validationConfig = config;
        if (retained.size) {
          schema = importAnyValiSchema({ ...schemaDoc, root: schemaForEditableFields(schemaDoc.root, retained) });
          // Represent presence for required fields and union variants. Vault restores the actual values on save.
          validationConfig = structuredClone(config);
          for (const path of retained) setPath(validationConfig, path, null);
        } else {
          if (!anyValiSchemas.has(id)) anyValiSchemas.set(id, importAnyValiSchema(schemaDoc));
          schema = anyValiSchemas.get(id);
        }
        const result = schema.safeParse(validationConfig);
        if (!result.success) issues.push(...result.issues);
      }
    }
    if (issues.length) {
      showAnyValiIssues(form, issues);
      return false;
    }
    prepareConfigSubmission(form, config);
    return true;
  };
  function setPath(target, path, value) {
    const parts = path.split('.');
    if (parts.some((part) => ['__proto__', 'prototype', 'constructor'].includes(part))) throw new Error('Config path contains a forbidden segment');
    let current = target;
    for (let i = 0; i < parts.length - 1; i += 1) {
      current[parts[i]] = current[parts[i]] || {};
      current = current[parts[i]];
    }
    current[parts[parts.length - 1]] = value;
  }
  function readConfigForm(form, issues) {
    const config = {};
    form.querySelectorAll('[data-array-path]').forEach((group) => {
      if (!fieldEnabled(group)) return;
      const values = Array.from(group.querySelectorAll('[data-array-item]'))
        .map((field) => parseFieldValue(field))
        .filter((value) => value !== undefined);
      if (values.length > 0) setPath(config, group.dataset.arrayPath, values);
    });
    form.querySelectorAll('[data-record-path]').forEach((group) => {
      if (!fieldEnabled(group)) return;
      const record = {};
      group.querySelectorAll('.repeat-row').forEach((row) => {
        const key = row.querySelector('[data-record-key]')?.value?.trim();
        const valueField = row.querySelector('[data-record-value]');
        const value = valueField ? parseFieldValue(valueField) : undefined;
        if (key && !['__proto__', 'prototype', 'constructor'].includes(key) && value !== undefined) record[key] = value;
      });
      if (Object.keys(record).length > 0) setPath(config, group.dataset.recordPath, record);
    });
    form.querySelectorAll('[data-tuple-path]').forEach((group) => {
      if (!fieldEnabled(group)) return;
      const values = [];
      group.querySelectorAll('[data-tuple-index]').forEach((field) => {
        const value = parseFieldValue(field);
        if (value !== undefined) values[Number(field.dataset.tupleIndex)] = value;
      });
      if (values.length > 0) setPath(config, group.dataset.tuplePath, values);
    });
    form.querySelectorAll('[data-config-path]').forEach((field) => {
      if (!fieldEnabled(field)) return;
      if (field.closest('[data-array-path],[data-record-path],[data-tuple-path]')) return;
      let value;
      try {
        value = parseFieldValue(field);
      } catch {
        issues.push({ field, path: [field.dataset.configPath], message: 'Enter valid JSON.' });
        return;
      }
      if (value !== undefined) setPath(config, field.dataset.configPath, value);
    });
    return config;
  }
  function inHiddenConfigGroup(element) {
    return element.closest('[data-optional-content][hidden],[data-override-content][hidden],[data-enabled-override-content][hidden],[data-union-variant][hidden]');
  }
  function fieldEnabled(element) {
    return !element.disabled && !isRetainedSecret(element) && !inHiddenConfigGroup(element);
  }
  function retainedSecretPaths(form) {
    return new Set(Array.from(form.querySelectorAll('[data-secret-set="true"][readonly]'))
      .filter((field) => !field.disabled && !inHiddenConfigGroup(field))
      .map((field) => field.dataset.configPath));
  }
  function parseFieldValue(field) {
    if (field.disabled) return undefined;
    const raw = field.value;
    if (raw === '' && field.dataset.sensitive !== 'true') return undefined;
    if (field.dataset.kind === 'json') return JSON.parse(raw);
    if (field.dataset.kind === 'number') return Number(raw);
    if (field.dataset.kind === 'bool') return raw === 'true';
    return raw;
  }
  function schemaRoot(schema) {
    return schema && schema.root && schema.root.kind === 'object' && !isSensitiveClient(schema.root) ? schema.root : null;
  }
  function escapeClient(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }
  const unwrapNode = ${unwrapSchema.toString()};
  const renderSensitiveField = ${renderSensitiveField.toString()};
  function inputKind(node) {
    node = unwrapNode(node);
    if (!node) return 'string';
    if (node.kind === 'bool' || node.kind === 'boolean') return 'bool';
    return ['int','int32','int64','number','float','float32','float64'].includes(String(node.kind)) ? 'number' : 'string';
  }
  function formatDefaultClient(value) {
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  function fieldMetaClient(rawNode, node, required) {
    if (rawNode && rawNode.kind === 'optional') return 'optional';
    if (Object.prototype.hasOwnProperty.call(node, 'default')) return 'default: ' + formatDefaultClient(node.default);
    return required ? 'required' : 'optional';
  }
  function fieldLabelClient(key, rawNode, node, required, overrideable) {
    const meta = fieldMetaClient(rawNode, node, required);
    return escapeClient(key)
      + (meta ? ' <span class="schema-meta">' + escapeClient(meta) + '</span>' : '')
      + (overrideable ? ' <span class="schema-meta overrideable">overrideable</span>' : '');
  }
  function schemaHelpClient(rawNode, node, required) {
    const description = node && node.metadata && node.metadata.description ? String(node.metadata.description) : '';
    const notes = [
      description,
      rawNode && rawNode.kind === 'optional' ? 'Enable this field to send it; disable it to omit it.' : required ? 'Required.' : '',
      node && Object.prototype.hasOwnProperty.call(node, 'default') ? 'Default: ' + formatDefaultClient(node.default) + '.' : '',
    ].filter(Boolean).join(' ');
    return notes ? '<span class="schema-help">' + escapeClient(notes) + '</span>' : '';
  }
  const isSensitiveClient = ${isSensitiveSchema.toString()};
  const schemaJsonExample = ${schemaJsonExample.toString()};
  function optionalShellClient(key, path, control) {
    return '<div class="schema-optional" data-optional-field="' + escapeClient(path) + '">'
      + '<label class="schema-toggle"><input type="checkbox" data-optional-toggle>Enable ' + escapeClient(key) + '</label>'
      + '<div data-optional-content hidden>' + control + '</div></div>';
  }
  function requiredKeysClient(node, properties) {
    if (node && Array.isArray(node.required)) return node.required;
    return Object.entries(properties || {})
      .filter(([, value]) => !(value && value.kind === 'optional'))
      .map(([key]) => key);
  }
  function primitiveInput(attrs, kind, value) {
    return '<input ' + attrs + ' data-kind="' + kind + '"' + (kind === 'number' ? ' type="number"' : '') + ' value="' + escapeClient(value || '') + '">';
  }
  function inputAttrsClient(node, required, kind) {
    const attrs = [];
    if (required) attrs.push('required');
    if (typeof node.minLength === 'number') attrs.push('minlength="' + node.minLength + '"');
    if (typeof node.maxLength === 'number') attrs.push('maxlength="' + node.maxLength + '"');
    if (typeof node.min === 'number') attrs.push('min="' + node.min + '"');
    if (typeof node.max === 'number') attrs.push('max="' + node.max + '"');
    return attrs.join(' ');
  }
  function repeatRow(kind, key, value) {
    return '<div class="repeat-row">'
      + (key === null ? '' : '<input data-record-key placeholder="Key" value="' + escapeClient(key || '') + '">')
      + primitiveInput(key === null ? 'data-array-item' : 'data-record-value', kind, value)
      + '<button type="button" class="secondary" data-remove-row>Remove</button></div>';
  }
  function renderFields(properties, prefix, requiredKeys, hideLiteralFields, envOverridePaths, storedPaths = new Set()) {
    const requiredSet = new Set(requiredKeys || []);
    envOverridePaths ||= [];
    return Object.entries(properties || {}).map(([key, rawNode]) => {
      let node = unwrapNode(rawNode);
      if (!node) return '';
      const path = prefix ? prefix + '.' + key : key;
      const required = requiredSet.has(key) && !(rawNode && rawNode.kind === 'optional') && !Object.prototype.hasOwnProperty.call(node, 'default');
      const overrideable = envOverridePaths.includes(path);
      const sensitive = isSensitiveClient(rawNode);
      const help = sensitive ? '' : schemaHelpClient(rawNode, node, required);
      let control = '';
      if (sensitive) {
        control = renderSensitiveField(escapeClient, key, path, node.kind === 'string' ? 'string' : 'json', required, storedPaths.has(path));
        if (node.kind !== 'string') control += '<div class="schema-json-example"><span class="schema-help">Example JSON structure (includes optional fields). Replace placeholders and adjust values for your setup.</span><pre><code>' + escapeClient(JSON.stringify(schemaJsonExample(rawNode), null, 2)) + '</code></pre></div>';
      } else if (node.kind === 'object' && node.properties) {
        control = '<fieldset class="schema-box" data-config-group="' + escapeClient(path) + '"><legend>' + fieldLabelClient(key, rawNode, node, required, overrideable) + '</legend>' + help + renderFields(node.properties, path, requiredKeysClient(node, node.properties), hideLiteralFields, envOverridePaths, storedPaths) + '</fieldset>';
      } else if (node.kind === 'bool' || node.kind === 'boolean') {
        control = '<label>' + fieldLabelClient(key, rawNode, node, required, overrideable) + '<select data-config-path="' + escapeClient(path) + '" data-kind="bool"' + (required ? ' required' : '') + '><option value="true"' + (node.default === true ? ' selected' : '') + '>true</option><option value="false"' + (node.default === false ? ' selected' : '') + '>false</option></select>' + help + '</label>';
      } else if (node.kind === 'enum' && Array.isArray(node.values)) {
        control = '<label>' + fieldLabelClient(key, rawNode, node, required, overrideable) + '<select data-config-path="' + escapeClient(path) + '" data-kind="string"' + (required ? ' required' : '') + '>' + node.values.map((item) => '<option value="' + escapeClient(item) + '"' + (String(node.default) === String(item) ? ' selected' : '') + '>' + escapeClient(item) + '</option>').join('') + '</select>' + help + '</label>';
      } else if (node.kind === 'literal') {
        control = hideLiteralFields
          ? '<input type="hidden" data-config-path="' + escapeClient(path) + '" data-kind="string" value="' + escapeClient(node.value || '') + '">'
          : '<label>' + fieldLabelClient(key, rawNode, node, required, overrideable) + '<input data-config-path="' + escapeClient(path) + '" data-kind="string" value="' + escapeClient(node.value || '') + '" readonly' + (required ? ' required' : '') + '>' + help + '</label>';
      } else if (node.kind === 'array') {
        const kind = inputKind(node.items || node.item);
        control = '<div class="schema-repeat" data-array-path="' + escapeClient(path) + '" data-item-kind="' + kind + '"><label>' + fieldLabelClient(key, rawNode, node, required, overrideable) + '</label>' + help + '<div data-repeat-rows>' + repeatRow(kind, null, '') + '</div><button type="button" class="secondary" data-add-array-item>Add Item</button></div>';
      } else if (node.kind === 'record') {
        const kind = inputKind(node.valueSchema || node.values || node.value);
        control = '<div class="schema-repeat" data-record-path="' + escapeClient(path) + '" data-value-kind="' + kind + '"><label>' + fieldLabelClient(key, rawNode, node, required, overrideable) + '</label>' + help + '<div data-repeat-rows>' + repeatRow(kind, '', '') + '</div><button type="button" class="secondary" data-add-record-row>Add Entry</button></div>';
      } else if (node.kind === 'tuple') {
        const items = Array.isArray(node.items) ? node.items : Array.isArray(node.elements) ? node.elements : [];
        control = '<fieldset class="schema-box" data-tuple-path="' + escapeClient(path) + '"><legend>' + fieldLabelClient(key, rawNode, node, required, overrideable) + '</legend>' + help + items.map((item, index) => '<label>Item ' + (index + 1) + primitiveInput('data-tuple-index="' + index + '"', inputKind(item), '') + '</label>').join('') + '</fieldset>';
      } else if (node.kind === 'union' && Array.isArray(node.variants ?? node.schemas) && (node.variants ?? node.schemas)[0]) {
        control = renderUnionClient(key, rawNode, node, path, required, help, envOverridePaths, storedPaths);
      } else {
        const kind = inputKind(node);
        control = '<label>' + fieldLabelClient(key, rawNode, node, required, overrideable) + primitiveInput('data-config-path="' + escapeClient(path) + '" ' + inputAttrsClient(node, required, kind), kind, node.default || '') + help + '</label>';
      }
      return rawNode && rawNode.kind === 'optional' ? optionalShellClient(key, path, control) : control;
    }).join('');
  }
  function unionVariantLabelClient(variant, index) {
    variant = unwrapNode(variant);
    if (variant && variant.kind === 'object' && variant.properties) {
      for (const [name, raw] of Object.entries(variant.properties)) {
        const property = unwrapNode(raw);
        if (property && property.kind === 'literal') return name + ': ' + property.value;
      }
    }
    return 'Option ' + (index + 1);
  }
  function renderUnionClient(key, rawNode, node, path, required, help, envOverridePaths, storedPaths) {
    const variants = (node.variants || node.schemas || []).map(unwrapNode).filter(Boolean);
    const options = variants.map((variant, index) => '<option value="' + index + '">' + escapeClient(unionVariantLabelClient(variant, index)) + '</option>').join('');
    const panels = variants.map((variant, index) => {
      const fields = variant.kind === 'object' && variant.properties
        ? renderFields(variant.properties, path, requiredKeysClient(variant, variant.properties), true, envOverridePaths, storedPaths)
        : renderFields({ [key]: variant }, '', [key], false, envOverridePaths, storedPaths);
      return '<div class="schema-union-panel" data-union-variant="' + index + '"' + (index === 0 ? '' : ' hidden') + '>' + fields + '</div>';
    }).join('');
    return '<div class="schema-union" data-union-path="' + escapeClient(path) + '"><label>'
      + fieldLabelClient(key, rawNode, node, required, envOverridePaths.includes(path))
      + '<select data-union-picker' + (required ? ' required' : '') + '>' + options + '</select>'
      + help + '</label>' + panels + '</div>';
  }
  function readCurrentConfig(form) {
    try {
      return JSON.parse(form.dataset.currentConfig || '{}') || {};
    } catch {
      return {};
    }
  }
  function getPath(source, path) {
    return path.split('.').reduce((current, part) => current && typeof current === 'object' ? current[part] : undefined, source);
  }
  function setFieldsFromConfig(scope, config, retained) {
    scope.querySelectorAll('[data-optional-field]').forEach((group) => {
      const path = group.dataset.optionalField;
      const toggle = group.querySelector('[data-optional-toggle]');
      if (toggle) {
        toggle.checked = getPath(config, path) !== undefined || Array.from(retained).some((secret) => secret === path || secret.startsWith(path + '.'));
      }
    });
    scope.querySelectorAll('[data-union-path]').forEach((group) => {
      const unionValue = getPath(config, group.dataset.unionPath || '');
      if (!unionValue || typeof unionValue !== 'object') return;
      const picker = group.querySelector('[data-union-picker]');
      if (!picker) return;
      for (const panel of group.querySelectorAll('[data-union-variant]')) {
        const literalFields = Array.from(panel.querySelectorAll('input[readonly][data-config-path]:not([data-sensitive]),input[type="hidden"][data-config-path]'));
        const matches = literalFields.length > 0 && literalFields.every((field) => String(getPath(config, field.dataset.configPath || '')) === String(field.value));
        if (matches) {
          picker.value = panel.dataset.unionVariant || '0';
          break;
        }
      }
    });
    scope.querySelectorAll('[data-config-path]').forEach((field) => {
      if (field.closest('[data-array-path],[data-record-path],[data-tuple-path]')) return;
      const value = getPath(config, field.dataset.configPath || '');
      if (value === undefined) return;
      if (isRetainedSecret(field)) {
        field.closest('[data-sensitive-field]').querySelector('[data-sensitive-replace]').checked = true;
        syncSensitiveField(field, true);
      }
      field.value = field.dataset.kind === 'json' ? JSON.stringify(value) : String(value ?? '');
    });
  }
  function syncDynamicFields(scope) {
    scope.querySelectorAll('[data-optional-field]').forEach(syncOptionalGroup);
    scope.querySelectorAll('[data-union-path]').forEach(syncUnionGroup);
    scope.querySelectorAll('[data-override-field]').forEach(syncOverrideGroup);
  }
  function renderCatalogFieldsInto(form, item, config, storedPaths, retained = new Set()) {
    if (!item || !form) return;
    form.dataset.validationCatalogId = item.id || '';
    form.elements.plugin.value = item.plugin || '';
    if (form.elements.language) form.elements.language.value = item.language || 'nodejs';
    form.elements.packageName.value = item.packageName || '';
    if (form.elements.version) {
      form.elements.version.value = form.querySelector('[data-version-lock]')?.checked ? item.version || '' : '';
    }
    if (form.elements.section && item.kind) form.elements.section.value = item.kind === 'service' ? 'services' : item.kind;
    if (form.elements.typeDisplay && item.kindLabel) form.elements.typeDisplay.value = item.kindLabel;
    const envToggle = form.querySelector('[data-env-override-toggle]');
    const envStatus = form.querySelector('[data-env-override-status]');
    const envPaths = item.envOverridePaths || [];
    if (envToggle) {
      envToggle.disabled = envPaths.length === 0;
      if (envToggle.disabled) envToggle.checked = false;
    }
    if (envStatus) {
      envStatus.hidden = envPaths.length > 0;
      envStatus.textContent = envPaths.length > 0 ? '' : 'Plugin does not declare overrideable paths.';
    }
    const fields = form.querySelector('[data-config-fields]');
    const root = schemaRoot(item.schema);
    if (!fields) return;
    fields.innerHTML = root ? renderFields(root.properties, '', requiredKeysClient(root, root.properties), false, envPaths, storedPaths) : '<p class="muted">No config schema available for this plugin.</p>';
    setFieldsFromConfig(fields, config, retained);
    syncDynamicFields(fields);
    anyValiReady.then(() => applyAnyValiBindings(form));
  }
  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-add-array-item],[data-add-record-row],[data-remove-row]');
    if (!button) return;
    if (button.matches('[data-remove-row]')) {
      button.closest('.repeat-row')?.remove();
      return;
    }
    const group = button.closest('.schema-repeat');
    const rows = group?.querySelector('[data-repeat-rows]');
    if (!group || !rows) return;
    if (button.matches('[data-add-array-item]')) rows.insertAdjacentHTML('beforeend', repeatRow(group.dataset.itemKind || 'string', null, ''));
    if (button.matches('[data-add-record-row]')) rows.insertAdjacentHTML('beforeend', repeatRow(group.dataset.valueKind || 'string', '', ''));
  });
  document.querySelectorAll('[data-plugin-picker]').forEach((select) => {
    const form = select.closest('form');
    const sync = () => {
      const item = vaultPluginCatalog[select.value];
      if (!item || !form) return;
      if (form.elements.name) form.elements.name.value = item.plugin || '';
      renderCatalogFieldsInto(form, item, {});
    };
    select.addEventListener('change', sync);
    form?.querySelector('[data-version-lock]')?.addEventListener('change', sync);
    sync();
  });
  document.querySelectorAll('form[data-config-form][data-update-catalog-id]').forEach((form) => {
    form.dataset.validationCatalogId = form.dataset.currentCatalogId || '';
    const lock = form.querySelector('[data-version-lock]');
    if (!lock || !form.dataset.updateCatalogId) return;
    const storedPaths = new Set(Array.from(form.querySelectorAll('[data-secret-set="true"]')).map((field) => field.dataset.configPath));
    lock.addEventListener('change', () => {
      const issues = [];
      const config = readConfigForm(form, issues);
      if (issues.length) {
        lock.checked = !lock.checked;
        showAnyValiIssues(form, issues);
        return;
      }
      const item = vaultPluginCatalog[lock.checked ? form.dataset.currentCatalogId : form.dataset.updateCatalogId];
      renderCatalogFieldsInto(form, item, config, storedPaths, retainedSecretPaths(form));
      const note = form.querySelector('[data-version-update-note]');
      if (note) note.hidden = !lock.checked;
    });
  });
  function syncGroupFields(group) {
    group.querySelectorAll('input,select,textarea,button').forEach((field) => {
      field.disabled = Boolean(inHiddenConfigGroup(field));
    });
  }
  function syncToggleGroup(group, name) {
    const toggle = group.querySelector('[data-' + name + '-toggle]');
    const content = group.querySelector(':scope > [data-' + name + '-content]');
    content.hidden = !toggle.checked;
    syncGroupFields(group);
  }
  function syncOptionalGroup(group) { syncToggleGroup(group, 'optional'); }
  function syncOverrideGroup(group) { syncToggleGroup(group, 'override'); }
  function syncEnabledOverrideGroup(group) { syncToggleGroup(group, 'enabled-override'); }
  function syncSensitiveField(field, replace) {
    field.readOnly = !replace;
    field.required = replace && field.dataset.sensitiveRequired === 'true';
    field.placeholder = replace ? '' : '(encrypted value set)';
    if (replace) return;
    field.value = '';
    clearFieldError(field.form, field);
    for (const attr of sensitiveBindingAttrs.get(field) || []) field.removeAttribute(attr);
    sensitiveBindingAttrs.delete(field);
  }
  document.addEventListener('change', (event) => {
    const sensitiveReplace = event.target.closest('[data-sensitive-replace]');
    if (sensitiveReplace) {
      const field = sensitiveReplace.closest('[data-sensitive-field]')?.querySelector('[data-sensitive="true"]');
      if (field) {
        syncSensitiveField(field, sensitiveReplace.checked);
        if (sensitiveReplace.checked) {
          applyAnyValiBindings(field.form);
          field.focus();
        }
      }
    }
    const toggle = event.target.closest('[data-optional-toggle]');
    if (toggle) syncOptionalGroup(toggle.closest('[data-optional-field]'));
    const overrideToggle = event.target.closest('[data-override-toggle]');
    if (overrideToggle) syncOverrideGroup(overrideToggle.closest('[data-override-field]'));
    const enabledOverrideToggle = event.target.closest('[data-enabled-override-toggle]');
    if (enabledOverrideToggle) syncEnabledOverrideGroup(enabledOverrideToggle.closest('[data-enabled-override]'));
    const unionPicker = event.target.closest('[data-union-picker]');
    if (unionPicker) syncUnionGroup(unionPicker.closest('[data-union-path]'));
  });
  function syncUnionGroup(group) {
    if (!group) return;
    const selected = group.querySelector('[data-union-picker]')?.value || '0';
    group.querySelectorAll(':scope > [data-union-variant]').forEach((panel) => {
      panel.hidden = panel.dataset.unionVariant !== selected;
    });
    syncGroupFields(group);
  }
  syncDynamicFields(document);
  document.querySelectorAll('[data-enabled-override]').forEach(syncEnabledOverrideGroup);
  document.querySelectorAll('form[data-config-form]').forEach((form) => { form.noValidate = true; });
  function prepareConfigSubmission(form, config) {
    const lock = form.querySelector('[data-version-lock]');
    if (lock && !lock.checked && form.elements.version) form.elements.version.value = '';
    if (form.elements.config) form.elements.config.value = JSON.stringify(config);
    if (form.elements.sensitiveClearPaths) {
      form.elements.sensitiveClearPaths.value = JSON.stringify(Array.from(form.querySelectorAll('[data-secret-set="true"]'))
        .filter((field) => field.closest('[data-optional-content][hidden]') && !field.closest('[data-union-variant][hidden]'))
        .map((field) => field.dataset.configPath));
    }
    if (form.elements.overridePaths) {
      form.elements.overridePaths.value = JSON.stringify(Array.from(form.querySelectorAll('[data-override-toggle]:checked')).map((toggle) => toggle.dataset.overridePath).filter(Boolean));
    }
  }
  (${initConfigExplorer.toString()})();
  </script>`;
}

function webauthnClientScript(): string {
  return `
  function base64UrlToBuffer(value) {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
    const binary = atob(base64);
    const buffer = new ArrayBuffer(binary.length);
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return buffer;
  }
  function bufferToBase64Url(value) {
    const bytes = new Uint8Array(value);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/g, '');
  }
  function publicKeyCreationToBrowser(options) {
    return {
      ...options,
      challenge: base64UrlToBuffer(options.challenge),
      user: { ...options.user, id: base64UrlToBuffer(options.user.id) },
      excludeCredentials: (options.excludeCredentials || []).map((credential) => ({ ...credential, id: base64UrlToBuffer(credential.id) })),
    };
  }
  function publicKeyRequestToBrowser(options) {
    return {
      ...options,
      challenge: base64UrlToBuffer(options.challenge),
      allowCredentials: (options.allowCredentials || []).map((credential) => ({ ...credential, id: base64UrlToBuffer(credential.id) })),
    };
  }
  function credentialToJSON(credential) {
    if (!credential) throw new Error('Passkey prompt was cancelled');
    const response = credential.response;
    const json = { id: credential.id, rawId: bufferToBase64Url(credential.rawId), type: credential.type, clientExtensionResults: credential.getClientExtensionResults() };
    if (response.attestationObject) {
      json.response = {
        clientDataJSON: bufferToBase64Url(response.clientDataJSON),
        attestationObject: bufferToBase64Url(response.attestationObject),
        transports: response.getTransports ? response.getTransports() : [],
      };
    } else {
      json.response = {
        clientDataJSON: bufferToBase64Url(response.clientDataJSON),
        authenticatorData: bufferToBase64Url(response.authenticatorData),
        signature: bufferToBase64Url(response.signature),
        userHandle: response.userHandle ? bufferToBase64Url(response.userHandle) : null,
      };
    }
    return json;
  }
  `;
}

function table(rows: string[][]): string {
  if (rows.length === 0) return '<p class="muted">None</p>';
  return `<table>${rows.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('')}</table>`;
}

async function registrySearch(registryUrl: string, query: string, registryToken?: string): Promise<RegistryCandidate[]> {
  const url = new URL('/plugins', registryUrl);
  url.searchParams.set('limit', '20');
  if (query.trim()) url.searchParams.set('query', query.trim());
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        accept: 'application/json',
        ...(registryToken ? { authorization: `Bearer ${registryToken}` } : {}),
      },
    });
    if (!response.ok) return [];
    const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10);
    const maximum = 2 * 1024 * 1024;
    if (Number.isFinite(declared) && declared > maximum) {
      await response.body?.cancel();
      return [];
    }
    if (!response.body) return [];
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximum) {
        await reader.cancel();
        return [];
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { plugins?: unknown[] };
    return (Array.isArray(parsed.plugins) ? parsed.plugins : [])
      .map(normalizeRegistryCandidate)
      .filter((item): item is RegistryCandidate => item !== null);
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeRegistryCandidate(input: unknown): RegistryCandidate | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const value = input as Record<string, unknown>;
  const rawPluginId = stringField(value.pluginId) ?? stringField(value.id) ?? stringField(value.name);
  const split = splitPluginId(rawPluginId);
  const org = stringField(value.org) ?? split.org ?? orgFromPackage(value.packageName ?? value.package) ?? '_';
  const pluginId = split.pluginId ?? rawPluginId;
  const name = stringField(value.name) ?? pluginId;
  if (!name || !pluginId) return null;
  let language: PluginLanguage;
  try { language = normalizePluginLanguage(value.language ?? 'nodejs'); } catch { return null; }
  const packageName = stringField(value.packageName) ?? packageNameFromRegistry(value.package, language) ?? null;
  return {
    org,
    name,
    language,
    pluginId,
    packageName,
    version: stringField(value.version) ?? '0.0.0',
    kind: parseKind(value.kind ?? value.category ?? value.type),
    configSchema: objectField(value.configSchema) ?? objectField(value.schema) ?? objectField(value.validationSchema) ?? null,
    eventSchema: objectField(value.eventSchema) ?? objectField(value.events) ?? null,
  };
}

function splitPluginId(value: string | undefined): { org: string | null; pluginId: string | null } {
  if (!value) return { org: null, pluginId: null };
  const slashIndex = value.indexOf('/');
  if (slashIndex <= 0) return { org: null, pluginId: value };
  return { org: value.slice(0, slashIndex), pluginId: value.slice(slashIndex + 1) };
}

function packageNameFromRegistry(value: unknown, language: string): string | undefined {
  const direct = stringField(value);
  if (direct) return direct;
  const packages = objectField(value);
  return packages ? stringField(packages[language]) : undefined;
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function objectField(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function orgFromPackage(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('@')) return undefined;
  const [org] = value.split('/');
  return org || undefined;
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const parsed = JSON.parse(value) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Expected JSON object');
  return parsed as Record<string, unknown>;
}

function parseStringArray(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed)) throw new Error('Expected JSON array');
  return parsed.filter((item): item is string => typeof item === 'string');
}

function parseKind(value: unknown): 'service' | 'events' | 'observable' | 'config' {
  return value === 'events' || value === 'observable' || value === 'config' ? value : 'service';
}

function parseConfigSection(value: unknown): 'services' | 'events' | 'observable' {
  return value === 'events' || value === 'observable' ? value : 'services';
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return value === true || value === 'true' || value === 'on';
}

function pluginPublishStatus(message: string): number {
  if (message === 'Invalid plugin publish token') return 401;
  if (message.includes('Too many authentication attempts')) return 429;
  if (message === 'Publish token is not authorized for this plugin') return 403;
  if (message.includes('already exists') || message.includes('must be newer')) return 409;
  return 400;
}

function vaultPublishCommand(publicUrl: string, pluginId: string, secret: string): string {
  return `bsb client publish --target "${publicUrl}" --plugin "${pluginId}" --token "${secret}"`;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char] ?? char));
}

function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/<\//g, '<\\/');
}
