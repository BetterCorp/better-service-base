/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import type { DEBUG_MODE } from "./logging.js";
import type { SBConfig } from "../serviceBase/config.js";
import type { SBPlugins } from "../serviceBase/plugins.js";
import type { SBObservable } from "../serviceBase/observable.js";
import type { SBEvents } from "../serviceBase/events.js";
import type { SBServices } from "../serviceBase/services.js";

export type BSBRuntimeMode = "dev" | "prod";

/**
 * Configuration options for ServiceBase constructor
 * 
 * @group Main
 * @category Configuration
 * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/BSBOptions.html | API: BSBOptions}
 */
export interface BSBOptions {
  /**
   * Enable debug logging
   * @default true
   */
  debug?: boolean;

  /**
   * Disable development mode (affects plugin loading)
   * @default false
   */
  live?: boolean;

  /**
   * Current working directory
   * @default process.cwd()
   */
  cwd?: string;

  /**
   * Custom application ID (overrides auto-generated ID)
   * @default undefined (auto-generated from hostname + UUID)
   */
  appId?: string;

  /**
   * Deployment region for resource context
   * @default undefined (resolved from BSB_REGION env var)
   */
  region?: string;

  /**
   * Runtime mode controls how plugins are resolved.
   * - `prod`: compiled JavaScript only
   * - `dev`: prefer TypeScript, then fall back to JavaScript
   * @default derived from `live`
   */
  runtimeMode?: BSBRuntimeMode;

  /**
   * Override default configuration handler
   * @default SBConfig
   */
  config?: typeof SBConfig;

  /**
   * Override default plugins handler
   * @default SBPlugins
   */
  plugins?: typeof SBPlugins;

  /**
   * Override default observable handler (unified logging, metrics, tracing)
   * @default SBObservable
   */
  observable?: typeof SBObservable;

  /**
   * Override default events handler
   * @default SBEvents
   */
  events?: typeof SBEvents;

  /**
   * Override default services handler
   * @default SBServices
   */
  services?: typeof SBServices;
}

/**
 * Resolved options with all defaults applied
 * 
 * @group Main
 * @category Configuration
 * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/ResolvedBSBOptions.html | API: ResolvedBSBOptions}
 */
export interface ResolvedBSBOptions {
  debug: boolean;
  live: boolean;
  cwd: string;
  appId: string;
  region?: string;
  mode: DEBUG_MODE;
  runtimeMode: BSBRuntimeMode;
  config: typeof SBConfig;
  plugins: typeof SBPlugins;
  observable: typeof SBObservable;
  events: typeof SBEvents;
  services: typeof SBServices;
}

/**
 * Simple configuration for common use cases
 * 
 * @group Main
 * @category Configuration
 * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/SimpleBSBOptions.html | API: SimpleBSBOptions}
 */
export interface SimpleBSBOptions {
  /**
   * Working directory
   * @default process.cwd()
   */
  cwd?: string;

  /**
   * Configuration file path or object
   */
  config?: string | object;

  /**
   * List of plugins to enable
   * @default ['observable-default', 'events-default']
   */
  plugins?: string[];

  /**
   * Debug mode
   * @default true in development, false in production
   */
  debug?: boolean;
}

/**
 * Factory preset configurations
 * 
 * @group Main
 * @category Configuration
 * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/BSBPreset.html | API: BSBPreset}
 */
export enum BSBPreset {
  /**
   * Minimal setup with basic plugins
   */
  MINIMAL = "minimal",

  /**
   * Development setup with debug logging
   */
  DEVELOPMENT = "development",

  /**
   * Production setup with optimized settings
   */
  PRODUCTION = "production",

  /**
   * Testing setup with mocked components
   */
  TESTING = "testing"
}
