/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { PluginDefinition, FilterDetailed } from "./plugins.js";

/**
 * Observable event types - unified logging, metrics, and tracing events
 * @hidden
 */
export const ObservableEventTypesBase = {
  // Logging events
  debug: "debug",
  info: "info",
  warn: "warn",
  error: "error",
  // Metrics events
  counter: "counter",
  gauge: "gauge",
  histogram: "histogram",
  // Tracing events
  spanStart: "spanStart",
  spanEnd: "spanEnd",
  spanError: "spanError",
} as const;

/**
 * @hidden
 */
export type ObservableEventTypes =
  (typeof ObservableEventTypesBase)[keyof typeof ObservableEventTypesBase];

/**
 * @hidden
 */
export type ObservableFilterDetailed = FilterDetailed<ObservableEventTypes>;

/**
 * Observable filter - controls which events go to which plugin instances
 * @hidden
 */
export type ObservableFilter =
  | ObservableFilterDetailed // eventsDetailed
  | Record<ObservableEventTypes, boolean> // eventsState
  | Record<ObservableEventTypes, Array<string>> // eventsPlugins
  | Array<ObservableEventTypes>; // events

/**
 * Observable plugin configuration
 * @hidden
 */
export interface ObservableConfig extends PluginDefinition {
  filter?: ObservableFilter;
}
