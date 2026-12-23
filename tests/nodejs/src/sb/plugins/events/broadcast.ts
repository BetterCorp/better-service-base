/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import * as assert from "assert";
import {randomUUID} from "crypto";
import { BSBEvents, SmartFunctionCallSync, Observable } from "@bsb/base";
import { createTestObservable } from "../../../trace";

const randomName = () => randomUUID();

export function broadcast(
    genNewPlugin: { (): Promise<BSBEvents> },
    maxTimeoutToExpectAResponse: number,
) {
  let emitter: BSBEvents;
  beforeEach(async () => {
    emitter = await genNewPlugin();
  });
  afterEach(function () {
    SmartFunctionCallSync(emitter, emitter.dispose);
  });
  describe("EmitBroadcast", async function (this: Mocha.Suite) {
    this.timeout(maxTimeoutToExpectAResponse + 100);
    describe("emitBroadcast", async () => {
      const emitData = true;
      it("all plugins should receive the event", async () => {
        const thisPlugin = randomName();
        const thisEvent = randomName();
        const obs = createTestObservable();
        let receiveCounter = 0;
        setTimeout(() => {
          if (receiveCounter === 2) {
            return assert.ok(receiveCounter);
          }
          if (receiveCounter === 0) {
            return assert.fail("Event not received");
          }
          assert.fail("Received " + receiveCounter + " events");
        }, maxTimeoutToExpectAResponse);

        await emitter.onBroadcast(obs, thisPlugin, thisEvent, async (receivedObs: Observable, args: any[]) => {
          assert.strictEqual(receivedObs.traceId, obs.traceId);
          receiveCounter++;
        });
        await emitter.onBroadcast(obs, thisPlugin, thisEvent, async (receivedObs: Observable, args: any[]) => {
          assert.strictEqual(receivedObs.traceId, obs.traceId);
          receiveCounter++;
        });
        await emitter.emitBroadcast(obs, thisPlugin, thisEvent, [emitData]);
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      it("diff plugin names should not receive same event", async () => {
        const thisPlugin = randomName();
        const thisPlugin2 = randomName();
        const thisEvent = randomName();
        const obs = createTestObservable();
        let receiveCounter = 0;
        setTimeout(() => {
          if (receiveCounter === 2) {
            return assert.ok(receiveCounter);
          }
          if (receiveCounter === 0) {
            return assert.fail("Event not received");
          }
          assert.fail("Received " + receiveCounter + " events");
        }, maxTimeoutToExpectAResponse);
        await emitter.onBroadcast(obs, thisPlugin, thisEvent, async () => {
          assert.fail("Received on diff plugin name");
        });
        await emitter.onBroadcast(obs, thisPlugin2, thisEvent, async (receivedObs: Observable, args: any[]) => {
          assert.strictEqual(receivedObs.traceId, obs.traceId);
          receiveCounter++;
        });
        await emitter.onBroadcast(obs, thisPlugin2, thisEvent, async (receivedObs: Observable, args: any[]) => {
          assert.strictEqual(receivedObs.traceId, obs.traceId);
          receiveCounter++;
        });
        await emitter.emitBroadcast(obs, thisPlugin2, thisEvent, [emitData]);
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      it("should be able to emit to events with plugin name defined", async () => {
        const thisPlugin = randomName();
        const thisEvent = randomName();
        const obs = createTestObservable();
        const emitTimeout = setTimeout(() => {
          assert.fail("Event not received");
        }, maxTimeoutToExpectAResponse);
        await emitter.onBroadcast(obs, thisPlugin, thisEvent, async (receivedObs: Observable, data: any[]) => {
          clearTimeout(emitTimeout);
          assert.strictEqual(receivedObs.traceId, obs.traceId);
          assert.ok(data[0]);
        });
        await emitter.emitBroadcast(obs, thisPlugin, thisEvent, [emitData]);
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      it("should be able to emit to events with self", async () => {
        const thisCaller = randomName();
        const thisEvent = randomName();
        const obs = createTestObservable();

        const emitTimeout = setTimeout(() => {
          assert.fail("Event not received");
        }, maxTimeoutToExpectAResponse);
        await emitter.onBroadcast(obs, thisCaller, thisEvent, async (receivedObs: Observable, data: any[]) => {
          clearTimeout(emitTimeout);
          assert.strictEqual(receivedObs.traceId, obs.traceId);
          assert.ok(data[0]);
        });
        await emitter.emitBroadcast(obs, thisCaller, thisEvent, [emitData]);
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      it("should be able to emit to events with self multi-args", async () => {
        const thisCaller = randomName();
        const thisEvent = randomName();
        const obs = createTestObservable();

        const emitTimeout = setTimeout(() => {
          assert.fail("Event not received");
        }, maxTimeoutToExpectAResponse);
        await emitter.onBroadcast(obs, thisCaller, thisEvent, async (receivedObs: Observable, data: any[]) => {
          clearTimeout(emitTimeout);
          assert.strictEqual(receivedObs.traceId, obs.traceId);
          assert.deepEqual(data[0], 0);
          assert.deepEqual(data[1], 1);
          assert.deepEqual(data[2], 2);
          assert.deepEqual(data[3], 3);
        });
        await emitter.emitBroadcast(obs, thisCaller, thisEvent, [0, 1, 2, 3]);
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      it("should not be able to emit to other events with plugin name defined", async () => {
        const thisPlugin = randomName();
        const thisEvent = randomName();
        const thisEvent2 = randomName();
        const obs = createTestObservable();

        const emitTimeout = setTimeout(() => {
          assert.ok(true);
        }, maxTimeoutToExpectAResponse);
        await emitter.onBroadcast(obs, thisPlugin, thisEvent, async () => {
          clearTimeout(emitTimeout);
          assert.fail("Event received");
        });
        await emitter.emitBroadcast(obs, thisPlugin, thisEvent2, [emitData]);
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      it("should not be able to emit to other events with self", async () => {
        const thisCaller = randomName();
        const thisEvent = randomName();
        const thisEvent2 = randomName();
        const obs = createTestObservable();

        const emitTimeout = setTimeout(() => {
          assert.ok(true);
        }, maxTimeoutToExpectAResponse);
        await emitter.onBroadcast(obs, thisCaller, thisEvent, async () => {
          clearTimeout(emitTimeout);
          assert.fail("Event received");
        });
        await emitter.emitBroadcast(obs, thisCaller, thisEvent2, [emitData]);
        await new Promise(resolve => setTimeout(resolve, 10));
      });
    });
    describe("onBroadcast", async () => {
      const emitData = "ABCD";
      it("should be able to emit to events with plugin name defined", async () => {
        const thisPlugin = randomName();
        const thisEvent = randomName();
        const obs = createTestObservable();

        const emitTimeout = setTimeout(() => {
          assert.fail("Event not received");
        }, maxTimeoutToExpectAResponse);
        await emitter.onBroadcast(obs, thisPlugin, thisEvent, async (receivedObs: Observable, data: any[]) => {
          clearTimeout(emitTimeout);
          assert.strictEqual(receivedObs.traceId, obs.traceId);
          assert.deepEqual(data[0], emitData);
        });
        await emitter.emitBroadcast(obs, thisPlugin, thisEvent, [emitData]);
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      it("should be able to emit to events with self", async () => {
        const thisCaller = randomName();
        const thisEvent = randomName();
        const obs = createTestObservable();

        const emitTimeout = setTimeout(() => {
          assert.fail("Event not received");
        }, maxTimeoutToExpectAResponse);
        await emitter.onBroadcast(obs, thisCaller, thisEvent, async (receivedObs: Observable, data: any[]) => {
          clearTimeout(emitTimeout);
          assert.strictEqual(receivedObs.traceId, obs.traceId);
          assert.deepEqual(data[0], emitData);
        });
        await emitter.emitBroadcast(obs, thisCaller, thisEvent, [emitData]);
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      it("should not be able to emit to other events with plugin name defined", async () => {
        const thisPlugin = randomName();
        const thisEvent = randomName();
        const thisEvent2 = randomName();
        const obs = createTestObservable();

        const emitTimeout = setTimeout(() => {
          assert.ok(true);
        }, maxTimeoutToExpectAResponse);
        await emitter.onBroadcast(obs, thisPlugin, thisEvent, async () => {
          clearTimeout(emitTimeout);
          assert.fail("Event received");
        });
        await emitter.emitBroadcast(obs, thisPlugin, thisEvent2, [emitData]);
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      it("should not be able to emit to other events with self", async () => {
        const thisCaller = randomName();
        const thisEvent = randomName();
        const thisEvent2 = randomName();
        const obs = createTestObservable();

        const emitTimeout = setTimeout(() => {
          assert.ok(true);
        }, maxTimeoutToExpectAResponse);
        await emitter.onBroadcast(obs, thisCaller, thisEvent, async () => {
          clearTimeout(emitTimeout);
          assert.fail("Event received");
        });
        await emitter.emitBroadcast(obs, thisCaller, thisEvent2, [emitData]);
        await new Promise(resolve => setTimeout(resolve, 10));
      });
    });
    const typesToTest = [
      {
        name: "Null",
        data: null,
      },
      {
        name: "Boolean true",
        data: true,
      },
      {
        name: "Boolean false",
        data: false,
      },
      {
        name: "String",
        data: "HELLO WO4lD",
      },
      {
        name: "Min Number",
        data: Number.MIN_SAFE_INTEGER,
      },
      {
        name: "Max Number",
        data: Number.MAX_SAFE_INTEGER,
      },
      {
        name: "Array",
        data: [
          0,
          "Hello",
          true,
        ],
      },
      {
        name: "Object",
        data: {
          name: "Sarah",
          surname: "Blond",
          age: 24,
          meta: {
            location: [
              -12212,
              55336,
            ],
          },
        },
      },
    ];
    for (const typeToTest of typesToTest) {
      describe(`emitBroadcast ${typeToTest.name}`, async () => {
        it("should be able to emit to events with plugin name defined", async () => {
          const thisPlugin = randomName();
          const thisEvent = randomName();
          const obs = createTestObservable();

          const emitTimeout = setTimeout(() => {
            assert.fail("Event not received");
          }, maxTimeoutToExpectAResponse);
          await emitter.onBroadcast(
              obs,
              thisPlugin,
              thisEvent,
              async (receivedObs: Observable, data: any[]) => {
                clearTimeout(emitTimeout);
                assert.strictEqual(receivedObs.traceId, obs.traceId);
                assert.deepEqual(data[0], typeToTest.data);
              },
          );
          await emitter.emitBroadcast(obs, thisPlugin, thisEvent, [typeToTest.data]);
          await new Promise(resolve => setTimeout(resolve, 10));
        });
        it("should be able to emit to events with self", async () => {
          const thisCaller = randomName();
          const thisEvent = randomName();
          const obs = createTestObservable();

          const emitTimeout = setTimeout(() => {
            assert.fail("Event not received");
          }, maxTimeoutToExpectAResponse);
          await emitter.onBroadcast(
              obs,
              thisCaller,
              thisEvent,
              async (receivedObs: Observable, data: any[]) => {
                clearTimeout(emitTimeout);
                assert.strictEqual(receivedObs.traceId, obs.traceId);
                assert.deepEqual(data[0], typeToTest.data);
              },
          );
          await emitter.emitBroadcast(obs, thisCaller, thisEvent, [typeToTest.data]);
          await new Promise(resolve => setTimeout(resolve, 10));
        });
        it("should not be able to emit to other events with plugin name defined", async () => {
          const thisPlugin = randomName();
          const thisEvent = randomName();
          const thisEvent2 = randomName();
          const obs = createTestObservable();

          const emitTimeout = setTimeout(() => {
            assert.ok(true);
          }, maxTimeoutToExpectAResponse);
          await emitter.onBroadcast(obs, thisPlugin, thisEvent, async () => {
            clearTimeout(emitTimeout);
            assert.fail("Event received");
          });
          await emitter.emitBroadcast(obs, thisPlugin, thisEvent2, [typeToTest.data]);
          await new Promise(resolve => setTimeout(resolve, 10));
        });
        it("should not be able to emit to other events with self", async () => {
          const thisCaller = randomName();
          const thisEvent = randomName();
          const thisEvent2 = randomName();
          const obs = createTestObservable();

          const emitTimeout = setTimeout(() => {
            assert.ok(true);
          }, maxTimeoutToExpectAResponse);
          await emitter.onBroadcast(obs, thisCaller, thisEvent, async () => {
            clearTimeout(emitTimeout);
            assert.fail("Event received");
          });
          await emitter.emitBroadcast(obs, thisCaller, thisEvent2, [typeToTest.data]);
          await new Promise(resolve => setTimeout(resolve, 10));
        });
      });
    }
  });
}
