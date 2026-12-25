/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { v7 as randomUUID } from "uuid";
import { hostname } from "node:os";
import { BSBOptions, ResolvedBSBOptions, SimpleBSBOptions, BSBPreset, DEBUG_MODE, BSBRuntimeMode } from "../interfaces/index.js";
import { SBConfig } from "../serviceBase/config.js";
import { SBPlugins } from "../serviceBase/plugins.js";
import { SBObservable } from "../serviceBase/observable.js";
import { SBEvents } from "../serviceBase/events.js";
import { SBServices } from "../serviceBase/services.js";

/**
 * Resolves BSB options with defaults
 * 
 * @param options - User provided options
 * @returns Resolved options with all defaults applied
 * 
 * @group Main
 * @category Factory
 */
export function resolveBSBOptions(options: BSBOptions = {}): ResolvedBSBOptions {
  const {
    debug = true,
    live = false,
    cwd = process.cwd(),
    appId,
    region,
    runtimeMode,
    config = SBConfig,
    plugins = SBPlugins,
    observable = SBObservable,
    events = SBEvents,
    services = SBServices
  } = options;

  // Determine debug mode
  let mode: DEBUG_MODE;
  if (live === false) {
    mode = "development";
  } else if (debug === true) {
    mode = "production-debug";
  } else {
    mode = "production";
  }

  const resolvedRuntimeMode: BSBRuntimeMode = runtimeMode ?? (live ? "prod" : "dev");

  // Generate app ID if not provided
  let resolvedAppId: string;
  if (appId) {
    resolvedAppId = appId;
  } else if (typeof process.env.BSB_APP_ID === "string" && process.env.BSB_APP_ID.length > 2) {
    resolvedAppId = process.env.BSB_APP_ID;
  } else {
    resolvedAppId = `${hostname()}-${randomUUID()}`;
  }

  // Resolve region from option → env → undefined
  let resolvedRegion: string | undefined;
  if (region) {
    resolvedRegion = region;
  } else if (typeof process.env.BSB_REGION === "string" && process.env.BSB_REGION.length > 0) {
    resolvedRegion = process.env.BSB_REGION;
  } else {
    resolvedRegion = undefined;
  }

  return {
    debug,
    live,
    cwd,
    appId: resolvedAppId,
    region: resolvedRegion,
    mode,
    runtimeMode: resolvedRuntimeMode,
    config,
    plugins,
    observable,
    events,
    services
  };
}

/**
 * Creates BSBOptions from simple configuration
 * 
 * @param simple - Simple configuration options
 * @returns BSBOptions for ServiceBase
 * 
 * @group Main
 * @category Factory
 */
export function fromSimpleOptions(simple: SimpleBSBOptions = {}): BSBOptions {
  const {
    cwd = process.cwd(),
    debug = process.env.NODE_ENV !== "production"
  } = simple;

  // TODO: Handle config file loading and plugin list processing
  // This would need integration with the config system
  
  return {
    debug,
    cwd,
    live: process.env.NODE_ENV === "production"
  };
}

/**
 * Creates BSBOptions from preset configuration
 * 
 * @param preset - Preset type
 * @param overrides - Additional options to override preset defaults
 * @returns BSBOptions for ServiceBase
 * 
 * @group Main
 * @category Factory
 */
export function fromPreset(preset: BSBPreset, overrides: Partial<BSBOptions> = {}): BSBOptions {
  let baseOptions: BSBOptions;

  switch (preset) {
    case BSBPreset.MINIMAL:
      baseOptions = {
        debug: false,
        live: true,
        cwd: process.cwd()
      };
      break;

    case BSBPreset.DEVELOPMENT:
      baseOptions = {
        debug: true,
        live: false,
        cwd: process.cwd()
      };
      break;

    case BSBPreset.PRODUCTION:
      baseOptions = {
        debug: false,
        live: true,
        cwd: process.cwd()
      };
      break;

    case BSBPreset.TESTING:
      baseOptions = {
        debug: true,
        live: false,
        cwd: process.cwd()
        // TODO: Add mock implementations for testing
      };
      break;

    default:
      throw new Error(`Unknown preset: ${preset}`);
  }

  return {
    ...baseOptions,
    ...overrides
  };
}
