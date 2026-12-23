/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import { expect } from "chai";
import { BSBConfig, BSBConfigRef } from "../../base/BSBConfig.js";
import { createTestObservable } from "../trace.js";
import { BSB_ERROR_METHOD_NOT_IMPLEMENTED, BSBError } from "../../base/errorMessages.js";
import { Observable, EventsConfig, ObservableConfig, PluginDefinition, PluginType } from "../../interfaces/index.js";
import { MockSBObservable } from "../mocks.js";

describe("BSBConfig", () => {
  const obs = createTestObservable();

  describe("BSBConfigRef", () => {
    let config: BSBConfigRef;

    beforeEach(() => {
      config = new BSBConfigRef({
        appId: "test-app",
        mode: "development",
        cwd: process.cwd(),
        packageCwd: process.cwd(),
        pluginCwd: process.cwd(),
        pluginName: "test-plugin",
        pluginVersion: "0.0.0",
        config: undefined,
        sbObservable: MockSBObservable(),
      });
    });

    it("should throw not implemented for getObservablePlugins", async () => {
      try {
        await (config as any).getObservablePlugins(obs);
        expect.fail("Should have thrown");
      } catch (error) {
        expect((error as BSBError<string>).toString()).to.equal(BSB_ERROR_METHOD_NOT_IMPLEMENTED("BSBConfigRef", "getObservablePlugins").toString());
      }
    });

    it("should throw not implemented for getEventsPlugins", async () => {
      try {
        await config.getEventsPlugins(obs);
        expect.fail("Should have thrown");
      } catch (error) {
        expect((error as BSBError<string>).toString()).to.equal(BSB_ERROR_METHOD_NOT_IMPLEMENTED("BSBConfigRef", "getEventsPlugins").toString());
      }
    });

    it("should throw not implemented for getServicePlugins", async () => {
      try {
        await config.getServicePlugins(obs);
        expect.fail("Should have thrown");
      } catch (error) {
        expect((error as BSBError<string>).toString()).to.equal(BSB_ERROR_METHOD_NOT_IMPLEMENTED("BSBConfigRef", "getServicePlugins").toString());
      }
    });

    it("should throw not implemented for getPluginConfig", async () => {
      try {
        await config.getPluginConfig(obs, "events", "test-plugin");
        expect.fail("Should have thrown");
      } catch (error) {
        expect((error as BSBError<string>).toString()).to.equal(BSB_ERROR_METHOD_NOT_IMPLEMENTED("BSBConfigRef", "getPluginConfig").toString());
      }
    });

    it("should throw not implemented for getServicePluginDefinition", async () => {
      try {
        await config.getServicePluginDefinition(obs, "test-plugin");
        expect.fail("Should have thrown");
      } catch (error) {
        expect((error as BSBError<string>).toString()).to.equal(BSB_ERROR_METHOD_NOT_IMPLEMENTED("BSBConfigRef", "getServicePluginName").toString());
      }
    });
  });

  describe("Concrete Implementation", () => {
    class TestConfig extends BSBConfig {
      constructor(config: any) {
        super(config);
      }

      dispose(): void {
        // No-op for testing
      }

      async init(obs: Observable): Promise<void> {
        // No-op for testing
      }

      async getObservablePlugins(obs: Observable): Promise<Record<string, ObservableConfig>> {
        return {
          "test-plugin": {
            enabled: true,
            plugin: "test-plugin",
            version: "0.0.0"
          }
        };
      }

      async getEventsPlugins(obs: Observable): Promise<Record<string, EventsConfig>> {
        return {
          "test-plugin": {
            enabled: true,
            plugin: "test-plugin",
            version: "0.0.0"
          }
        };
      }

      async getServicePlugins(obs: Observable): Promise<Record<string, PluginDefinition>> {
        return {
          "test-plugin": {
            enabled: true,
            plugin: "test-plugin",
            version: "0.0.0"
          }
        };
      }

      async getPluginConfig(obs: Observable, pluginType: PluginType, plugin: string): Promise<object | null> {
        return {
          key: "value"
        };
      }

      async getServicePluginDefinition(obs: Observable, pluginName: string): Promise<{ name: string; enabled: boolean }> {
        return {
          name: pluginName,
          enabled: true
        };
      }
    }

    let config: TestConfig;

    beforeEach(() => {
      config = new TestConfig({
        appId: "test-app",
        mode: "development",
        cwd: process.cwd(),
        packageCwd: process.cwd(),
        pluginCwd: process.cwd(),
        pluginName: "test-plugin",
        pluginVersion: "0.0.0",
        config: undefined,
        sbObservable: MockSBObservable(),
      });
    });

    it("should return observable plugins config", async () => {
      const result = await config.getObservablePlugins(obs);
      expect(result).to.deep.equal({
        "test-plugin": {
          enabled: true,
          plugin: "test-plugin",
          version: "0.0.0"
        }
      });
    });

    it("should return events plugins config", async () => {
      const result = await config.getEventsPlugins(obs);
      expect(result).to.deep.equal({
        "test-plugin": {
          enabled: true,
          plugin: "test-plugin",
          version: "0.0.0"
        }
      });
    });

    it("should return service plugins config", async () => {
      const result = await config.getServicePlugins(obs);
      expect(result).to.deep.equal({
        "test-plugin": {
          enabled: true,
          plugin: "test-plugin",
          version: "0.0.0"
        }
      });
    });

    it("should return plugin config", async () => {
      const result = await config.getPluginConfig(obs, "events", "test-plugin");
      expect(result).to.deep.equal({
        key: "value"
      });
    });

    it("should return service plugin definition", async () => {
      const result = await config.getServicePluginDefinition(obs, "test-plugin");
      expect(result).to.deep.equal({
        name: "test-plugin",
        enabled: true
      });
    });

    it("should do nothing when run is called", () => {
      expect(() => config.run()).to.not.throw();
    });
  });
});
