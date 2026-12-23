/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { DTrace, IPluginObservable } from '../interfaces/index.js';
import { Observable } from '../interfaces/observable.js';
import { PluginObservable } from '../base/PluginObservable.js';
import { ResourceContext } from '../base/ResourceContext.js';

/**
 * @hidden
 */
export function createFakeDTrace(trace?: string, span?: string): DTrace {
  return {
    t: trace ?? '',
    s: span ?? '',
  };
}

/**
 * Create a test Observable with minimal setup for testing
 * @param trace - Optional trace ID (default: 'test-trace')
 * @param span - Optional span ID (default: 'test-span')
 * @param pluginName - Optional plugin name (default: 'test-plugin')
 * @returns Observable for testing
 * @hidden
 */
export function createTestObservable(
  trace?: string,
  span?: string,
  pluginName: string = 'test-plugin'
): Observable {
  const dTrace = createFakeDTrace(trace ?? 'test-trace', span ?? 'test-span');

  // Create minimal resource context
  const resource: ResourceContext = {
    'service.name': pluginName,
    'service.version': '1.0.0-test',
    'service.instance.id': 'test-instance',
    'deployment.environment': 'test',
  };

  // Create stub unified backend - will be replaced by mocks in tests
  const backend: IPluginObservable = {
    // Logging methods
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    // Metrics methods
    createCounter: () => ({ increment: () => {} }),
    createGauge: () => ({ set: () => {}, increment: () => {}, decrement: () => {} }),
    createHistogram: () => ({ record: () => {} }),
    createTimer: () => ({ stop: () => 0 }),
    createTrace: (name: string, attrs?: any) => ({
      id: 'test-trace-id',
      trace: createFakeDTrace('test-trace', 'test-span'),
      error: () => {},
      end: () => {}
    }),
    createSpan: (parentTrace: DTrace, name: string, attrs?: any) => ({
      id: 'child-span-' + name,
      trace: createFakeDTrace(parentTrace.t, 'child-span-' + name), // Preserve parent trace ID
      error: () => {},
      end: () => {}
    }),
  } as any;

  return new PluginObservable(
    dTrace,
    resource,
    backend,
    {}
  );
}
