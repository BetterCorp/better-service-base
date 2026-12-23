/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { DTrace } from './metrics.js';
import {DynamicallyReferencedMethodBase} from "./tools.js";

export type DynamicallyReferencedMethodOnIEvents<
    Interface extends DynamicallyReferencedMethodBase,
    Method extends keyof Interface,
    hasReturnable extends boolean = false
> = Interface[Method] extends (...a: infer Arguments) => infer Return
    ? [
      event: Method,
      trace: DTrace, 
      listener: {
        (trace: DTrace, ...a: Arguments): hasReturnable extends true
                           ? Return
                           : void | Promise<void>;
      }
    ]
    : [event: Method, noMatchingEvent: never];

export type DynamicallyReferencedMethodEmitIEvents<
    Interface extends DynamicallyReferencedMethodBase,
    Method extends keyof Interface
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
> = Interface[Method] extends (...a: infer Arguments) => infer Return
    ? [event: Method, trace: DTrace, ...a: Arguments]
    : [event: Method, noMatchingEvent: never];

export type DynamicallyReferencedMethodEmitEARIEvents<
    Interface extends DynamicallyReferencedMethodBase,
    Method extends keyof Interface,
    ArgsReference extends boolean = true
    //ShowTimeout extends boolean = true
> = ArgsReference extends true
    ? // eslint-disable-next-line @typescript-eslint/no-unused-vars
    Interface[Method] extends (...a: infer Arguments) => infer Return
    ? //? ShowTimeout extends true
    [event: Method, trace: DTrace, timeoutSeconds?: number, ...a: Arguments]
    : //: [event: Method, ...a: Arguments]
    [event: Method, noMatchingEvent: never]
    : Interface[Method] extends (...a: infer Arguments) => infer Return
      ? Return extends Promise<unknown>
        ? Return
        : Promise<Return>
      : Promise<never>;

/**
 * @hidden
 */
export const EventsEventTypesBase = {
  onBroadcast: "onBroadcast",
  emitBroadcast: "emitBroadcast",
  onEvent: "onEvent",
  emitEvent: "emitEvent",
  onReturnableEvent: "onReturnableEvent",
  emitEventAndReturn: "emitEventAndReturn",
  emitEventAndReturnTimed: "emitEventAndReturnTimed",
  receiveStream: "receiveStream",
  sendStream: "sendStream",
} as const;
/**
 * @hidden
 */
export type EventsEventBaseTypes =
    (typeof EventsEventTypesBase)[keyof typeof EventsEventTypesBase];
/**
 * @hidden
 */
export type EventsEventTypes =
    | "onEventSpecific"
    | "emitEventSpecific"
    | "onReturnableEventSpecific"
    | "emitEventAndReturnSpecific"
    | "emitEventAndReturnTimedSpecific"
    | EventsEventBaseTypes;
