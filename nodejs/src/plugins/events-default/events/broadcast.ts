/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { EventEmitter } from "node:events";
import { Observable, IPluginLogging } from "../../../index.js";

export class broadcast extends EventEmitter {
  constructor(_log: IPluginLogging) {
    super();
  }

  public dispose() {
    this.removeAllListeners();
  }

  public async onBroadcast(
    obs: Observable,
    pluginName: string,
    event: string,
    listener: { (obs: Observable, args: Array<any>): Promise<void> }
  ): Promise<void> {
    obs.log.debug("onBroadcast: listening to {pluginName}-{event}", {
      pluginName,
      event,
    });
    this.on(`${ pluginName }-${ event }`, async (eobs: Observable, args: any[]) => {
      // Create child observable for receiving the broadcast
      const receiveObs = eobs.startSpan("onBroadcast:receive", {
        pluginName,
        event,
      });

      try {
        await listener(receiveObs, args);
      } catch (error: any) {
        const errorObj = error instanceof Error ? error : new Error(error?.message || String(error));
        receiveObs.error(errorObj);
        throw error;
      } finally {
        receiveObs.end();
      }
    });
  }

  public async emitBroadcast(
    obs: Observable,
    pluginName: string,
    event: string,
    args: Array<any>
  ): Promise<void> {
    // Create child observable for sending the broadcast
    const sendObs = obs.startSpan("emitBroadcast:send", {
      pluginName,
      event,
    });

    try {
      sendObs.log.debug("emitBroadcast: emitting {pluginName}-{event}", {
        pluginName, event,
      });
      this.emit(`${ pluginName }-${ event }`, sendObs, args);
    } catch (error: any) {
      const errorObj = error instanceof Error ? error : new Error(error?.message || String(error));
      sendObs.error(errorObj);
      throw error;
    } finally {
      sendObs.end();
    }
  }
}
