"use strict";

/*
 * Created with @iobroker/create-adapter v2.3.0
 */

import * as utils from "@iobroker/adapter-core";
import {
  type AdapterMessage,
  handleAdapterMessage,
} from "./api/admin-messages";
import { GoodWeUdp } from "./GoodWe/GoodWe";
import {
  normalizeBooleanConfig,
  normalizeTransport,
  transportPorts,
} from "./lib/config";
import { applyControlWrite, writableStateIds } from "./lib/control";
import { errorMessage } from "./lib/errors";
import { healthFindings } from "./lib/health";
import { readConfiguredIp } from "./lib/goodwe-discovery";
import { GoodWePollScheduler } from "./scheduler";
import GoodWeStateManager from "./states";

class Goodwe extends utils.Adapter {
  inverter = new GoodWeUdp(this);
  states = new GoodWeStateManager(this, this.inverter);
  pollScheduler = new GoodWePollScheduler(
    this,
    this.inverter,
    this.states,
    1000,
  );

  /**
   * @param [options]
   */
  constructor(options: Partial<utils.AdapterOptions> = {}) {
    super({
      ...options,
      name: "goodwe",
    });

    this.on("ready", this.onReady.bind(this));
    this.on("message", this.onMessage.bind(this));
    this.on("stateChange", this.onStateChange.bind(this));
    this.on("unload", this.onUnload.bind(this));
  }

  /**
   * Is called when databases are connected and adapter received configuration.
   */
  async onReady(): Promise<void> {
    // Must run before InitializeObjects(): a mistyped boolean would make the
    // state manager treat an enabled register group as disabled and delete it.
    normalizeBooleanConfig(this.config);

    await this.states.InitializeObjects();
    await this.states.SetConnection(false);

    const configured = readConfiguredIp(this.config.ipAddr);

    if (configured.invalid !== undefined) {
      this.log.error(
        `Invalid inverter IP address "${this.config.ipAddr}": ${configured.invalid}`,
      );
      return;
    }

    if (configured.ip === "") {
      this.log.warn("No inverter IP address configured yet");
      return;
    }

    this.config.ipAddr = configured.ip;

    const transport = normalizeTransport(this.config.transport);

    await this.inverter.Connect(this.config.ipAddr, transportPorts[transport], {
      timeoutMs: this.config.timeoutMs,
      retries: this.config.retries,
      transport,
    });

    // Only after the first connection attempt: until then the inverter counts
    // as offline, and a write to an offline inverter is refused.
    if (this.states.IsControlEnabled()) {
      await Promise.all(
        writableStateIds().map((state) => this.subscribeStatesAsync(state)),
      );

      this.log.info("Inverter control enabled, writable settings subscribed");
    }

    this.pollScheduler.start();
  }

  /**
   * Is called when adapter shuts down - callback has to be called under any circumstances!
   *
   * @param callback
   */
  onUnload(callback: () => void): void {
    try {
      this.pollScheduler.stop();
      // Block writes first: a poll may still be in flight and destructor()
      // rejects it, which would otherwise write states after shutdown.
      this.states.Stop();
      this.inverter.destructor();

      callback();
    } catch (e) {
      this.log.error(`error: ${errorMessage(e)}`);
      callback();
    }
  }

  async onMessage(obj: AdapterMessage): Promise<void> {
    // Page "Health" of admin 8.4.0 and later; answered from the last poll.
    if (obj?.command === "getHealth") {
      if (obj.callback) {
        const findings = healthFindings({
          ipAddr: this.config.ipAddr,
          online: this.inverter.Status,
          workMode: this.inverter.RunningData.WorkMode,
          errorMessage: this.inverter.RunningData.ErrorMessage,
          bmsErrorCode: this.inverter.BmsInfo.ErrorCode,
        });

        this.sendTo(obj.from, obj.command, { findings }, obj.callback);
      }

      return;
    }

    await handleAdapterMessage(this, obj);
  }

  /**
   * Forwards a written control state to the inverter.
   *
   * @param id changed state id
   * @param state changed state
   */
  async onStateChange(
    id: string,
    state: ioBroker.State | null | undefined,
  ): Promise<void> {
    try {
      await applyControlWrite(
        { adapter: this, inverter: this.inverter, states: this.states },
        id,
        state,
      );
    } catch (e) {
      this.log.warn(`control write failed: ${errorMessage(e)}`);
    }
  }
}

if (require.main !== module) {
  /**
   * @param [options]
   */
  module.exports = (options: Partial<utils.AdapterOptions> = {}) =>
    new Goodwe(options);
} else {
  new Goodwe({});
}
