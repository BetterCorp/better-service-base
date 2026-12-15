import assert from 'node:assert/strict';
import test from 'node:test';
import { LoginVerification } from '../src/plugins/service-config-vault/login-verification.ts';

test('login verification accepts only bounded integer concurrency', () => {
  for (const limit of [1, 4]) new LoginVerification(limit);
  for (const limit of [-1, 0, 1.5, 5, NaN, Infinity]) {
    assert.throws(() => new LoginVerification(limit), RangeError);
  }
});

test('two default slots share capacity and allow only one exhausted check', async () => {
  const scheduler = new LoginVerification();
  const held = Promise.withResolvers<boolean>();
  const first = scheduler.tryRun(true, () => held.promise);
  const unexpected = async () => assert.fail('busy work must not start');
  assert.equal(await scheduler.tryRun(true, unexpected), undefined);
  const second = scheduler.tryRun(false, () => held.promise);
  assert.equal(await scheduler.tryRun(false, unexpected), undefined);
  held.resolve(false);
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(await scheduler.tryRun(true, async () => true), true);
});

test('a single slot is shared across budget transitions and released on error', async () => {
  const scheduler = new LoginVerification(1);
  const held = Promise.withResolvers<boolean>();
  const first = scheduler.tryRun(false, () => held.promise);
  assert.equal(await scheduler.tryRun(true, async () => true), undefined);
  held.resolve(true);
  assert.equal(await first, true);
  await assert.rejects(scheduler.tryRun(true, async () => { throw new Error('check failed'); }), /check failed/);
  assert.equal(await scheduler.tryRun(true, async () => false), false);
});

test('normal checks at capacity are declined without queuing', async () => {
  const scheduler = new LoginVerification(1);
  const held = Promise.withResolvers<boolean>();
  const first = scheduler.tryRun(false, () => held.promise);
  let calls = 0;
  const check = async () => { calls++; return true; };
  assert.equal(await scheduler.tryRun(false, check), undefined);
  held.resolve(false);
  assert.equal(await first, false);
  assert.equal(calls, 0);
  assert.equal(await scheduler.tryRun(false, check), true);
  assert.equal(calls, 1);
});
