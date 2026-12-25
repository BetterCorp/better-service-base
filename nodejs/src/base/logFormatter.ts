/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { DTrace, LogMeta, SafeLogData, UnsafeLogData } from "../interfaces/index.js";
import { Tools } from "./tools.js";

/**
 * Log Formatter
 * This class is used to format the log data to a string
 * @group Logging
 * @category Tools
 * @example
 * ```ts
 * const logFormatter = new LogFormatter();
 * const formattedLog = logFormatter.formatLog("This {a} a log {b}", {
 *  a: "is",
 *  b: "message",
 * });
 * ```
 */
/**
 * @see {@link https://bsbcode.dev/languages/nodejs/types/classes/LogFormatter.html | API: LogFormatter}
 */
export class LogFormatter {
  private isUnsafeLogData(value: any): value is UnsafeLogData {
    return Tools.isObject(value) && !Tools.isNullOrUndefined(value.safeValue);
  }

  private getSafeData<T extends string>(data: LogMeta<T>, key: string) {
    if (Tools.isNullOrUndefined(data)) {
      return null;
    }
    const dataFromKeyVP = (
      data as Record<string, UnsafeLogData | SafeLogData>
    )[
      key
    ];
    if (this.isUnsafeLogData(dataFromKeyVP)) {
      return dataFromKeyVP.safeValue;
    }
    return dataFromKeyVP;
  }

  public formatData(meta: any, key: string) {
    const referencedVar = this.getSafeData(meta, key);
    if (Tools.isNullOrUndefined(referencedVar)) {
      return "*null/undefined*";
    }
    if (Tools.isDate(referencedVar)) {
      return referencedVar.toISOString();
    }
    if (Tools.isString(referencedVar)) {
      return this.escapeText(referencedVar);
    }
    if (Tools.isArray(referencedVar)) {
      return (
        referencedVar as Array<any>
      )
        .map((x) =>
          Tools.isSimpleType(x)
            ? Tools.isString(x)
              ? x
              : x.toString()
            : JSON.stringify(x),
        )
        .join(",");
    }
    /*if (
     Tools.isObject(referencedVar) &&
     Tools.isFunction(referencedVar.toString)
     )
     return referencedVar.toString();*/
    return JSON.stringify(referencedVar);
  }

  private escapeText(value: string): string {
    return value.replace(/[\r\n\u2028\u2029]/g, (character) =>
      character === "\r" ? "\\r" : character === "\n" ? "\\n" : "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
    );
  }

  /** Return metadata that is safe to export to a structured logging backend. */
  public sanitizeMeta(meta?: LogMeta<any>): Record<string, unknown> | undefined {
    if (!meta) return undefined;
    const seen = new WeakSet<object>();
    const sanitize = (value: unknown, depth: number): unknown => {
      if (this.isUnsafeLogData(value)) return sanitize(value.safeValue, depth);
      if (typeof value === "string") return this.escapeText(value).slice(0, 16_384);
      if (value instanceof Date) return value.toISOString();
      if (value instanceof Error) return {
        name: this.escapeText(value.name).slice(0, 256),
        message: this.escapeText(value.message).slice(0, 16_384),
        ...(value.stack ? { stack: this.escapeText(value.stack).slice(0, 32_768) } : {}),
      };
      if (value === null || typeof value === "number" || typeof value === "boolean") return value;
      if (typeof value === "bigint") return value.toString();
      if (typeof value !== "object") return String(value);
      if (depth >= 8) return "[MaxDepth]";
      if (seen.has(value)) return "[Circular]";
      seen.add(value);
      if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitize(item, depth + 1));
      const output: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value).slice(0, 100)) {
        output[key] = sanitize(item, depth + 1);
      }
      return output;
    };
    return sanitize(meta, 0) as Record<string, unknown>;
  }

  public formatLog<T extends string>(trace: DTrace, message: T, meta?: LogMeta<T>): string {

    let nMeta = {
      __t: (!trace.t || trace.t === '') ? 'TRACE ID ERROR' : trace.t,
      __s: (!trace.s || trace.s === '') ? 'SPAN ID ERROR' : trace.s,
      ...(meta ?? {}),
    };
    const dataToParse = `[{__t}:{__s}] ${ message }`.split("{");
    let outString = dataToParse[0];
    for (let i = 1; i < dataToParse.length; i++) {
      const removedVar = dataToParse[i].split("}");
      outString += this.formatData(nMeta, removedVar[0]) + removedVar[1];
    }
    return this.escapeText(outString);
  }
}
