/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { Readable } from "node:stream";
import {
  emit,
  broadcast,
  emitAndReturn,
  emitStreamAndReceiveStream,
} from "../../plugins/events-default/events/index.js";
import { Observable } from "../../index.js";
import { BSBEvents, BSBEventsConstructor } from "../../base/BSBEvents.js";
import { createConfigSchema } from "../../base/PluginConfig.js";

export const Config = createConfigSchema(
  {
    name: "events-default",
    description: "Default in-process events plugin for BSB event routing",
    image: "./lib/bsb-logo.png",
    tags: ["core", "events", "default"],
    documentation: [
      "./docs/core-plugins/events-default.md",
      "./docs/core-plugins/events-default-patterns.md",
    ],
  }
);

export class Plugin
  extends BSBEvents<InstanceType<typeof Config>> {
  static Config = Config;
  init?(): void;

  protected broadcast!: broadcast;
  protected emit!: emit;
  protected ear!: emitAndReturn;
  protected eas!: emitStreamAndReceiveStream;

  constructor(config: BSBEventsConstructor<InstanceType<typeof Config>>) {
    super(config);

    this.broadcast = new broadcast(this.__internalObservable);
    this.emit = new emit(this.__internalObservable);
    this.ear = new emitAndReturn(this.__internalObservable);
    this.eas = new emitStreamAndReceiveStream(this.__internalObservable);
  }

  public dispose() {
    this.broadcast.dispose();
    this.emit.dispose();
    this.ear.dispose();
    this.eas.dispose();
  }

  public async onBroadcast(
    obs: Observable,
    pluginName: string,
    event: string,
    listener: { (obs: Observable, args: Array<any>): Promise<void> },
  ): Promise<void> {
    await this.broadcast.onBroadcast(obs, pluginName, event, listener);
  }

  public async emitBroadcast(
    obs: Observable,
    pluginName: string,
    event: string,
    args: Array<any>,
  ): Promise<void> {
    await this.broadcast.emitBroadcast(obs, pluginName, event, args);
  }

  public async onEvent(
    obs: Observable,
    pluginName: string,
    event: string,
    listener: { (obs: Observable, args: Array<any>): Promise<void> },
  ): Promise<void> {
    await this.emit.onEvent(obs, pluginName, event, listener);
  }

  public async emitEvent(
    obs: Observable,
    pluginName: string,
    event: string,
    args: Array<any>,
  ): Promise<void> {
    await this.emit.emitEvent(obs, pluginName, event, args);
  }

  public async onReturnableEvent(
    obs: Observable,
    pluginName: string,
    event: string,
    listener: { (obs: Observable, args: Array<any>): Promise<any> },
  ): Promise<void> {
    await this.ear.onReturnableEvent(obs, pluginName, event, listener);
  }

  public async emitEventAndReturn(
    obs: Observable,
    pluginName: string,
    event: string,
    timeoutSeconds: number,
    args: Array<any>,
  ): Promise<any> {
    return await this.ear.emitEventAndReturn(
      obs,
      pluginName,
      event,
      timeoutSeconds,
      args,
    );
  }

  public async receiveStream(
    obs: Observable,
    pluginName: string,
    event: string,
    listener: { (obs: Observable, error: Error | null, stream: Readable): Promise<void> },
    timeoutSeconds?: number,
  ): Promise<string> {
    return this.eas.receiveStream(obs, pluginName, event, listener, timeoutSeconds);
  }

  public async sendStream(
    obs: Observable,
    pluginName: string,
    event: string,
    streamId: string,
    stream: Readable,
  ): Promise<void> {
    return this.eas.sendStream(obs, pluginName, event, streamId, stream);
  }
}
