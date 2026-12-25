/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: MIT
 *
 * See LICENSE-MIT for details.
 */

import { Observable } from "../../index.js";
import { BSBService, BSBServiceConstructor, createConfigSchema, bsb } from "../../base/index.js";
import { createEventSchemas, createReturnableEvent } from "../../interfaces/schema-events.js";
import * as av from "anyvali";

export const Config = createConfigSchema(
  {
    name: 'service-default4',
    description: 'Default service plugin 4 for testing',
    image: '../docs/public/assets/images/bsb-logo.png',
    tags: ['default', 'example', 'test'],
  },
  av.optional(av.object({}).describe("Default service 4 configuration")).default({})
    .describe("Optional default service 4 configuration")
);

export const EventSchemas = createEventSchemas({
  emitReturnableEvents: {
    onReverseReturnable: createReturnableEvent(
      bsb.object({
        text: bsb.string({ description: 'Text to reverse' })
      }, 'Reverse input parameters'),
      bsb.string({ description: 'Reversed text' }),
      'Reverse text string'
    )
  }
});

export class Plugin extends BSBService<InstanceType<typeof Config>, typeof EventSchemas> {
  static Config = Config;
  static EventSchemas = EventSchemas;
  // PLUGIN_CLIENT auto-generated from Config.metadata

  public initBeforePlugins?: string[] | undefined;
  public runBeforePlugins?: string[] | undefined;
  public runAfterPlugins?: string[] | undefined;
  public override initAfterPlugins: string[] = [];

  dispose?(): void;
  init?(): void | Promise<void>;

  constructor(config: BSBServiceConstructor<InstanceType<typeof Config>, typeof EventSchemas>) {
    super(config);
  }

  public override async run(obs: Observable) {
    obs.log.info("Running service-default4");
  }
}
