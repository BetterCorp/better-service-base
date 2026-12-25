/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { BSBError } from "../base/index.js";
import { ParamsFromString } from "./tools.js";
import { DTrace } from "./metrics.js";

/**
 * The debug mode of the app
 * @see {@link https://bsbcode.dev/languages/nodejs/types/modules.html#module-interfaces_logging | API: interfaces/logging}
 * @example "production" - production mode with no debug
 * @example "production-debug" - production mode with debug
 * @example "development" - development mode with debug
 */
export type DEBUG_MODE = "production" | "production-debug" | "development";

export type SafeLogData =
  | string
  | number
  | boolean
  | Array<string | number | boolean>
  | Object;
export type UnsafeLogData = {
  value: string | number | boolean | Array<string | number | boolean> | Object; // Unsafe and unsanitized data
  safeValue: SafeLogData; // Safe and sanitized data
}; // Data can contain sensitive information

export type LogMeta<T extends string> = Record<
  ParamsFromString<T>,
  UnsafeLogData | SafeLogData
>;

/**
 * If you are going to make an object or something, use LogMeta instead.
 * @see {@link https://bsbcode.dev/languages/nodejs/types/modules.html#module-interfaces_logging | API: interfaces/logging}
 */
export type SmartLogMeta<T extends string> = ParamsFromString<T> extends never
  ? [undefined?]
  : [meta: Record<ParamsFromString<T>, UnsafeLogData | SafeLogData>];

/**
 * @group Logging
 * @category Plugin Development Tools
 * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/IPluginLogging.html | API: IPluginLogging}
 */
export interface IPluginLogging {
  /**
   * Log an informational message with meta data.
   * @param trace - The trace object.
   * @param message - The message to log.
   * @param meta - The meta data to log.
   * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/IPluginLogging.html#info | API: IPluginLogging#info}
   */
  info<T extends string>(trace: DTrace, message: T, ...meta: SmartLogMeta<T>): void;

  /**
   * Log a warning message with meta data.
   * @param trace - The trace object.
   * @param message - The message to log.
   * @param meta - The meta data to log.
   * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/IPluginLogging.html#warn | API: IPluginLogging#warn}
   */
  warn<T extends string>(trace: DTrace, message: T, ...meta: SmartLogMeta<T>): void;

  /**
   * Log a debug message with meta data.
   * @param trace - The trace object.
   * @param message - The message to log.
   * @param meta - The meta data to log.
   * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/IPluginLogging.html#debug | API: IPluginLogging#debug}
   */
  debug<T extends string>(trace: DTrace, message: T, ...meta: SmartLogMeta<T>): void;

  /**
   * Log an error message with meta data.
   * @param trace - The trace object.
   * @param message - The message to log.
   * @param meta - The meta data to log.
   * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/IPluginLogging.html#error | API: IPluginLogging#error}
   */
  error<T extends string>(
    trace: DTrace,
    message: T,
    ...meta: SmartLogMeta<T>
  ): void;

  /**
   * Log an error message with meta data.
   * @param error - The error to log.
   * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/IPluginLogging.html#error | API: IPluginLogging#error}
   */
  error<T extends string>(error: BSBError<T>): void;
}

/**
 * @hidden
 */
export const LoggingEventTypesBase = {
  debug: "debug",
  info: "info",
  warn: "warn",
  error: "error",
} as const;
/**
 * @hidden
 */
export type LoggingEventTypes =
  (typeof LoggingEventTypesBase)[keyof typeof LoggingEventTypesBase];
