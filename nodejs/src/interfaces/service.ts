/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import {DTrace} from "./metrics.js";

/**
 * Base interface for service events
 * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/ServiceEventsBase.html | API: ServiceEventsBase}
 */
export interface ServiceEventsBase {
  [key: string]: (...args: any[]) => Promise<any> | any;
}

/**
 * Base interface for callable service events
 * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/ServiceEventsCallableBase.html | API: ServiceEventsCallableBase}
 */
export interface ServiceEventsCallableBase {
  [key: string]: (trace: DTrace, ...args: any[]) => Promise<any> | any;
}
/**
 * Default service events interface
 * @see {@link https://bsbcode.dev/languages/nodejs/types/interfaces/ServiceEventsDefault.html | API: ServiceEventsDefault}
 */
export interface ServiceEventsDefault {
  [key: string]: () => never;
}

