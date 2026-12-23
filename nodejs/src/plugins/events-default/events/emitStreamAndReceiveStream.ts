/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { BSBError, Observable, IPluginLogging } from "../../../index.js";

export class emitStreamAndReceiveStream
  extends EventEmitter {
  // If we try receive or send a stream and the other party is not ready for some reason, we will automatically timeout in 5s.
  private readonly staticCommsTimeout = 1000;

  constructor(_log: IPluginLogging) {
    super();
  }

  public dispose() {
    this.removeAllListeners();
  }

  async receiveStream(
    obs: Observable,
    pluginName: string,
    event: string,
    listener: { (eobs: Observable, error: Error | null, stream: Readable): Promise<void> },
    timeoutSeconds: number = 60,
  ): Promise<string> {
    // Create child observable for receiving stream
    const receiveObs = obs.startSpan("receiveStream:receive", {
      event,
      pluginName,
      timeoutSeconds,
    });

    const streamId = `${randomUUID()}=${timeoutSeconds}`;
    receiveObs.log.debug("receiveStream: listening to {streamId} ({pluginName}-{event})", {
      streamId,
      pluginName,
      event,
    });

    const self = this;
    return new Promise((resolve) => {
      const receiptTimeoutHandler: NodeJS.Timeout = setTimeout(() => {
        const timeoutError = new BSBError(receiveObs.trace, "Receive Receipt Timeout");
        receiveObs.error(timeoutError);
        listener(receiveObs, timeoutError, null!);
        self.emit(`${streamId}-error`, receiveObs, timeoutError);
        self.removeAllListeners(streamId);
        receiveObs.end();
      }, self.staticCommsTimeout);

      self.once(streamId, (eobs: Observable, stream: Readable): void => {
        clearTimeout(receiptTimeoutHandler);
        self.emit(`${streamId}-emit`);

        stream.on("error", (error: any) => {
          const errorObj = error instanceof Error ? error : new Error(error?.message || String(error));
          receiveObs.error(errorObj);
          self.emit(`${streamId}-error`, errorObj);
        });

        stream.on("end", () => {
          self.emit(`${streamId}-end`);
          receiveObs.end();
        });

        listener(receiveObs, null, stream);
      });

      resolve(streamId);
    });
  }

  async sendStream(
    obs: Observable,
    pluginName: string,
    event: string,
    streamId: string,
    stream: Readable,
  ): Promise<void> {
    // Create child observable for sending stream
    const sendObs = obs.startSpan("sendStream:send", {
      event,
      pluginName,
      streamId
    });

    sendObs.log.debug("sendStream: emitting {streamId}", { streamId });

    const self = this;
    return new Promise((resolve, rejectI) => {
      const timeout = Number.parseInt(streamId.split("=")[1]);

      const clearSessions = (e?: Error) => {
        stream.destroy(e);
        if (receiptTimeoutHandler !== null) {
          clearTimeout(receiptTimeoutHandler);
        }
        receiptTimeoutHandler = null;
        clearTimeout(timeoutHandler);
        self.removeAllListeners(`${streamId}-emit`);
        self.removeAllListeners(`${streamId}-end`);
        self.removeAllListeners(`${streamId}-error`);
        sendObs.end();
      };

      const reject = (e: Error) => {
        clearSessions(e);
        sendObs.error(e);
        rejectI(e);
      };

      let receiptTimeoutHandler: NodeJS.Timeout | null = setTimeout(() => {
        const timeoutError = new BSBError(sendObs.trace, "Send Receipt Timeout");
        reject(timeoutError);
      }, self.staticCommsTimeout);

      const timeoutHandler = setTimeout(() => {
        const timeoutError = new BSBError(sendObs.trace, "Stream Timeout");
        reject(timeoutError);
      }, timeout * 1000);

      self.once(`${streamId}-emit`, () => {
        if (receiptTimeoutHandler !== null) {
          clearTimeout(receiptTimeoutHandler);
        }
        receiptTimeoutHandler = null;
      });

      self.once(`${streamId}-end`, () => {
        clearSessions();
        resolve();
      });

      self.once(`${streamId}-error`, (error: Error) => reject(error));

      self.emit(streamId, sendObs, stream);
    });
  }
}
