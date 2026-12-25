/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { EventEmitter } from "node:events";
import { Observable, IPluginLogging } from "../../../index.js";
import { randomUUID } from "node:crypto";

export class emit
  extends EventEmitter {
  private _lastReceivedMessageIds: Array<string> = [];
  private set lastReceivedMessageIds(value: string) {
    // remove after 50 messages
    if (this._lastReceivedMessageIds.length > 50) {
      this._lastReceivedMessageIds.shift();
    }
    this._lastReceivedMessageIds.push(value);
  }

  constructor(_log: IPluginLogging) {
    super();
  }

  public dispose() {
    this.removeAllListeners();
  }

  public async onEvent(
    obs: Observable,
    pluginName: string,
    event: string,
    listener: { (obs: Observable, args: Array<any>): Promise<void> },
  ): Promise<void> {
    obs.log.debug("onEvent: listening to {pluginName}-{event}", {
      pluginName,
      event,
    });
    this.on(`${ pluginName }-${ event }`, async (eobs: Observable, args: any) => {
      if (this._lastReceivedMessageIds.includes(args.msgID)) {
        return;
      }
      this.lastReceivedMessageIds = args.msgID;

      // Create child observable for receiving the event
      const receiveObs = eobs.startSpan("onEvent:receive", {
        pluginName,
        event,
        messageId: args.msgID
      });

      try {
        await listener(receiveObs, args.data);
      } catch (error: any) {
        const errorObj = error instanceof Error ? error : new Error(error?.message || String(error));
        receiveObs.error(errorObj);
        throw error;
      } finally {
        receiveObs.end();
      }
    });
  }

  public async emitEvent(
    obs: Observable,
    pluginName: string,
    event: string,
    args: Array<any>,
  ): Promise<void> {
    const msgID = randomUUID();

    // Create child observable for sending the event
    const sendObs = obs.startSpan("emitEvent:send", {
      pluginName,
      event,
      messageId: msgID
    });

    try {
      sendObs.log.debug("emitEvent: emitting {pluginName}-{event}", {
        pluginName, event,
      });

      this.emit(`${ pluginName }-${ event }`, sendObs, {
        msgID,
        data: args,
      });
    } catch (error: any) {
      const errorObj = error instanceof Error ? error : new Error(error?.message || String(error));
      sendObs.error(errorObj);
      throw error;
    } finally {
      sendObs.end();
    }
  }
}
