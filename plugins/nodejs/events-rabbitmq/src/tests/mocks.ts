/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { EventEmitter } from "events";
import {
  BSBEventsConstructor,
  DTrace,
  LogMeta,
  SBObservable,
} from "@bsb/base";
import { BSBError } from "@bsb/base";

export const MockSBObservable = (): SBObservable => {
  const observableBus = new EventEmitter();
  observableBus.on("error", () => {});

  return {
    observableBus,
    isReady: true,
    debug: (plugin: string, trace: DTrace, message: string, meta: LogMeta<any>) => {
      observableBus.emit("debug", plugin, trace, message, meta);
    },
    info: (plugin: string, trace: DTrace, message: string, meta: LogMeta<any>) => {
      observableBus.emit("info", plugin, trace, message, meta);
    },
    warn: (plugin: string, trace: DTrace, message: string, meta: LogMeta<any>) => {
      observableBus.emit("warn", plugin, trace, message, meta);
    },
    error: (plugin: string, trace: DTrace, message: string | BSBError<any>, meta?: LogMeta<any>) => {
      observableBus.emit("error", plugin, trace, message, meta);
    },
    createCounter: (
      timestamp: number,
      pluginName: string,
      name: string,
      description: string,
      help: string,
      labels?: string[],
    ) => {
      observableBus.emit("createCounter", timestamp, pluginName, name, description, help, labels);
    },
    incrementCounter: (
      timestamp: number,
      pluginName: string,
      name: string,
      value: number,
      labels?: Record<string, string>,
    ) => {
      observableBus.emit("incrementCounter", timestamp, pluginName, name, value, labels);
    },
    createGauge: (
      timestamp: number,
      pluginName: string,
      name: string,
      description: string,
      help: string,
      labels?: string[],
    ) => {
      observableBus.emit("createGauge", timestamp, pluginName, name, description, help, labels);
    },
    setGauge: (
      timestamp: number,
      pluginName: string,
      name: string,
      value: number,
      labels?: Record<string, string>,
    ) => {
      observableBus.emit("setGauge", timestamp, pluginName, name, value, labels);
    },
    createHistogram: (
      timestamp: number,
      pluginName: string,
      name: string,
      description: string,
      help: string,
      boundaries?: number[],
      labels?: string[],
    ) => {
      observableBus.emit("createHistogram", timestamp, pluginName, name, description, help, boundaries, labels);
    },
    observeHistogram: (
      timestamp: number,
      pluginName: string,
      name: string,
      value: number,
      labels?: Record<string, string>,
    ) => {
      observableBus.emit("observeHistogram", timestamp, pluginName, name, value, labels);
    },
    startSpan: (
      timestamp: number,
      appId: string,
      pluginName: string,
      traceId: string,
      parentSpanId: string | null,
      spanId: string,
      name: string,
      attributes?: Record<string, string | number | boolean>,
    ) => {
      observableBus.emit("spanStart", { t: traceId, s: spanId }, pluginName, name, attributes);
    },
    endSpan: (
      timestamp: number,
      appId: string,
      pluginName: string,
      traceId: string,
      spanId: string,
      attributes?: Record<string, string | number | boolean>,
    ) => {
      observableBus.emit("spanEnd", { t: traceId, s: spanId }, pluginName, attributes);
    },
    errorSpan: (
      timestamp: number,
      appId: string,
      pluginName: string,
      traceId: string,
      spanId: string,
      error: Error,
      attributes?: Record<string, string | number | boolean>,
    ) => {
      observableBus.emit("spanError", { t: traceId, s: spanId }, pluginName, error, attributes);
    },
    setupObservablePlugins: async () => {},
    init: async () => {},
    run: async () => {},
    dispose: async () => {},
  } as unknown as SBObservable;
};

export const getEventsConstructorConfig = (
  config: any,
): BSBEventsConstructor => {
  return {
    appId: "test-app",
    packageCwd: process.cwd(),
    pluginCwd: process.cwd(),
    cwd: process.cwd(),
    mode: "development",
    pluginName: "test-plugin",
    pluginVersion: "0.0.0",
    sbObservable: MockSBObservable(),
    config: config,
  };
};
