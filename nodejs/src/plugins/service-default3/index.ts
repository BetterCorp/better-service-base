/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: MIT
 *
 * See LICENSE-MIT for details.
 */

import * as av from "anyvali";
import { BSBService, BSBServiceConstructor, createConfigSchema, bsb } from "../../base/index.js";
import { Observable } from "../../interfaces/index.js";
import { createEventSchemas, createReturnableEvent } from "../../interfaces/schema-events.js";

export const Config = createConfigSchema(
  {
    name: 'service-default3',
    description: 'Default service plugin 3 for testing',
    image: '../docs/public/assets/images/bsb-logo.png',
    tags: ['default', 'example', 'test'],
  },
  av.object({})
    .default({})
    .describe("Default service 3 configuration")
);

export const EventSchemas = createEventSchemas({
  onReturnableEvents: {
    onReverseReturnable: createReturnableEvent(
      bsb.object({
        text: bsb.string({ description: 'Text to reverse' })
      }, 'Reverse input parameters'),
      bsb.string({ description: 'Reversed text' }),
      'Reverse a string'
    )
  },
  emitReturnableEvents: {
    calculate: createReturnableEvent(
      bsb.object({
        a: bsb.number({ description: 'First number' }),
        b: bsb.number({ description: 'Second number' })
      }, 'Calculate input parameters'),
      bsb.number({ description: 'Calculation result' }),
      'Calculate with two numbers'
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
  public initAfterPlugins: string[] = ["service-default2"];

  dispose?(): void;

  constructor(config: BSBServiceConstructor<InstanceType<typeof Config>, typeof EventSchemas>) {
    super(config);
  }

  public async init(obs: Observable) {
    obs.log.info( "Initializing service-default3");

    await this.events.onReturnableEvent(
      "onReverseReturnable",
      obs,
      async (obs: Observable, input) => {
        obs.log.warn( "onReverseReturnable ({text})", { text: input.text });
        return input.text.split("").reverse().join("");
      },
    );
  }

  public async run(obs: Observable) {
    obs.log.info( "Running service-default3");

    // NEW API: Use events to calculate with object parameter
    const result = await this.events.emitEventAndReturn(
      "calculate",
      obs,
      {
        a: 18,
        b: 19
      },
      5 // timeout
    );

    obs.log.info( "Calculation result: {result}", { result });
    obs.log.debug( "Debug {a}", { a: "IT IS AN DEBUG!" });
    obs.log.info( "Info {a}", { a: "IT IS AN INFO!" });
    obs.log.warn( "Warning {a}", { a: "IT IS AN WARNING!" });
    obs.log.error( "Error {a}", { a: "IT IS AN ERROR!" });
  }
}
