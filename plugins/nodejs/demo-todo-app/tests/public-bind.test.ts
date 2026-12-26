import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { exportSchema } from 'anyvali';
import { TodoConfigSchema } from '../src/plugins/service-demo-todo/index.js';
import { TodoHttpServer } from '../src/plugins/service-demo-todo/http-server.js';

test('native demo contract matches the loopback-only HTTP defaults', () => {
  const path = new URL('../../../contracts/examples/service-demo-todo.json', import.meta.url);
  const contract = JSON.parse(readFileSync(path, 'utf8'));
  const http = contract.configSchema.root.properties.http.properties;
  assert.equal(http.host.default, '127.0.0.1');
  assert.equal(http.cors.default, false);
  assert.deepEqual(contract.configSchema, JSON.parse(JSON.stringify(exportSchema(TodoConfigSchema))));
});

test('unauthenticated demo API rejects non-loopback binds', async () => {
  const server = new TodoHttpServer(
    { port: 3000, host: '0.0.0.0', cors: false },
    process.cwd(),
    async () => ({ status: 200, data: {} }),
  );
  await assert.rejects(
    server.start({} as never, (() => undefined) as never),
    /may only bind to a loopback address/,
  );
});

test('localhost is normalized to a numeric loopback bind', async () => {
  const server = new TodoHttpServer(
    { port: 0, host: 'localhost', cors: false },
    process.cwd(),
    async () => ({ status: 200, data: {} }),
  );
  const obs = { log: { info() {}, error() {} } } as never;
  try {
    await server.start(obs, (() => undefined) as never);
    const address = (server as unknown as { server: { addresses(): Array<{ address: string }> } })
      .server.addresses()[0]?.address;
    assert.equal(address, '127.0.0.1');
  } finally {
    await server.stop();
  }
});
