/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { MainBaseConfig } from "./base.js";

/**
 * Resource context following OpenTelemetry semantic conventions
 * @group Observability
 * @category Resource Context
 * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/ResourceContext.html | API: ResourceContext}
 */
export interface ResourceContext {
  /**
   * Service name (plugin name)
   */
  'service.name': string;
  /**
   * Service version (plugin version)
   */
  'service.version': string;
  /**
   * Service instance ID (app ID)
   */
  'service.instance.id': string;
  /**
   * Deployment environment (mode)
   */
  'deployment.environment': string;
  /**
   * Deployment region (optional)
   */
  'deployment.region'?: string;
}

/**
 * Builder for creating ResourceContext from MainBaseConfig
 * @group Observability
 * @category Resource Context
 * @see {@link https://bsbcode.dev/languages/nodejs/types/classes/ResourceContextBuilder.html | API: ResourceContextBuilder}
 */
export class ResourceContextBuilder {
  /**
   * Build a ResourceContext from MainBaseConfig
   * @param config - The main base config
   * @param region - Optional deployment region
   * @returns ResourceContext object
   */
  static build(config: MainBaseConfig, region?: string): ResourceContext {
    return {
      'service.name': config.pluginName,
      'service.version': config.pluginVersion,
      'service.instance.id': config.appId,
      'deployment.environment': config.mode,
      ...(region && { 'deployment.region': region })
    };
  }
}
