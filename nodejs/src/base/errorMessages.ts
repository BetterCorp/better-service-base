/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { createFakeDTrace, DTrace, LogMeta, ParamsFromString } from "../interfaces/index.js";
import { LogFormatter } from "./logFormatter.js";

/**
 * @hidden
 */
export type ErrorLogMetaDefinition<T extends string> = {
  trace: DTrace;
  message: T;
  meta: LogMeta<T>;
};
export type ErrorLogMeta<T extends string> = ParamsFromString<T> extends never
  ? [undefined?]
  : [meta: LogMeta<T>];

/**
 * BSBError is a custom error class that allows for better error handling and logging
 *
 * @group Errors
 * @category Tools
 * @param message - The message to log
 * @param meta - Additional information to log with the message
 */
/**
 * @see {@link https://bsbcode.dev/languages/nodejs/types/classes/BSBError.html | API: BSBError}
 */
export class BSBError<T extends string>
  extends Error {
  constructor(
    trace: DTrace,
    message: T,
    ...meta: ErrorLogMeta<T>
  ) {
    const formatter = new LogFormatter();
    super(formatter.formatLog(trace, message, ...meta));
    this.name = "BSBError-" + message;
    this.raw = {
      trace,
      message,
      meta: meta,
    };
  }

  public raw: ErrorLogMetaDefinition<string> | null = null;

  public toString(): string {
    return this.message;
  }
}

/**
 * @hidden
 */
export function BSB_ERROR_METHOD_NOT_IMPLEMENTED(
  className: string,
  method: string,
) {
  return new BSBError(
    createFakeDTrace('base/errorMessages', 'BSB_ERROR_METHOD_NOT_IMPLEMENTED'),
    "Method not implemented: {class}.{method}",
    {
      class: className,
      method: method,
    },
  );
}
