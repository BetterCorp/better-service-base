// Run only in the isolated registry image rehearsal with a fresh data volume.
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const dir = process.argv[3] ?? '/mnt/temp/bsb-registry';
const now = '2026-01-01T00:00:00.000Z';
const fixtures = ['public', 'private'].map(visibility => {
  const name = 'example-' + visibility;
  const entry = {
    id: 'example/' + name, org: 'example', name, displayName: name, description: 'Synthetic migration fixture',
    version: '1.0.0', majorMinor: '1.0', category: 'service', tags: [], visibility,
    eventSchema: {}, eventCount: 0, emitEventCount: 0, onEventCount: 0,
    returnableEventCount: 0, broadcastEventCount: 0,
    publishedBy: 'example', publishedAt: now, updatedAt: now,
  };
  if (visibility === 'private') entry.language = 'nodejs';
  const file = (entry.language ? entry.language + '@' : '') + entry.version + '.json';
  return { path: join(dir, 'plugins', 'example', name, file), entry };
});

if (process.argv[2] === 'seed') {
  mkdirSync(dir);
  const userId = randomUUID();
  const user = { id: userId, name: 'Test', email: 'ci@example.invalid', active: true,
    permissions: ['read', 'write', 'create-org'], createdAt: now, updatedAt: now };
  const grant = { userId, name: 'smoke', token: randomUUID(), createdAt: now };
  for (const [file, data] of [['users', user], ['tokens', grant]]) {
    writeFileSync(join(dir, file + '.json'), JSON.stringify([data]), { flag: 'wx', mode: 0o600 });
  }
  for (const { path, entry } of fixtures) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(entry), { flag: 'wx' });
  }
} else {
  assert.ok(['publish', 'check'].includes(process.argv[2]));
  const get = async path => {
    const response = await fetch('http://127.0.0.1:3210' + path, {
      headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await get('/health')).status, 'ok');
  const license = 'AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial';
  if (process.argv[2] === 'publish') {
    assert.equal((await get('/plugins')).total, 1);
    const name = 'service-demo';
    const version = '1.0.0';
    const body = JSON.stringify({
      org: 'synthetic', name, version, language: 'nodejs',
      metadata: { displayName: 'Demo', description: 'Smoke test', category: 'service', tags: [], license },
      eventSchema: { pluginName: name, version, events: {} }, documentation: ['# Demo'],
    });
    const post = headers => fetch('http://127.0.0.1:3210/plugins', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      signal: AbortSignal.timeout(5000), body,
    });
    assert.equal((await post({})).status, 401);
    const [grant] = JSON.parse(readFileSync(join(dir, 'tokens.json'), 'utf8'));
    const result = await post({ authorization: 'Bearer ' + grant.token });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).success, true);
  }
  const list = await get('/plugins');
  assert.equal(list.total, 2);
  assert.deepEqual(list.plugins.map(plugin => plugin.name).sort(), ['example-public', 'service-demo']);
  assert.equal(list.plugins.find(plugin => plugin.name === 'service-demo').license, license);
  const index = JSON.parse(readFileSync(join(dir, 'registry-index-v1.json'), 'utf8'));
  assert.equal(index.version, 1);
  assert.equal(index.records.length, fixtures.length + 1);
  for (const { path, entry } of fixtures) assert.equal(readFileSync(path, 'utf8'), JSON.stringify(entry));
  console.log('Registry ready. Both legacy formats preserved, dual licence persisted and private entry filtered.');
}
