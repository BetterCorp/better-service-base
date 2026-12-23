/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { EventEmitter } from "node:events";
import { BSBError, Observable, IPluginLogging } from "../../../index.js";

export class emitAndReturn
  extends EventEmitter {
  constructor(_log: IPluginLogging) {
    super();
  }

  public dispose() {
    this.removeAllListeners();
  }

  public async onReturnableEvent(
    obs: Observable,
    pluginName: string,
    event: string,
    listener: { (obs: Observable, args: Array<any>): Promise<any> },
  ): Promise<void> {
    obs.log.debug("onReturnableEvent: listening to {pluginName}-{event}", {
      pluginName,
      event,
    });
    this.on(`${ pluginName }-${ event }`, async (eobs: Observable, resolve, reject, data) => {
      // Create child observable for receiving and handling the returnable event
      const receiveObs = eobs.startSpan("onReturnableEvent:receive", {
        pluginName,
        event,
      });

      try {
        const result = await listener(receiveObs, data);
        resolve(result);
      } catch (error: any) {
        const errorObj = error instanceof Error ? error : new Error(error?.message || String(error));
        receiveObs.error(errorObj);
        reject(error);
      } finally {
        receiveObs.end();
      }
    });
  }

  public async emitEventAndReturn(
    obs: Observable,
    pluginName: string,
    event: string,
    timeoutSeconds: number,
    args: Array<any>,
  ): Promise<any> {
    // Create child observable for sending the returnable event
    const sendObs = obs.startSpan("emitEventAndReturn:send", {
      pluginName,
      event,
      timeoutSeconds
    });

    sendObs.log.debug("emitReturnableEvent: emitting {pluginName}-{event}", {
      pluginName, event,
    });

    const self = this;
    return new Promise((resolve, reject) => {
      const timeoutHandler = setTimeout(() => {
        const timeoutError = new BSBError(sendObs.trace, "Timeout: {pluginName}-{event}", {
          pluginName,
          event,
        });
        sendObs.error(timeoutError);
        sendObs.end();
        reject(timeoutError);
      }, timeoutSeconds * 1000);

      self.emit(
        `${ pluginName }-${ event }`,
        sendObs,
        (result: any) => {
          clearTimeout(timeoutHandler);
          resolve(result);
          sendObs.end();
        },
        (error: any) => {
          clearTimeout(timeoutHandler);
          const errorObj = error instanceof Error ? error : new Error(error?.message || String(error));
          sendObs.error(errorObj);
          reject(error);
          sendObs.end();
        },
        args,
      );
    });
  }
}
