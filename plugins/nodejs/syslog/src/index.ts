/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

// Syslog server exports (receives syslog messages)
export {
  SyslogMessageSchema,
  type SyslogMessage,
  SyslogServerConfigSchema,
  type SyslogServerConfig,
  Config as SyslogServerConfigClass,
  EventSchemas as SyslogServerEventSchemas,
  Plugin as SyslogServerPlugin,
  Client as SyslogServerClient,
} from "./plugins/service-syslog-server/index.js";

// Syslog client observable exports (sends logs to syslog)
export {
  SyslogClientConfigSchema,
  type SyslogClientConfig,
  Config as SyslogClientConfigClass,
  Plugin as SyslogClientPlugin,
} from "./plugins/observable-syslog/index.js";
