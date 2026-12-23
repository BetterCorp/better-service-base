/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { broadcast } from "./broadcast";
import { emit } from "./emit";
import { emitAndReturn } from "./emitAndReturn";
import { emitStreamAndReceiveStream } from "./emitStreamAndReceiveStream";
import { BSBEventsRef } from "@bsb/base";
import { getEventsConstructorConfig } from "../../../mocks";
import { createTestObservable } from "../../../trace";

export const RunEventsPluginTests = (
  eventsPlugin: typeof BSBEventsRef,
  config: any = undefined,
) => {
  const obs = createTestObservable();
  broadcast(async () => {
    const refP = new eventsPlugin(await getEventsConstructorConfig(config));
    if (refP.init !== undefined) {
      await refP.init(obs);
    }
    return refP;
  }, 100);
  emit(async () => {
    const refP = new eventsPlugin(await getEventsConstructorConfig(config));
    if (refP.init !== undefined) {
      await refP.init(obs);
    }
    return refP;
  }, 100);
  emitAndReturn(async () => {
    const refP = new eventsPlugin(await getEventsConstructorConfig(config));
    if (refP.init !== undefined) {
      await refP.init(obs);
    }
    return refP;
  }, 100);
  emitStreamAndReceiveStream(async () => {
    const refP = new eventsPlugin(await getEventsConstructorConfig(config));
    if (refP.init !== undefined) {
      await refP.init(obs);
    }
    //refP.eas.staticCommsTimeout = 25;
    return refP;
  }, 50);
};
