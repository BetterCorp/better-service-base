/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Prevent a plugin package entrypoint from being executed outside BSB.
 * Normal imports are unaffected.
 *
 * @example guardBsbEntrypoint(import.meta.url);
 */
export function guardBsbEntrypoint(importMetaUrl: string): void {
  if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === importMetaUrl) {
    throw new Error(
      "This is a BSB plugin and cannot be executed directly.\n" +
      "Start it with `bsb-plugin-cli start` or the package's `npm start` command.",
    );
  }
}