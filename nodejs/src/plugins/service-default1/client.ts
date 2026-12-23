/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: MIT
 *
 * See LICENSE-MIT for details.
 */

import { BSBServiceClient } from "../../index.js";
import { Plugin } from "./index.js";
import { Observable } from "../../interfaces/index.js";

export class testClient extends BSBServiceClient<Plugin> {
  public initBeforePlugins?: string[] | undefined;
  public initAfterPlugins?: string[] | undefined;
  public runBeforePlugins?: string[] | undefined;
  public runAfterPlugins?: string[] | undefined;
  public dispose?(): void;
  public run?(): Promise<void>;
  public readonly pluginName: string = "service-default1";
  private count = 0;

  public async init(obs: Observable): Promise<void> {
    // Handle emittable events
    this.events.onEvent("onEmittable", obs, async (obs: Observable, input: any) => {
      obs.log.warn( "onEmittable ({a},{b})", { a: input.a, b: input.b });
    });

    // Handle returnable events
    this.events.onReturnableEvent("onReverseReturnable", obs, async (obs: Observable, input: any) => {
      this.count++;
      obs.log.warn( "onReverseReturnable ({a},{b})", { a: input.a, b: input.b });
      return input.a * input.b;
    });

    // Emit receivable event
    await this.events.emitEvent("onReceivable", obs, { a: 56, b: 7 });
  }

  async abc(obs: Observable, a: number, b: number, c: number, d: number): Promise<void> {
    const abcObs = obs.startSpan('abc', { component: 'test' });

    try {
      const result = await this.events.emitEventAndReturn("onReturnable", abcObs, { a: c, b: d }, 5);
      abcObs.log.warn("TESTING onReturnable ({result})", { result });
    } catch (error) {
      abcObs.error(error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      abcObs.end();
    }
  }
}
