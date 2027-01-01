"use strict";

import assert from "node:assert/strict";
import EventEmitter from "node:events";
import net from "node:net";
import proxyquire from "proxyquire";
import {
  clampPollCycle,
  GoodWePollScheduler,
  PollScheduler,
} from "../src/scheduler";
import GoodWeStateManager from "../src/states";
import {
  optionalGroupConfigs,
  type RegisterEntry,
  type RegisterGroup,
  registerGroupOfState,
  registerGroups,
  TYPE,
  writableEntries,
  writableGroups,
} from "../src/lib/register-map";
import {
  applyControlWrite,
  clampWriteValue,
  stripNamespace,
  writableStateIds,
} from "../src/lib/control";
import { bitfields, decodeBitfield } from "../src/lib/status-definitions";
import {
  checkEcoSlot,
  decodeEcoSlot,
  decodeEcoSlotV2,
  decodeSlotType,
  type EcoSlot,
  ecoSlotFromJson,
  encodeEcoSlot,
  encodeEcoSlotV2,
  mergeEcoSlot,
  parseEcoSlotChanges,
  type ProbeResult,
} from "../src/lib/eco-mode";
import {
  booleanDefaults,
  normalizeBoolean,
  normalizeBooleanConfig,
  normalizeTransport,
} from "../src/lib/config";
import {
  buildIdInfoRequest,
  clampDiscoveryConcurrency,
  clampProbeTimeout,
  extractIpv4Address,
  getIpv4CandidatesFromSubnet,
  isGoodWeIdInfoResponse,
  parseIdInfoResponse,
  readConfiguredIp,
  validateIpv4Address,
} from "../src/lib/goodwe-discovery";
import {
  getDecodedBmsStatuses,
  getDecodedRunningStatuses,
} from "../src/mappers/status-mapper";
import { healthFindings } from "../src/lib/health";
import { probeModbusTcp } from "../src/api/admin-messages";
import type * as AdminMessages from "../src/api/admin-messages";
import type { GoodWeUdp } from "../src/GoodWe/GoodWe";
import type * as DiscoveryTypes from "../src/lib/goodwe-discovery";

type StateAdapterLike = ConstructorParameters<typeof GoodWeStateManager>[0];
type SchedulerAdapterLike = ConstructorParameters<typeof PollScheduler>[0];

interface StateWrite {
  id: string;
  value: ioBroker.StateValue;
  ack: boolean;
}

interface ObjectWrite {
  id: string;
  object: ioBroker.SettableObject;
}

function noop(): void {}

const testLogger = {
  level: "debug",
  silly: noop,
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
} as unknown as ioBroker.Logger;

const testConfig: ioBroker.AdapterConfig = {
  ipAddr: "192.168.178.42",
  transport: "udp",
  discoverySubnet: "192.168.178.0/24",
  pollCycle: 10,
  timeoutMs: 5000,
  retries: 3,
  pollExtended: true,
  pollSimccid: false,
  pollExtendedMeter: false,
  pollFlashInfo: false,
  pollBmsExtended: false,
  pollBmsDetail: false,
  pollCeiAutoTest: false,
  pollPowerLimit: false,
  pollSettings: true,
  enableControl: false,
};

describe("register map", () => {
  it("keeps all entries inside their request block", () => {
    for (const group of Object.values(registerGroups)) {
      for (const item of group.entries) {
        assert.ok(
          item.address >= group.start,
          `${item.state} is before ${group.name} start`,
        );
        assert.ok(
          item.address + item.registers <= group.start + group.count,
          `${item.state} exceeds ${group.name} block`,
        );
      }
    }
  });

  it("defines state and model paths for every register", () => {
    for (const group of Object.values(registerGroups)) {
      for (const item of group.entries) {
        assert.equal(typeof item.state, "string");
        assert.equal(typeof item.model, "string");
        assert.equal(typeof item.type, "string");
        assert.ok(item.state.includes("."));
      }
    }
  });

  it("contains the extended specification groups", () => {
    for (const groupName of [
      "deviceSimccid",
      "extComDataExtended",
      "flashInfo",
      "bmsInfoExtended",
      "bmsDetail",
      "ceiAutoTest",
      "powerLimit",
      "settingsBattery",
      "settingsEms",
    ]) {
      assert.ok(registerGroups[groupName], `${groupName} is missing`);
      assert.ok(registerGroups[groupName].entries.length > 0);
    }
  });

  it("marks only the documented control registers as writable", () => {
    assert.deepEqual(Array.from(writableEntries.keys()).sort(), [
      "Settings.Battery.ChargeCurrent",
      "Settings.Battery.DischargeCurrent",
      "Settings.Battery.DischargeDepth",
      "Settings.Battery.DischargeDepthOffline",
      "Settings.EcoMode.Slot1.Enabled",
      "Settings.EcoMode.Slot1.Json",
      "Settings.EcoMode.Slot1.Power",
      "Settings.EcoMode.Slot2.Enabled",
      "Settings.EcoMode.Slot2.Json",
      "Settings.EcoMode.Slot2.Power",
      "Settings.EcoMode.Slot3.Enabled",
      "Settings.EcoMode.Slot3.Json",
      "Settings.EcoMode.Slot3.Power",
      "Settings.EcoMode.Slot4.Enabled",
      "Settings.EcoMode.Slot4.Json",
      "Settings.EcoMode.Slot4.Power",
      "Settings.EmsMode",
      "Settings.EmsPowerLimit",
      "Settings.GridExportEnabled",
      "Settings.GridExportLimit",
      "Settings.WorkMode",
    ]);

    for (const entry of writableEntries.values()) {
      // Only an eco slot has an encoder for more than one register; every
      // other writable value has to fit into a single register.
      const registers: Record<string, number> = {
        [TYPE.ECO_SLOT]: 4,
        [TYPE.ECO_SLOT_V2]: 6,
      };

      assert.equal(
        entry.registers,
        registers[entry.type] ?? 1,
        `${entry.state} spans registers`,
      );
      assert.ok(entry.writable && entry.writable.min < entry.writable.max);
    }
  });

  it("finds the register group of a state", () => {
    assert.equal(registerGroupOfState("Settings.EmsMode"), "settingsEms");
    assert.equal(registerGroupOfState("RunningData.GridMode"), "runningData");
    assert.equal(registerGroupOfState("Settings.Unknown"), "");
  });

  it("defines config switches for every optional group", () => {
    for (const groupName of Object.keys(optionalGroupConfigs)) {
      assert.ok(
        registerGroups[groupName],
        `${groupName} has no register group`,
      );
      assert.match(optionalGroupConfigs[groupName], /^poll/);
    }
  });

  it("uses clean state names without legacy typos", () => {
    const runningStates = registerGroups.runningData.entries.map(
      (item) => item.state,
    );

    assert.equal(runningStates.includes("RunningData.ModulTemperature"), false);
    assert.ok(runningStates.includes("RunningData.ModuleTemperature"));
    assert.equal(runningStates.includes("RunningData.SaftyCountry"), false);
    assert.ok(runningStates.includes("RunningData.SafetyCountry"));
  });

  it("defines enum labels directly on numeric mode states", () => {
    const runningEntries = new Map(
      registerGroups.runningData.entries.map((item) => [item.state, item]),
    );

    assert.equal(runningEntries.get("RunningData.GridMode")?.states?.[1], "OK");
    assert.equal(
      runningEntries.get("RunningData.OperationMode")?.states?.[4],
      "Battery",
    );
    assert.equal(
      runningEntries.get("RunningData.PV1.Mode")?.states?.[2],
      "Work",
    );
    assert.equal(
      runningEntries.get("RunningData.Battery1.Mode")?.states?.[3],
      "Charging",
    );
    assert.equal(
      runningEntries.get("RunningData.BackUpL1.Mode")?.states?.[0],
      "ON",
    );
  });

  it("uses explicit units and sane roles", () => {
    const allowedRoles = new Set([
      "json",
      "text",
      "value",
      "value.battery",
      "value.current",
      "value.energy",
      "value.frequency",
      "value.interval",
      "value.power",
      "value.temperature",
      "value.voltage",
    ]);
    const allowedUnits = new Set([
      undefined,
      "%",
      "A",
      "Ah",
      "°C",
      "Hz",
      "VA",
      "V",
      "W",
      "h",
      "kWh",
      "mV",
      "ms",
      "s",
      "var",
    ]);

    for (const group of Object.values(registerGroups)) {
      for (const item of group.entries) {
        assert.ok(
          allowedRoles.has(item.role),
          `${item.state} role ${item.role}`,
        );
        assert.ok(
          allowedUnits.has(item.unit),
          `${item.state} unit ${item.unit}`,
        );
      }
    }
  });
});

describe("status decoding", () => {
  it("decodes active bit names", () => {
    assert.deepEqual(decodeBitfield(0b101, bitfields.drmStatus), [
      "DRM0",
      "DRM2",
    ]);
  });

  it("decodes the diagnostic status bits up to bit 30", () => {
    assert.deepEqual(
      decodeBitfield(2 ** 29 + 2 ** 30, bitfields.diagnosticStatus),
      ["Discharge mode for BP", "BMSEmergencyCharging"],
    );
    assert.deepEqual(decodeBitfield(2 ** 31, bitfields.diagnosticStatus), []);
    assert.deepEqual(decodeBitfield(0, bitfields.diagnosticStatus), []);
  });
});

describe("GoodWe discovery helpers", () => {
  it("validates usable inverter IPv4 addresses", () => {
    assert.equal(validateIpv4Address("192.168.1.42").valid, true);
    assert.equal(validateIpv4Address("127.0.0.1").valid, false);
    assert.equal(validateIpv4Address("192.168.001.42").valid, false);
    assert.equal(validateIpv4Address("224.0.0.1").valid, false);
  });

  it("extracts an IPv4 address from display labels", () => {
    assert.equal(
      extractIpv4Address("192.168.178.29 | GW10KN-ET | SN 9010KETU231W1723"),
      "192.168.178.29",
    );
    assert.equal(extractIpv4Address("no inverter"), "");
  });

  it("creates /24 discovery candidates", () => {
    const candidates = getIpv4CandidatesFromSubnet("192.168.178.0/24");

    assert.equal(candidates.length, 254);
    assert.equal(candidates[0], "192.168.178.1");
    assert.equal(candidates[253], "192.168.178.254");
    assert.deepEqual(getIpv4CandidatesFromSubnet("192.168.178.0/16"), []);
  });

  it("scans the configured network first and at most four networks", () => {
    const debug: string[] = [];
    const nic = (address: string, internal = false): object => ({
      address,
      family: "IPv4",
      internal,
    });
    const { getDiscoveryCandidates } = proxyquire(
      "../src/lib/goodwe-discovery",
      {
        "node:os": {
          networkInterfaces: () => ({
            // Windows lists Hyper-V and WSL adapters before the LAN.
            hyperv: [nic("172.20.1.1"), nic("172.21.1.1")],
            wsl: [nic("172.22.1.1"), nic("172.23.1.1")],
            lan: [nic("192.168.1.10"), { address: "fe80::1", family: "IPv6" }],
            loopback: [nic("127.0.0.1", true)],
          }),
        },
      },
    ) as typeof DiscoveryTypes;

    const candidates = getDiscoveryCandidates({
      ip: "192.168.178.42",
      log: { debug: (message: string) => debug.push(message) },
    });
    const networks = [
      ...new Set(candidates.map((ip) => ip.replace(/\.\d+$/, ""))),
    ];

    assert.deepEqual(networks, [
      "192.168.178",
      "172.20.1",
      "172.21.1",
      "172.22.1",
    ]);
    assert.equal(candidates.length, 4 * 254);
    assert.deepEqual(debug, [
      "Discovery scans 192.168.178.0/24, 172.20.1.0/24, 172.21.1.0/24, 172.22.1.0/24 and skips 172.23.1.0/24, 192.168.1.0/24",
    ]);
  });

  it("clamps discovery concurrency values", () => {
    assert.equal(clampDiscoveryConcurrency(0), 32);
    assert.equal(clampDiscoveryConcurrency(-1), 1);
    assert.equal(clampDiscoveryConcurrency(999), 254);
    assert.equal(clampDiscoveryConcurrency(7.9), 7);
  });

  it("builds the GoodWe ID info request", () => {
    assert.deepEqual(
      [...buildIdInfoRequest()],
      [0xaa, 0x55, 0xc0, 0x7f, 0x01, 0x02, 0x00, 0x02, 0x41],
    );
  });

  it("parses GoodWe ID info responses", () => {
    const response = buildIdInfoResponse();

    assert.equal(isGoodWeIdInfoResponse(response), true);
    assert.deepEqual(parseIdInfoResponse(response), {
      firmwareVersion: "01023",
      modelName: "GW10K-ET",
      serialNumber: "1234567890ABCDEF",
      nominalPvVoltage: 620,
      internalVersion: "ARM205-V1.7",
      safetyCountryCode: 3,
    });

    response[5] = 0x81;
    assert.equal(isGoodWeIdInfoResponse(response), false);
  });

  it("logs socket close errors instead of swallowing them", async () => {
    const messages: string[] = [];
    const { probeGoodWeInverter } = proxyquire("../src/lib/goodwe-discovery", {
      "node:dgram": {
        createSocket: () => new ClosingErrorSocket(),
      },
    }) as typeof DiscoveryTypes;

    const result = await probeGoodWeInverter("192.168.178.42", {
      log: { debug: (message: string) => messages.push(message) },
      timeoutMs: 1,
    });

    assert.equal(result.reachable, false);
    assert.match(messages[0], /UDP discovery socket close failed/);
  });
});

describe("GoodWe UDP parser", () => {
  it("decodes register strings as ASCII text", async () => {
    const socket = new FakeSocket(() => {
      return buildRegisterResponse(registerGroups.deviceInfo, (response) => {
        response.write("GW1234567890ABCD", 11, 16, "ascii");
      });
    });
    const inverter = createInverter(socket);

    assert.equal(await inverter.ReadGroup("deviceInfo"), true);
    assert.equal(inverter.DeviceInfo.SerialNumber, "GW1234567890ABCD");
  });

  it("decodes signed 32 bit register values", async () => {
    const socket = new FakeSocket(() => {
      return buildRegisterResponse(registerGroups.runningData, (response) => {
        response.writeInt32BE(-12345, 5 + (35216 - 35100) * 2);
      });
    });
    const inverter = createInverter(socket);

    assert.equal(await inverter.ReadGroup("runningData"), true);
    assert.equal(inverter.RunningData.DerateFrozenPower, -12345);
  });

  it("reads the back-up load as whole percent", async () => {
    // The specification lists a scale of 100, but recorded answers of real
    // inverters hold whole percent: a GW10K-ET with 312 W on the back-up
    // output answers 4. The last value is no valid load and stays visible.
    for (const raw of [4, 0, 1, 100, 0xffff]) {
      const socket = new FakeSocket(() => {
        return buildRegisterResponse(registerGroups.runningData, (response) => {
          response.writeUInt16BE(raw, 5 + (35173 - 35100) * 2);
        });
      });
      const inverter = createInverter(socket);

      assert.equal(await inverter.ReadGroup("runningData"), true);
      assert.equal(inverter.RunningData.UpsLoadPercent, raw);
    }
  });

  it("decodes battery temperatures below zero", async () => {
    // The specification lists these registers as U16, which turned -0.1 °C
    // into 6553.5 °C. The extremes guard the sign bit on both sides.
    for (const [raw, expected] of [
      [-1, -0.1],
      [0, 0],
      [0x7fff, 3276.7],
      [-0x8000, -3276.8],
    ]) {
      const socket = new FakeSocket(() => {
        return buildRegisterResponse(registerGroups.bmsInfo, (response) => {
          response.writeInt16BE(raw, 5 + (37003 - 37002) * 2);
        });
      });
      const inverter = createInverter(socket);

      assert.equal(await inverter.ReadGroup("bmsInfo"), true);
      assert.equal(inverter.BmsInfo.PackTemperature, expected);
    }

    const socket = new FakeSocket(() => {
      return buildRegisterResponse(
        registerGroups.bmsInfoExtended,
        (response) => {
          response.writeInt16BE(-25, 5 + (37020 - 37000) * 2);
          response.writeInt16BE(-0x8000, 5 + (37021 - 37000) * 2);
        },
      );
    });
    const inverter = createInverter(socket);

    assert.equal(await inverter.ReadGroup("bmsInfoExtended"), true);
    assert.equal(inverter.BmsInfo.MaximumCellTemperature, -2.5);
    assert.equal(inverter.BmsInfo.MinimumCellTemperature, -3276.8);
  });

  it("reports the battery discharge depth the way the SolarGo app shows it", async () => {
    // The register holds the reserve, 100 minus the depth: a live inverter set
    // to 95 % in the app answers 5. A value above 100 is not clamped, so a
    // broken register stays visible.
    for (const [raw, expected] of [
      [5, 95],
      [0, 100],
      [100, 0],
      [101, -1],
    ]) {
      const socket = new FakeSocket(() => {
        return buildRegisterResponse(
          registerGroups.settingsBattery,
          (response) => {
            response.writeUInt16BE(raw, 5 + (45356 - 45350) * 2);
            response.writeUInt16BE(raw, 5 + (45358 - 45350) * 2);
          },
        );
      });
      const inverter = createInverter(socket);

      assert.equal(await inverter.ReadGroup("settingsBattery"), true);
      const battery = inverter.Settings.Battery as Record<string, number>;
      assert.equal(battery.DischargeDepth, expected);
      assert.equal(battery.DischargeDepthOffline, expected);
    }
  });

  it("reads the work mode and the load control settings", async () => {
    const socket = new FakeSocket(() => {
      return buildRegisterResponse(
        registerGroups.settingsWorkMode,
        (response) => {
          response.writeUInt16BE(3, 5);
        },
      );
    });
    const inverter = createInverter(socket);

    assert.equal(await inverter.ReadGroup("settingsWorkMode"), true);
    assert.equal(inverter.Settings.WorkMode, 3);
    assert.equal(registerGroups.settingsWorkMode.entries[0].states?.[3], "Eco");

    const loadSocket = new FakeSocket(() => {
      return buildRegisterResponse(
        registerGroups.settingsLoadControl,
        (response) => {
          response.writeUInt16BE(1, 5);
          response.writeUInt16BE(0, 7);
          response.writeUInt16BE(0xffff, 9);
        },
      );
    });
    const loadInverter = createInverter(loadSocket);

    assert.equal(await loadInverter.ReadGroup("settingsLoadControl"), true);
    assert.deepEqual(loadInverter.Settings.LoadControl, {
      Mode: 1,
      Switch: 0,
      Soc: 65535,
    });

    assert.equal(optionalGroupConfigs.settingsWorkMode, "pollSettings");
    assert.equal(optionalGroupConfigs.settingsLoadControl, "pollSettings");
    // The work mode takes general and eco. Read only: nothing documents what
    // the load control registers accept.
    assert.equal(writableGroups.has("settingsWorkMode"), true);
    assert.equal(writableGroups.has("settingsLoadControl"), false);
  });

  it("decodes meter power factors, reactive power and energy totals", async () => {
    // Raw values read from a GM3000 meter on a live GW10K-ET. Decoded the way
    // the specification says, the power factor read 3.33 and 648.18 and the
    // export total 1.68 million kWh.
    const socket = new FakeSocket(() => {
      return buildRegisterResponse(registerGroups.extComData, (response) => {
        response.writeInt16BE(-249, 5 + (36009 - 36000) * 2);
        response.writeUInt16BE(333, 5 + (36010 - 36000) * 2);
        response.writeInt16BE(-1000, 5 + (36011 - 36000) * 2);
        response.writeUInt16BE(64818, 5 + (36012 - 36000) * 2);
        response.writeInt16BE(1000, 5 + (36013 - 36000) * 2);
        response.writeFloatBE(16790020, 5 + (36015 - 36000) * 2);
        response.writeFloatBE(1426240, 5 + (36017 - 36000) * 2);
      });
    });
    const inverter = createInverter(socket);

    assert.equal(await inverter.ReadGroup("extComData"), true);
    assert.equal(inverter.ExtComData.TotalReactivePower, -249);
    assert.equal(inverter.ExtComData.L1.PowerFactor, 0.333);
    assert.equal(inverter.ExtComData.L2.PowerFactor, -1);
    assert.equal(inverter.ExtComData.L3.PowerFactor, -0.718);
    assert.equal(inverter.ExtComData.PowerFactor, 1);
    assert.equal(inverter.ExtComData.EnergyTotalSell, 16790.02);
    assert.equal(inverter.ExtComData.EnergyTotalBuy, 1426.24);
  });

  it("accepts a padded datagram carrying the answer", async () => {
    // The dongle pads the 257 byte running data answer to 1024 bytes. Reading
    // the CRC from the end of the datagram rejected it and cost a retry. The
    // padding must not be zeros here: a Modbus CRC register that is 0 after a
    // valid frame stays 0 over zero bytes, so zero padding passes even the
    // broken check and would make this test prove nothing.
    const socket = new FakeSocket(() => {
      const frame = buildRegisterResponse(
        registerGroups.runningData,
        (response) => {
          response.writeInt16BE(-230, 5 + (35140 - 35100) * 2);
        },
      );

      return Buffer.concat([frame, Buffer.alloc(1024 - frame.length, 0xff)]);
    });
    const inverter = createInverter(socket);

    assert.equal(await inverter.ReadGroup("runningData"), true);
    assert.equal(inverter.RunningData.AcActivePower, -230);
  });

  it("decodes byte offsets, signed values, and scaled values", async () => {
    const socket = new FakeSocket(() => {
      return buildRegisterResponse(registerGroups.runningData, (response) => {
        response[5 + (35119 - 35100) * 2] = 4;
        response[5 + (35119 - 35100) * 2 + 3] = 1;
        response.writeInt16BE(-230, 5 + (35140 - 35100) * 2);
        response.writeUInt16BE(2315, 5 + (35121 - 35100) * 2);
      });
    });
    const inverter = createInverter(socket);

    assert.equal(await inverter.ReadGroup("runningData"), true);
    assert.equal(inverter.RunningData.Pv4.Mode, 4);
    assert.equal(inverter.RunningData.Pv1.Mode, 1);
    assert.equal(inverter.RunningData.AcActivePower, -230);
    assert.equal(inverter.RunningData.GridL1.Voltage, 231.5);
  });

  it("clamps invalid UDP retry configuration", async () => {
    const socket = new FakeSocket(() => buildIdInfoResponse());
    const inverter = createInverter(socket);

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, { retries: -1 }),
      true,
    );
  });
});

describe("state mapping", () => {
  async function deletedOnStart(
    config: Partial<ioBroker.AdapterConfig>,
  ): Promise<string[]> {
    const deleted: string[] = [];
    const adapter: StateAdapterLike = {
      config: { ...testConfig, ...config },
      log: testLogger,
      setObjectNotExistsAsync: () => Promise.resolve(undefined),
      extendObjectAsync: () => Promise.resolve(undefined),
      // Every object of an older start still exists.
      getObjectAsync: (id: string) =>
        Promise.resolve({ _id: id, type: "state" } as ioBroker.Object),
      delObjectAsync: (id: string) => {
        deleted.push(id);
        return Promise.resolve(undefined);
      },
      setStateChangedAsync: () => Promise.resolve(undefined),
    };

    await new GoodWeStateManager(
      adapter,
      {} as unknown as GoodWeUdp,
    ).CleanupDisabledOptionalStates();

    return deleted;
  }

  it("removes the load control states with pollSettings off", async () => {
    const deleted = await deletedOnStart({
      pollSettings: false,
      enableControl: true,
    });

    for (const id of [
      "Settings.LoadControl.Mode",
      "Settings.LoadControl.Switch",
      "Settings.LoadControl.Soc",
      "Settings.LoadControl",
    ]) {
      assert.ok(deleted.includes(id), `${id} not deleted`);
    }

    // Inverter control still reads and writes the battery, EMS and work mode
    // settings.
    // settingsEcoModeV2 shares the slot states of the writable V1 group, so
    // it must not delete them either.
    for (const id of [
      "Settings",
      "Settings.Battery",
      "Settings.Battery.DischargeDepth",
      "Settings.EmsMode",
      "Settings.WorkMode",
      "Settings.EcoMode.Slot1.Json",
      "Settings.EcoMode.Slot1.Enabled",
      "Settings.EcoMode.Slot4.Type",
      "Settings.EcoMode",
    ]) {
      assert.equal(deleted.includes(id), false, `${id} deleted`);
    }

    // Deepest first: a channel goes only after the channels below it.
    assert.ok(
      deleted.indexOf("Settings.LoadControl") >
        deleted.indexOf("Settings.LoadControl.Soc"),
    );
  });

  it("removes the whole settings channel with pollSettings and control off", async () => {
    const deleted = await deletedOnStart({
      pollSettings: false,
      enableControl: false,
    });

    for (const id of [
      "Settings.Battery.DischargeDepth",
      "Settings.EmsMode",
      "Settings.WorkMode",
      "Settings.Battery",
      "Settings",
    ]) {
      assert.ok(deleted.includes(id), `${id} not deleted`);
    }
    assert.ok(
      deleted.indexOf("Settings") > deleted.indexOf("Settings.Battery"),
    );
  });

  it("keeps every settings state with pollSettings on", async () => {
    const deleted = await deletedOnStart({ pollSettings: true });

    assert.deepEqual(
      deleted.filter((id) => id.startsWith("Settings")),
      [],
    );
  });

  it("creates numeric mode states with enum labels", async () => {
    const objects: ObjectWrite[] = [];
    const adapter: StateAdapterLike = {
      config: testConfig,
      log: testLogger,
      setObjectNotExistsAsync: (
        id: string,
        object: ioBroker.SettableObject,
      ) => {
        objects.push({ id, object });
        return Promise.resolve(undefined);
      },
      extendObjectAsync: () => Promise.resolve(undefined),
      getObjectAsync: () => Promise.resolve(undefined),
      delObjectAsync: () => Promise.resolve(undefined),
      setStateChangedAsync: () => Promise.resolve(undefined),
    };
    const manager = new GoodWeStateManager(adapter, {} as unknown as GoodWeUdp);

    await manager.CreateObjectsFromRegisterMap();

    const gridMode = objects.find(
      (entry) => entry.id === "RunningData.GridMode",
    )?.object;

    assert.equal(gridMode?.type, "state");
    assert.deepEqual(gridMode?.common.states, {
      0: "Loss",
      1: "OK",
      2: "Fault",
    });
  });

  it("updates enum labels on existing numeric mode states", async () => {
    let enumUpdate: ioBroker.PartialObject | undefined;
    const adapter: StateAdapterLike = {
      config: testConfig,
      log: testLogger,
      setObjectNotExistsAsync: () => Promise.resolve(undefined),
      extendObjectAsync: (_id: string, object: ioBroker.PartialObject) => {
        enumUpdate = object;
        return Promise.resolve(undefined);
      },
      getObjectAsync: (id: string) =>
        Promise.resolve(
          id === "RunningData.GridMode"
            ? {
                _id: id,
                type: "state",
                common: {
                  name: "GridMode",
                  type: "number",
                  role: "value",
                  read: true,
                  write: false,
                },
                native: {},
              }
            : undefined,
        ),
      delObjectAsync: () => Promise.resolve(undefined),
      setStateChangedAsync: () => Promise.resolve(undefined),
    };
    const manager = new GoodWeStateManager(adapter, {} as unknown as GoodWeUdp);

    await manager.UpdateExistingStateEnums("RunningData.GridMode", {
      0: "Loss",
      1: "OK",
      2: "Fault",
    });

    assert.deepEqual(enumUpdate, {
      type: "state",
      common: {
        states: {
          0: "Loss",
          1: "OK",
          2: "Fault",
        },
      },
    });
  });

  function legacyAdapter(
    existing: Record<string, Partial<ioBroker.StateCommon> | "channel">,
    updates: { id: string; object: ioBroker.PartialObject }[],
    objects: ObjectWrite[] = [],
  ): StateAdapterLike {
    return {
      config: testConfig,
      log: testLogger,
      setObjectNotExistsAsync: (
        id: string,
        object: ioBroker.SettableObject,
      ) => {
        objects.push({ id, object });
        return Promise.resolve(undefined);
      },
      extendObjectAsync: (id: string, object: ioBroker.PartialObject) => {
        updates.push({ id, object });
        return Promise.resolve(undefined);
      },
      getObjectAsync: (id: string) => {
        const common = existing[id];
        if (common === undefined) {
          return Promise.resolve(undefined);
        }
        return Promise.resolve(
          common === "channel"
            ? { _id: id, type: "channel", common: { name: id }, native: {} }
            : {
                _id: id,
                type: "state",
                common: {
                  name: id,
                  type: "number",
                  read: true,
                  write: false,
                  role: "value",
                  ...common,
                },
                native: {},
              },
        );
      },
      delObjectAsync: () => Promise.resolve(undefined),
      setStateChangedAsync: () => Promise.resolve(undefined),
    };
  }

  it("brings states of older versions up to the register map and keeps hand-set metadata", async () => {
    const updates: { id: string; object: ioBroker.PartialObject }[] = [];
    const manager = new GoodWeStateManager(
      legacyAdapter(
        {
          oldC: { role: "value.temperature", unit: "C" },
          handK: { role: "value.temperature", unit: "K" },
          current: { role: "value.temperature", unit: "°C" },
          bare: {},
          emptyUnit: { unit: "" },
          handRole: { role: "value.power.produced" },
          handUnit: { unit: "kW" },
          genericOnly: { role: "value" },
          channel: "channel",
        },
        updates,
      ),
      {} as unknown as GoodWeUdp,
    );

    await manager.UpdateLegacyMetadata("oldC", "value.temperature", "°C");
    await manager.UpdateLegacyMetadata("handK", "value.temperature", "°C");
    await manager.UpdateLegacyMetadata("current", "value.temperature", "°C");
    await manager.UpdateLegacyMetadata("bare", "value.voltage", "V");
    await manager.UpdateLegacyMetadata("emptyUnit", "value.current", "A");
    await manager.UpdateLegacyMetadata("handRole", "value.power", "W");
    await manager.UpdateLegacyMetadata("handUnit", "value.power", "W");
    await manager.UpdateLegacyMetadata("genericOnly", "value", undefined);
    await manager.UpdateLegacyMetadata("channel", "value.power", "W");
    await manager.UpdateLegacyMetadata("missing", "value.power", "W");

    assert.deepEqual(updates, [
      { id: "oldC", object: { type: "state", common: { unit: "°C" } } },
      {
        id: "bare",
        object: { type: "state", common: { unit: "V", role: "value.voltage" } },
      },
      {
        id: "emptyUnit",
        object: { type: "state", common: { unit: "A", role: "value.current" } },
      },
      { id: "handRole", object: { type: "state", common: { unit: "W" } } },
      {
        id: "handUnit",
        object: { type: "state", common: { role: "value.power" } },
      },
    ]);
  });

  it("creates temperature states with unit °C and migrates read-only states only", async () => {
    const objects: ObjectWrite[] = [];
    const updates: { id: string; object: ioBroker.PartialObject }[] = [];
    const manager = new GoodWeStateManager(
      legacyAdapter(
        {
          "RunningData.AirTemperature": {
            role: "value.temperature",
            unit: "C",
          },
          "RunningData.PV1.Voltage": {},
          "Settings.GridExportLimit": {},
        },
        updates,
        objects,
      ),
      {} as unknown as GoodWeUdp,
    );

    await manager.CreateObjectsFromRegisterMap();

    const temperatures = objects.filter(
      (entry) =>
        entry.object.type === "state" &&
        entry.object.common.role === "value.temperature",
    );

    assert.ok(temperatures.length > 0);
    for (const entry of temperatures) {
      assert.equal(
        (entry.object.common as ioBroker.StateCommon).unit,
        "°C",
        entry.id,
      );
    }
    const legacy = updates.filter(
      (entry) => "unit" in (entry.object.common ?? {}),
    );
    assert.deepEqual(
      legacy.map((entry) => entry.id),
      ["RunningData.PV1.Voltage", "RunningData.AirTemperature"],
    );
    assert.ok(
      !updates.some(
        (entry) =>
          entry.id === "Settings.GridExportLimit" &&
          "unit" in (entry.object.common ?? {}),
      ),
    );
  });

  it("writes mapped register values through setStateChangedAsync", async () => {
    const writes: StateWrite[] = [];
    const adapter: StateAdapterLike = {
      config: testConfig,
      log: testLogger,
      setObjectNotExistsAsync: () => Promise.resolve(undefined),
      extendObjectAsync: () => Promise.resolve(undefined),
      getObjectAsync: () => Promise.resolve(undefined),
      delObjectAsync: () => Promise.resolve(undefined),
      setStateChangedAsync: (
        id: string,
        value: ioBroker.StateValue,
        ack: boolean,
      ) => {
        writes.push({ id, value, ack });
        return Promise.resolve(undefined);
      },
    };
    const inverter = {
      RunningData: {
        Pv1: { Voltage: 231.5 },
      },
    };
    const manager = new GoodWeStateManager(
      adapter,
      inverter as unknown as GoodWeUdp,
    );

    await manager.UpdateStatesFromRegisterMap({
      name: "RunningData",
      start: 0,
      count: 1,
      channel: "RunningData",
      target: "RunningData",
      entries: [
        {
          address: 0,
          state: "RunningData.PV1.Voltage",
          model: "Pv1.Voltage",
          type: TYPE.U16,
          registers: 1,
          scale: 1,
          role: "value",
          byteOffset: 0,
        },
      ],
    });

    assert.deepEqual(writes, [
      { id: "RunningData.PV1.Voltage", value: 231.5, ack: true },
    ]);
  });

  it("treats charging or discharging battery mode with zero current as standby", async () => {
    const writes: StateWrite[] = [];
    const adapter: StateAdapterLike = {
      config: testConfig,
      log: testLogger,
      setObjectNotExistsAsync: () => Promise.resolve(undefined),
      extendObjectAsync: () => Promise.resolve(undefined),
      getObjectAsync: () => Promise.resolve(undefined),
      delObjectAsync: () => Promise.resolve(undefined),
      setStateChangedAsync: (
        id: string,
        value: ioBroker.StateValue,
        ack: boolean,
      ) => {
        writes.push({ id, value, ack });
        return Promise.resolve(undefined);
      },
    };
    const inverter = {
      RunningData: {
        Battery1: { Mode: 2, Current: 0, Power: 3 },
      },
    };
    const manager = new GoodWeStateManager(
      adapter,
      inverter as unknown as GoodWeUdp,
    );

    await manager.UpdateStatesFromRegisterMap({
      name: "RunningData",
      start: 0,
      count: 1,
      channel: "RunningData",
      target: "RunningData",
      entries: [
        {
          address: 0,
          state: "RunningData.Battery1.Mode",
          model: "Battery1.Mode",
          type: TYPE.U16,
          registers: 1,
          scale: 1,
          role: "value",
          byteOffset: 0,
        },
      ],
    });

    assert.deepEqual(writes, [
      { id: "RunningData.Battery1.Mode", value: 1, ack: true },
    ]);
  });
});

describe("status mapping", () => {
  it("maps decoded running and BMS states", () => {
    const runningStates = getDecodedRunningStatuses({
      GridMode: 1,
      WorkMode: 2,
      OperationMode: 16,
      Battery1: { Mode: 3 },
      Pv1: { Mode: 1 },
      Pv2: { Mode: 2 },
      Pv3: { Mode: 0 },
      Pv4: { Mode: 99 },
      BackUpL1: { Mode: 0 },
      BackUpL2: { Mode: 1 },
      BackUpL3: { Mode: 0 },
      ErrorMessage: 0b11,
      DiagStatusL: 0b101,
    });
    const bmsStates = getDecodedBmsStatuses(
      {
        ErrorCode: 0b11,
        ErrorCodeH: 0,
        WarningCodeL: 0b11,
        WarningCodeH: 0,
        DRMStatus: 0b1000000000000001,
      },
      true,
    );

    assert.equal(
      runningStates.some((state) => state.id.endsWith("ModeText")),
      false,
    );
    assert.deepEqual(
      runningStates.find(
        (state) => state.id === "RunningData.ErrorMessageActive",
      ),
      {
        id: "RunningData.ErrorMessageActive",
        value: "GFCI Device Check Failure, AC HCT Check Failure",
      },
    );
    assert.deepEqual(
      bmsStates.find((state) => state.id === "BMSInfo.WarningCodeActive"),
      {
        id: "BMSInfo.WarningCodeActive",
        value: "Charging over-voltage1, Discharge under-voltage1",
      },
    );
    assert.deepEqual(
      bmsStates.find((state) => state.id === "BMSInfo.DRMStatusActive"),
      {
        id: "BMSInfo.DRMStatusActive",
        value: "DRM0, DRED Connected",
      },
    );
  });

  it("decodes only the BMS alarms without the extended BMS data", () => {
    // Before the first BMS read the codes are not there yet.
    assert.deepEqual(getDecodedBmsStatuses({}, false), [
      { id: "BMSInfo.ErrorCodeActive", value: "" },
    ]);
    assert.deepEqual(
      getDecodedBmsStatuses({ ErrorCodeH: 1 }, true).map((state) => state.id),
      [
        "BMSInfo.ErrorCodeActive",
        "BMSInfo.WarningCodeActive",
        "BMSInfo.DRMStatusActive",
      ],
    );
  });
});

describe("poll scheduler", () => {
  it("clamps invalid poll cycle configuration", () => {
    assert.equal(clampPollCycle(undefined), 10);
    assert.equal(clampPollCycle(Number.NaN), 10);
    assert.equal(clampPollCycle(0), 2);
    assert.equal(clampPollCycle(99.9), 99);
    assert.equal(clampPollCycle(9999), 3600);
  });

  it("owns poll timeout lifecycle", async () => {
    let timeoutCallback: () => void = noop;
    let clearedTimer: ioBroker.Timeout | undefined;
    let pollCount = 0;
    const timer = 1 as ioBroker.Timeout;
    const adapter: SchedulerAdapterLike = {
      config: testConfig,
      log: testLogger,
      setTimeout: (callback: () => void, _ms: number) => {
        timeoutCallback = callback;
        return timer;
      },
      clearTimeout: (timeout: ioBroker.Timeout) => {
        clearedTimer = timeout;
      },
    };
    const scheduler = new PollScheduler(
      adapter,
      () => {
        pollCount++;
        return Promise.resolve(undefined);
      },
      1000,
    );

    scheduler.start();
    await Promise.resolve();
    assert.equal(pollCount, 1);
    assert.equal(typeof timeoutCallback, "function");

    scheduler.stop();
    assert.equal(clearedTimer, timer);

    timeoutCallback();
    await Promise.resolve();
    assert.equal(pollCount, 1);
  });

  it("keeps polling after a poll threw", async () => {
    const warnings: string[] = [];
    let scheduled = 0;
    const scheduler = new PollScheduler(
      {
        config: testConfig,
        log: {
          ...testLogger,
          warn: (message: string) => warnings.push(message),
        },
        setTimeout: () => {
          scheduled++;
          return 1 as ioBroker.Timeout;
        },
        clearTimeout: noop,
      },
      () => Promise.reject(new Error("boom")),
      1000,
    );

    scheduler.start();
    await new Promise((resolve) => setImmediate(resolve));
    scheduler.stop();

    assert.deepEqual(warnings, ["poll scheduler failed: boom"]);
    assert.equal(scheduled, 1);
  });
});

describe("poll traffic", () => {
  // Every lost UDP request costs a retry, so the scheduler must not read more
  // registers than the data actually changes.
  function createPollScheduler(
    config: ioBroker.AdapterConfig,
    overrides: Partial<
      Pick<
        GoodWeStateManager,
        | "IsRegisterGroupEnabled"
        | "IsControlEnabled"
        | "IsControlWritePending"
        | "UpdateStatesFromRegisterMap"
      >
    > = {},
    answered: (groupName: string) => boolean = () => true,
    // A list answers one probe after the other, its last entry from then on.
    probe: ProbeResult | ProbeResult[] = "rejected",
  ): {
    connection: boolean[];
    probes: number[];
    readOptions: Map<string, unknown>;
    reads: string[];
    scheduler: GoodWePollScheduler;
    setStatus: (online: boolean) => void;
    warnings: string[];
  } {
    const connection: boolean[] = [];
    const warnings: string[] = [];
    const reads: string[] = [];
    const readOptions = new Map<string, unknown>();
    const probes: number[] = [];
    let online = true;
    const inverter = {
      get Status(): boolean {
        return online;
      },
      ReadIdInfo: () => Promise.resolve(true),
      ReadGroup: (groupName: string, options?: unknown) => {
        reads.push(groupName);
        readOptions.set(groupName, options);
        return Promise.resolve(answered(groupName));
      },
      ProbeRegisters: (start: number) => {
        const answers = Array.isArray(probe) ? probe : [probe];

        probes.push(start);
        return Promise.resolve(
          answers[Math.min(probes.length, answers.length) - 1],
        );
      },
    } as unknown as GoodWeUdp;
    const states = {
      IsRegisterGroupEnabled: (groupName: string) =>
        groupName !== "bmsDetail" && groupName !== "powerLimit",
      IsControlEnabled: () => false,
      IsControlWritePending: () => false,
      UpdateStatesFromRegisterMap: () => Promise.resolve(undefined),
      ...overrides,
      SetConnection: (value: boolean) => {
        connection.push(value);
        return Promise.resolve(undefined);
      },
      UpdateDecodedRunningStatuses: () => Promise.resolve(undefined),
      UpdateDecodedBmsStatuses: () => Promise.resolve(undefined),
      UpdateDerivedRunningStates: () => Promise.resolve(undefined),
    } as unknown as GoodWeStateManager;

    return {
      connection,
      probes,
      readOptions,
      reads,
      warnings,
      scheduler: new GoodWePollScheduler(
        {
          config,
          log: {
            ...testLogger,
            warn: (message: string) => warnings.push(message),
          },
          setTimeout: () => 1 as ioBroker.Timeout,
          clearTimeout: noop,
        },
        inverter,
        states,
        1000,
      ),
      setStatus: (value: boolean) => {
        online = value;
      },
    };
  }

  it("reads the live groups once per configured cycle", async () => {
    // Five second cycle, one tick per second: 60 ticks are 12 cycles.
    const { reads, scheduler } = createPollScheduler({
      ...testConfig,
      pollCycle: 5,
    });

    for (let tick = 0; tick < 60; tick++) {
      await scheduler.Poll();
    }

    // The settings run with them: a script must not decide on a stale EmsMode.
    for (const groupName of [
      "runningData",
      "extComData",
      "bmsInfo",
      "settingsBattery",
      "settingsEms",
      "settingsWorkMode",
    ]) {
      assert.equal(
        reads.filter((name) => name === groupName).length,
        12,
        `${groupName} runs once per cycle`,
      );
    }
  });

  it("sends the smallest live read into the lossy first slot", async () => {
    const { reads, scheduler } = createPollScheduler({
      ...testConfig,
      pollCycle: 5,
    });

    for (let tick = 0; tick < 10; tick++) {
      await scheduler.Poll();
    }

    // The first request after the idle gap loses answers several times as
    // often as the ones behind it, so the order is deliberate, not incidental.
    assert.deepEqual(reads.slice(0, 4), [
      "deviceInfo",
      "bmsInfo",
      "runningData",
      "extComData",
    ]);
  });

  it("reads one optional group per slow slot, round robin", async () => {
    const { reads, scheduler } = createPollScheduler({
      ...testConfig,
      pollCycle: 5,
    });

    // 60 seconds hold twelve live cycles and, at one slot per 30 seconds,
    // two optional group reads.
    for (let tick = 0; tick < 60; tick++) {
      await scheduler.Poll();
    }

    const optional = reads.filter(
      (groupName) =>
        groupName in optionalGroupConfigs && !groupName.startsWith("settings"),
    );

    assert.deepEqual(optional, ["deviceSimccid", "extComDataExtended"]);
  });

  it("reads the read-only settings in the slow slot, not every cycle", async () => {
    const { reads, scheduler } = createPollScheduler({
      ...testConfig,
      pollCycle: 5,
    });

    // 300 seconds: 60 live cycles and ten slow slots, enough for every one of
    // the eight optional groups once.
    for (let tick = 0; tick < 300; tick++) {
      await scheduler.Poll();
    }

    const count = reads.filter((name) => name === "settingsLoadControl").length;

    assert.ok(
      count >= 1 && count <= 2,
      `settingsLoadControl read ${count} times`,
    );
    assert.equal(reads.filter((name) => name === "settingsEms").length, 60);
    assert.equal(
      reads.filter((name) => name === "settingsWorkMode").length,
      60,
    );
  });

  it("keeps the request count per minute well below the live cycle", async () => {
    const { reads, scheduler } = createPollScheduler({
      ...testConfig,
      pollCycle: 5,
    });

    for (let tick = 0; tick < 60; tick++) {
      await scheduler.Poll();
    }

    // Three live groups and four settings groups twelve times plus two
    // optional reads plus the single device info read. Every extra request is
    // another one that can be lost.
    assert.equal(reads.length, 87);
  });

  it("reads the static device data once per connection", async () => {
    const { reads, scheduler, setStatus } = createPollScheduler({
      ...testConfig,
      pollCycle: 5,
    });

    for (let tick = 0; tick < 60; tick++) {
      await scheduler.Poll();
    }

    assert.equal(reads.filter((name) => name === "deviceInfo").length, 1);

    // A reconnect can mean new firmware, so it is read again.
    setStatus(false);
    await scheduler.Poll();
    setStatus(true);

    for (let tick = 0; tick < 10; tick++) {
      await scheduler.Poll();
    }

    assert.equal(reads.filter((name) => name === "deviceInfo").length, 2);
  });

  it("checks the eco mode registers once per connection", async () => {
    const { probes, reads, scheduler, setStatus } = createPollScheduler({
      ...testConfig,
      pollCycle: 5,
    });

    for (let tick = 0; tick < 60; tick++) {
      await scheduler.Poll();
    }

    assert.deepEqual(probes, [47547]);
    assert.equal(reads.filter((name) => name === "settingsEcoMode").length, 12);
    assert.equal(reads.includes("settingsEcoModeV2"), false);

    // New firmware arrives with a reboot, which drops the connection.
    setStatus(false);
    await scheduler.Poll();
    setStatus(true);
    await scheduler.Poll();

    assert.deepEqual(probes, [47547, 47547]);
  });

  it("reads the newer eco mode slots on firmware that has them", async () => {
    const { probes, reads, scheduler } = createPollScheduler(
      { ...testConfig, pollCycle: 5 },
      {},
      () => true,
      "answered",
    );

    for (let tick = 0; tick < 60; tick++) {
      await scheduler.Poll();
    }

    assert.deepEqual(probes, [47547]);
    // 47515 still answers there, but without the slot type.
    assert.equal(reads.includes("settingsEcoMode"), false);
    assert.equal(
      reads.filter((name) => name === "settingsEcoModeV2").length,
      12,
    );
    assert.ok(reads.includes("settingsWorkMode"));
  });

  it("gives up the eco mode check after three lost answers", async () => {
    const { probes, reads, scheduler } = createPollScheduler(
      { ...testConfig, pollCycle: 5 },
      {},
      () => true,
      "lost",
    );

    for (let tick = 0; tick < 60; tick++) {
      await scheduler.Poll();
    }

    // A firmware that never answers must not stall every cycle on timeouts.
    assert.deepEqual(probes, [47547, 47547, 47547]);
    assert.equal(reads.includes("settingsEcoMode"), false);
    assert.equal(reads.includes("settingsEcoModeV2"), false);
  });

  it("keeps the eco mode slots when the third probe gets its rejection", async () => {
    const { probes, reads, scheduler } = createPollScheduler(
      { ...testConfig, pollCycle: 5 },
      {},
      () => true,
      ["lost", "lost", "rejected"],
    );

    for (let tick = 0; tick < 60; tick++) {
      await scheduler.Poll();
    }

    // Two lost answers on a weak link must not cost a V1 inverter its slots.
    assert.deepEqual(probes, [47547, 47547, 47547]);
    assert.equal(reads.filter((name) => name === "settingsEcoMode").length, 10);
    assert.equal(reads.includes("settingsEcoModeV2"), false);
  });

  it("does not check the eco mode registers with the group switched off", async () => {
    const { probes, scheduler } = createPollScheduler(
      { ...testConfig, pollCycle: 5 },
      {
        IsRegisterGroupEnabled: (groupName: string) =>
          !groupName.startsWith("settingsEcoMode"),
      },
    );

    for (let tick = 0; tick < 10; tick++) {
      await scheduler.Poll();
    }

    assert.deepEqual(probes, []);
  });

  it("keeps polling the control group with the optional groups switched off", async () => {
    const config = {
      ...testConfig,
      pollCycle: 5,
      pollExtended: false,
      pollSettings: false,
      enableControl: true,
    };
    const manager = new GoodWeStateManager(
      { config, log: testLogger } as unknown as StateAdapterLike,
      {} as unknown as GoodWeUdp,
    );
    const { readOptions, reads, scheduler } = createPollScheduler(config, {
      IsRegisterGroupEnabled: (groupName: string) =>
        manager.IsRegisterGroupEnabled(groupName),
      IsControlEnabled: () => manager.IsControlEnabled(),
    });

    for (let tick = 0; tick < 60; tick++) {
      await scheduler.Poll();
    }

    // The writable states would otherwise only change after a write of their own.
    assert.deepEqual(
      reads.filter((groupName) => groupName in optionalGroupConfigs),
      Array.from({ length: 12 }, () => [
        "settingsBattery",
        "settingsEms",
        "settingsWorkMode",
        "settingsEcoMode",
      ]).flat(),
    );
    // One lost answer must not freeze the writable states for an hour.
    for (const groupName of [
      "settingsBattery",
      "settingsEms",
      "settingsWorkMode",
      "settingsEcoMode",
    ]) {
      assert.deepEqual(readOptions.get(groupName), {
        optional: true,
        backoff: false,
      });
    }
  });

  it("stops the cycle when the live data got no answer", async () => {
    const harness = createPollScheduler(
      { ...testConfig, pollCycle: 5 },
      {},
      (groupName) => {
        // The inverter drops off the network during the cycle.
        const answered = groupName !== "extComData";

        harness.setStatus(answered);
        return answered;
      },
    );

    await harness.scheduler.Poll();

    // Every read behind it would only run into its timeout, delay the
    // reconnect and pause its group for an hour.
    assert.deepEqual(harness.reads, [
      "deviceInfo",
      "bmsInfo",
      "runningData",
      "extComData",
    ]);
  });

  for (const lost of ["deviceInfo", "bmsInfo", "runningData", "extComData"]) {
    it(`reports the connection lost when ${lost} gets no answer`, async () => {
      const updated: string[] = [];
      const harness = createPollScheduler(
        testConfig,
        {
          UpdateStatesFromRegisterMap: (group: RegisterGroup) => {
            updated.push(group.name);
            return Promise.resolve(undefined);
          },
        },
        (groupName) => groupName !== lost,
      );

      await harness.scheduler.Poll();

      assert.equal(harness.connection.includes(false), true);
      // The states keep the last value the inverter sent.
      assert.equal(updated.includes(registerGroups[lost].name), false);
    });
  }

  it("reads the device info again after it got no answer", async () => {
    let answerDeviceInfo = false;
    const harness = createPollScheduler(
      { ...testConfig, pollCycle: 2 },
      {},
      (groupName) => groupName !== "deviceInfo" || answerDeviceInfo,
    );

    await harness.scheduler.Poll();
    answerDeviceInfo = true;
    // One idle tick, then the next cycle.
    await harness.scheduler.Poll();
    await harness.scheduler.Poll();
    await harness.scheduler.Poll();
    await harness.scheduler.Poll();

    assert.equal(
      harness.reads.filter((groupName) => groupName === "deviceInfo").length,
      2,
    );
  });

  it("takes the connection down when a cycle throws", async () => {
    const harness = createPollScheduler(testConfig, {
      UpdateStatesFromRegisterMap: () =>
        Promise.reject(new Error("object database gone")),
    });

    await harness.scheduler.Poll();

    assert.deepEqual(harness.connection.slice(-1), [false]);
    assert.ok(
      harness.warnings.some((message) =>
        message.includes("poll cycle failed: object database gone"),
      ),
      harness.warnings.join("\n"),
    );
  });

  it("does not report the old control values while a write runs", async () => {
    const updated: string[] = [];
    const { scheduler } = createPollScheduler(
      { ...testConfig, pollCycle: 5, enableControl: true },
      {
        IsControlEnabled: () => true,
        IsControlWritePending: () => true,
        UpdateStatesFromRegisterMap: (group: RegisterGroup) => {
          updated.push(group.name);
          return Promise.resolve();
        },
      },
    );

    await scheduler.Poll();

    // A read queued in front of the write would acknowledge the value the
    // script just replaced. The write reads the group back itself.
    assert.ok(updated.includes("BMSInfo"));
    assert.ok(!updated.includes("Settings.Ems"));
    assert.ok(!updated.includes("Settings.Battery"));
  });
});

function buildIdInfoResponse(): Buffer {
  const response = Buffer.alloc(73);

  response[0] = 0xaa;
  response[1] = 0x55;
  response[2] = 0x7f;
  response[3] = 0xc0;
  response[4] = 0x01;
  response[5] = 0x82;
  writeAscii(response, 7, 5, "01023");
  writeAscii(response, 12, 10, "GW10K-ET");
  writeAscii(response, 38, 16, "1234567890ABCDEF");
  response.writeUInt32BE(6200, 54);
  writeAscii(response, 58, 12, "ARM205-V1.7");
  response[70] = 3;

  const checksum = response
    .slice(0, response.length - 2)
    .reduce((total, value) => total + value, 0);
  response[response.length - 2] = checksum >> 8;
  response[response.length - 1] = checksum & 0xff;

  return response;
}

function writeAscii(
  buffer: Buffer,
  start: number,
  length: number,
  value: string,
): void {
  buffer.write(value.slice(0, length), start, length, "ascii");
}

function createInverter(socket: EventEmitter): GoodWeUdp {
  return createInverterWithSockets(() => socket);
}

function createInverterWithSockets(factory: () => EventEmitter): GoodWeUdp {
  const { GoodWeUdp } = proxyquire("../src/GoodWe/GoodWe", {
    "node:dgram": {
      createSocket: factory,
    },
  }) as { GoodWeUdp: new (logHost: { log: ioBroker.Logger }) => GoodWeUdp };

  return new GoodWeUdp({ log: testLogger });
}

class FakeSocket extends EventEmitter {
  private readonly responseFactory: () => Buffer;

  constructor(responseFactory: () => Buffer) {
    super();
    this.responseFactory = responseFactory;
  }

  send(
    _buffer: Buffer,
    _offset: number,
    _length: number,
    _port: number,
    _ip: string,
    callback: (error?: Error) => void,
  ): void {
    callback(undefined);
    process.nextTick(() => this.emit("message", this.responseFactory()));
  }

  close(): void {}
}

class ClosingErrorSocket extends EventEmitter {
  send(
    _request: Buffer,
    _port: number,
    _ip: string,
    callback: (error?: Error) => void,
  ): void {
    callback(undefined);
  }

  once(): this {
    return this;
  }

  close(): void {
    throw new Error("already closed");
  }
}

function commonOf(
  objects: ObjectWrite[],
  id: string,
): { role: string; write: boolean | undefined } | undefined {
  const object = objects.find((entry) => entry.id === id)?.object;

  return object?.type === "state"
    ? { role: object.common.role, write: object.common.write }
    : undefined;
}

class RecordingSocket extends EventEmitter {
  private readonly requests: Buffer[];
  private readonly responseFactory: () => Buffer;

  constructor(requests: Buffer[], responseFactory: () => Buffer) {
    super();
    this.requests = requests;
    this.responseFactory = responseFactory;
  }

  send(
    buffer: Uint8Array,
    _offset: number,
    _length: number,
    _port: number,
    _ip: string,
    callback: (error?: Error) => void,
  ): void {
    this.requests.push(Buffer.from(buffer));
    callback(undefined);
    process.nextTick(() => this.emit("message", this.responseFactory()));
  }

  close(): void {}
}

function buildWriteResponse(
  address: number,
  value: number,
  functionCode = 0x06,
): Buffer {
  const response = Buffer.alloc(10);

  response[0] = 0xaa;
  response[1] = 0x55;
  response[2] = 0xf7;
  response[3] = functionCode;
  response.writeUInt16BE(address, 4);
  response.writeUInt16BE(value, 6);

  const crc = calculateCrc16(response, 2, 6);

  response[8] = crc >> 8;
  response[9] = crc & 0xff;

  return response;
}

function buildExceptionResponse(
  functionCode: number,
  exceptionCode: number,
): Buffer {
  const response = Buffer.alloc(7);

  response[0] = 0xaa;
  response[1] = 0x55;
  response[2] = 0xf7;
  response[3] = functionCode | 0x80;
  response[4] = exceptionCode;

  const crc = calculateCrc16(response, 2, 3);

  response[5] = crc >> 8;
  response[6] = crc & 0xff;

  return response;
}

function buildRegisterResponse(
  group: RegisterGroup,
  writePayload: (response: Buffer) => void,
): Buffer {
  const response = Buffer.alloc(5 + group.count * 2 + 2);

  response[0] = 0xaa;
  response[1] = 0x55;
  response[2] = 0xf7;
  response[3] = 0x03;
  response[4] = group.count * 2;

  writePayload(response);

  const crc = calculateCrc16(response, 2, response.length - 4);
  response[response.length - 2] = crc >> 8;
  response[response.length - 1] = crc & 0xff;

  return response;
}

function calculateCrc16(
  data: Uint8Array,
  start: number,
  length: number,
): number {
  let crc = 0xffff;

  for (let pos = start; pos < start + length; pos++) {
    crc ^= data[pos];

    for (let bit = 8; bit !== 0; bit--) {
      if ((crc & 0x0001) !== 0) {
        crc >>= 1;
        crc ^= 0xa001;
      } else {
        crc >>= 1;
      }
    }
  }

  return ((crc & 0x00ff) << 8) + ((crc & 0xff00) >> 8);
}

describe("inverter control", () => {
  const emsMode = writableEntries.get("Settings.EmsMode") as RegisterEntry;
  const exportLimit = writableEntries.get(
    "Settings.GridExportLimit",
  ) as RegisterEntry;

  function createControlContext(
    controlEnabled = true,
    options: {
      writeConfirmed?: boolean;
      // Function 0x10 only; defaults to writeConfirmed.
      multiWriteConfirmed?: boolean;
      readBack?: boolean;
      stored?: ioBroker.StateValue | ((state: string) => ioBroker.StateValue);
      online?: boolean;
      closed?: boolean;
      probe?: ProbeResult;
    } = {},
  ): {
    acknowledged: StateWrite[];
    context: Parameters<typeof applyControlWrite>[0];
    multiWrites: Array<{ start: number; values: number[] }>;
    probes: number[];
    readOptions: unknown[];
    reads: string[];
    sequence: string[];
    updated: string[];
    writes: Array<{ address: number; value: number }>;
  } {
    const writes: Array<{ address: number; value: number }> = [];
    const multiWrites: Array<{ start: number; values: number[] }> = [];
    const probes: number[] = [];
    const reads: string[] = [];
    const readOptions: unknown[] = [];
    const sequence: string[] = [];
    const updated: string[] = [];
    const acknowledged: StateWrite[] = [];

    return {
      acknowledged,
      context: {
        adapter: { log: testLogger, namespace: "goodwe.0" },
        inverter: {
          Status: options.online !== false,
          Closed: options.closed === true,
          WriteRegister: (address: number, value: number) => {
            writes.push({ address, value });
            sequence.push("write");
            return Promise.resolve(options.writeConfirmed !== false);
          },
          WriteRegisters: (start: number, values: number[]) => {
            multiWrites.push({ start, values });
            sequence.push("writeMulti");
            return Promise.resolve(
              (options.multiWriteConfirmed ?? options.writeConfirmed) !== false,
            );
          },
          ProbeRegisters: (start: number) => {
            probes.push(start);
            return Promise.resolve(options.probe ?? "rejected");
          },
          ReadGroup: (groupName: string, groupOptions?: unknown) => {
            reads.push(groupName);
            readOptions.push(groupOptions);
            return Promise.resolve(options.readBack !== false);
          },
        },
        states: {
          IsControlEnabled: () => controlEnabled,
          RunControlWrite: async (write: () => Promise<void>) => {
            sequence.push("begin");
            await write();
            sequence.push("end");
          },
          UpdateStatesFromRegisterMap: (group: RegisterGroup) => {
            updated.push(group.name);
            return Promise.resolve();
          },
          Acknowledge: (id: string, value: ioBroker.StateValue) => {
            acknowledged.push({ id, value, ack: true });
            return Promise.resolve();
          },
          RegisterValue: (_group: RegisterGroup, item: RegisterEntry) =>
            typeof options.stored === "function"
              ? options.stored(item.state)
              : (options.stored ?? null),
        },
      },
      multiWrites,
      probes,
      readOptions,
      reads,
      sequence,
      updated,
      writes,
    };
  }

  it("clamps written values into the register range", () => {
    assert.equal(clampWriteValue(exportLimit, 3500.4), 3500);
    assert.equal(clampWriteValue(exportLimit, -1), 0);
    assert.equal(clampWriteValue(exportLimit, 99999), 30000);
    // Input fields send numbers as text; an empty field must not become zero.
    assert.equal(clampWriteValue(exportLimit, "3500"), 3500);
    assert.equal(clampWriteValue(exportLimit, " 3500.4 "), 3500);
    assert.equal(clampWriteValue(exportLimit, "-1"), 0);
    assert.equal(clampWriteValue(exportLimit, " "), null);
    assert.equal(clampWriteValue(exportLimit, "3500 W"), null);
    // Number() reads these as 16 and 1000, but nobody typed them as numbers.
    assert.equal(clampWriteValue(exportLimit, "0x10"), null);
    assert.equal(clampWriteValue(exportLimit, "1e3"), null);
    assert.equal(clampWriteValue(exportLimit, Number.NaN), null);
    assert.equal(clampWriteValue(exportLimit, null), null);
  });

  it("refuses enum values the register does not define", () => {
    assert.equal(clampWriteValue(emsMode, 1), 1);
    assert.equal(clampWriteValue(emsMode, 12), 12);
    // Clamping would turn a typo into "discharge battery" instead of refusing.
    assert.equal(clampWriteValue(emsMode, 99), null);
    assert.equal(clampWriteValue(emsMode, 0), null);
    assert.equal(clampWriteValue(emsMode, 4.4), null);
  });

  it("accepts booleans only on an on/off register", () => {
    const gridExport = writableEntries.get(
      "Settings.GridExportEnabled",
    ) as RegisterEntry;

    assert.equal(clampWriteValue(gridExport, true), 1);
    assert.equal(clampWriteValue(gridExport, false), 0);
    // true would mean 1 W on a limit and "Auto" on the EMS mode.
    assert.equal(clampWriteValue(exportLimit, true), null);
    assert.equal(clampWriteValue(emsMode, true), null);
  });

  it("scales the state value into register units", () => {
    const scaled: RegisterEntry = {
      ...exportLimit,
      scale: 10,
      writable: { min: 0, max: 30000 },
    };

    assert.equal(clampWriteValue(scaled, 52.3), 523);
    assert.equal(clampWriteValue(scaled, 5000), 30000);
  });

  it("writes the battery charge current in tenths of an ampere", () => {
    const current = writableEntries.get(
      "Settings.Battery.ChargeCurrent",
    ) as RegisterEntry;

    assert.equal(clampWriteValue(current, 18.5), 185);
    assert.equal(clampWriteValue(current, 0), 0);
    assert.equal(clampWriteValue(current, 100), 1000);
    assert.equal(clampWriteValue(current, 150), 1000);
    assert.equal(clampWriteValue(current, -1), 0);
    assert.equal(clampWriteValue(current, "abc"), null);
  });

  it("writes the battery discharge current in tenths of an ampere", () => {
    const current = writableEntries.get(
      "Settings.Battery.DischargeCurrent",
    ) as RegisterEntry;

    assert.equal(current.address, 45355);
    assert.equal(clampWriteValue(current, 12), 120);
    assert.equal(clampWriteValue(current, "12.5"), 125);
    assert.equal(clampWriteValue(current, 0), 0);
    assert.equal(clampWriteValue(current, 100), 1000);
    assert.equal(clampWriteValue(current, 100.1), 1000);
    assert.equal(clampWriteValue(current, -1), 0);
    assert.equal(clampWriteValue(current, true), null);
    assert.equal(clampWriteValue(current, "12 A"), null);
    assert.equal(clampWriteValue(current, Number.NaN), null);
  });

  it("writes only general and eco to the work mode", () => {
    const workMode = writableEntries.get("Settings.WorkMode") as RegisterEntry;

    assert.equal(workMode.address, 47000);
    assert.equal(clampWriteValue(workMode, 0), 0);
    assert.equal(clampWriteValue(workMode, 3), 3);
    assert.equal(clampWriteValue(workMode, "3"), 3);
    // Off-grid, backup, peak shaving and self-use exist, but a script must not
    // reach them; neither clamping nor rounding may turn a typo into one.
    for (const value of [1, 2, 4, 5, -1, 99, 2.9, 3.1, true, false, "eco"]) {
      assert.equal(clampWriteValue(workMode, value), null, String(value));
    }
    assert.equal(clampWriteValue(workMode, null), null);
  });

  it("converts the depth of discharge back into the reserve register", () => {
    for (const id of [
      "Settings.Battery.DischargeDepth",
      "Settings.Battery.DischargeDepthOffline",
    ]) {
      const depth = writableEntries.get(id) as RegisterEntry;

      // The register holds 100 minus the depth the SolarGo app shows.
      assert.equal(clampWriteValue(depth, 95), 5, id);
      assert.equal(clampWriteValue(depth, 90), 10, id);
      assert.equal(clampWriteValue(depth, "80"), 20, id);
      assert.equal(clampWriteValue(depth, 0), 100, id);
      // The SolarGo app stops at 95 %, so a deeper discharge is clamped.
      assert.equal(clampWriteValue(depth, 99), 5, id);
      assert.equal(clampWriteValue(depth, -5), 100, id);
      assert.equal(clampWriteValue(depth, Number.NaN), null, id);
    }
  });

  it("writes the depth of discharge and acknowledges it in state units", async () => {
    const control = createControlContext(true, { readBack: false });

    await applyControlWrite(
      control.context,
      "goodwe.0.Settings.Battery.DischargeDepth",
      { val: 90, ack: false } as ioBroker.State,
    );

    assert.deepEqual(control.writes, [{ address: 45356, value: 10 }]);
    assert.deepEqual(control.reads, ["settingsBattery", "settingsBattery"]);
    assert.deepEqual(control.acknowledged, [
      { id: "Settings.Battery.DischargeDepth", value: 90, ack: true },
    ]);
  });

  it("skips a depth of discharge the inverter already holds", async () => {
    const control = createControlContext(true, { stored: 95 });

    await applyControlWrite(
      control.context,
      "goodwe.0.Settings.Battery.DischargeDepth",
      { val: 95, ack: false } as ioBroker.State,
    );

    assert.deepEqual(control.writes, []);
    assert.deepEqual(control.updated, ["Settings.Battery"]);
  });

  it("subscribes exactly the writable states", () => {
    assert.deepEqual(writableStateIds().sort(), [
      "Settings.Battery.ChargeCurrent",
      "Settings.Battery.DischargeCurrent",
      "Settings.Battery.DischargeDepth",
      "Settings.Battery.DischargeDepthOffline",
      "Settings.EcoMode.Slot1.Enabled",
      "Settings.EcoMode.Slot1.Json",
      "Settings.EcoMode.Slot1.Power",
      "Settings.EcoMode.Slot2.Enabled",
      "Settings.EcoMode.Slot2.Json",
      "Settings.EcoMode.Slot2.Power",
      "Settings.EcoMode.Slot3.Enabled",
      "Settings.EcoMode.Slot3.Json",
      "Settings.EcoMode.Slot3.Power",
      "Settings.EcoMode.Slot4.Enabled",
      "Settings.EcoMode.Slot4.Json",
      "Settings.EcoMode.Slot4.Power",
      "Settings.EmsMode",
      "Settings.EmsPowerLimit",
      "Settings.GridExportEnabled",
      "Settings.GridExportLimit",
      "Settings.WorkMode",
    ]);
  });

  it("strips the adapter namespace from a state id", () => {
    assert.equal(
      stripNamespace("goodwe.0.Settings.EmsMode", "goodwe.0"),
      "Settings.EmsMode",
    );
    assert.equal(
      stripNamespace("Settings.EmsMode", "goodwe.0"),
      "Settings.EmsMode",
    );
  });

  it("writes a clamped value and reads the register group back", async () => {
    const control = createControlContext();

    await applyControlWrite(
      control.context,
      "goodwe.0.Settings.GridExportLimit",
      { val: 99999, ack: false } as ioBroker.State,
    );

    assert.deepEqual(control.writes, [{ address: 47510, value: 30000 }]);
    // Read before the write to compare, read after it to confirm.
    assert.deepEqual(control.reads, ["settingsEms", "settingsEms"]);
    // Like the poll: a lost answer neither takes the connection offline nor
    // pauses the group of the writable states for an hour.
    assert.deepEqual(control.readOptions, [
      { optional: true, backoff: false },
      { optional: true, backoff: false },
    ]);
    assert.deepEqual(control.updated, ["Settings.Ems"]);
    // Marked as pending, so the poll does not report the old value meanwhile.
    assert.deepEqual(control.sequence, ["begin", "write", "end"]);
  });

  it("runs control writes one after the other", async () => {
    const manager = new GoodWeStateManager(
      { config: testConfig, log: testLogger } as unknown as StateAdapterLike,
      {} as unknown as GoodWeUdp,
    );
    const order: string[] = [];
    let release = (): void => {};

    const first = manager.RunControlWrite(async () => {
      order.push("first begin");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      order.push("first end");
    });
    const second = manager.RunControlWrite(() => {
      order.push("second");
      return Promise.resolve();
    });

    await new Promise((resolve) => setImmediate(resolve));
    // Switched on and off again: the second write must not read the register
    // before the first one reached it, or it skips itself as already done.
    assert.deepEqual(order, ["first begin"]);

    release();
    await Promise.all([first, second]);

    assert.deepEqual(order, ["first begin", "first end", "second"]);
  });

  it("refuses a write while the inverter is offline", async () => {
    const control = createControlContext(true, { online: false });

    await applyControlWrite(control.context, "goodwe.0.Settings.EmsMode", {
      val: 4,
      ack: false,
    } as ioBroker.State);

    // Each request would only wait out its timeout and hold up the reconnect.
    assert.deepEqual(control.writes, []);
    assert.deepEqual(control.reads, []);
  });

  it("marks a control write as pending until it finished", async () => {
    const manager = new GoodWeStateManager(
      { config: testConfig, log: testLogger } as unknown as StateAdapterLike,
      {} as unknown as GoodWeUdp,
    );
    let pendingInside = false;

    await manager.RunControlWrite(() => {
      pendingInside = manager.IsControlWritePending();
      return Promise.resolve();
    });

    assert.equal(pendingInside, true);
    assert.equal(manager.IsControlWritePending(), false);

    await assert.rejects(
      manager.RunControlWrite(() => Promise.reject(new Error("lost"))),
    );
    // A failed write must not block the poll updates for good.
    assert.equal(manager.IsControlWritePending(), false);
  });

  it("skips a write the inverter already holds", async () => {
    const control = createControlContext(true, { stored: 3500 });

    await applyControlWrite(
      control.context,
      "goodwe.0.Settings.GridExportLimit",
      { val: 3500, ack: false } as ioBroker.State,
    );

    // A script repeating its setpoint must not send a register write each time.
    assert.deepEqual(control.writes, []);
    assert.deepEqual(control.reads, ["settingsEms"]);
    assert.deepEqual(control.updated, ["Settings.Ems"]);
  });

  it("stops a write the unload cut off", async () => {
    const control = createControlContext(true, {
      writeConfirmed: false,
      closed: true,
    });

    await applyControlWrite(control.context, "goodwe.0.Settings.EmsMode", {
      val: 4,
      ack: false,
    } as ioBroker.State);

    // No read-back and no warning: the socket is gone, not the inverter.
    assert.deepEqual(control.reads, ["settingsEms"]);
    assert.deepEqual(control.updated, []);
    assert.deepEqual(control.acknowledged, []);
  });

  it("restores the state of a refused write from the inverter", async () => {
    const control = createControlContext();

    await applyControlWrite(control.context, "goodwe.0.Settings.EmsMode", {
      val: 99,
      ack: false,
    } as ioBroker.State);

    // Seen live: without this 99 stayed on the state, unacknowledged, for minutes.
    assert.deepEqual(control.writes, []);
    assert.deepEqual(control.reads, ["settingsEms"]);
    assert.deepEqual(control.updated, ["Settings.Ems"]);
  });

  it("ignores acknowledged values, read-only states and disabled control", async () => {
    const acknowledged = createControlContext();
    await applyControlWrite(acknowledged.context, "goodwe.0.Settings.EmsMode", {
      val: 4,
      ack: true,
    } as ioBroker.State);

    const readOnly = createControlContext();
    await applyControlWrite(
      readOnly.context,
      "goodwe.0.Settings.Battery.Capacity",
      { val: 50, ack: false } as ioBroker.State,
    );

    const disabled = createControlContext(false);
    await applyControlWrite(disabled.context, "goodwe.0.Settings.EmsMode", {
      val: 4,
      ack: false,
    } as ioBroker.State);

    const refusedValue = createControlContext();
    await applyControlWrite(refusedValue.context, "goodwe.0.Settings.EmsMode", {
      val: "charge",
      ack: false,
    } as ioBroker.State);

    assert.deepEqual(acknowledged.writes, []);
    assert.deepEqual(readOnly.writes, []);
    assert.deepEqual(disabled.writes, []);
    assert.deepEqual(refusedValue.writes, []);
  });

  it("creates writable settings states only when control is enabled", async () => {
    const objects: ObjectWrite[] = [];
    const adapter: StateAdapterLike = {
      config: { ...testConfig, enableControl: true },
      log: testLogger,
      setObjectNotExistsAsync: (
        id: string,
        object: ioBroker.SettableObject,
      ) => {
        objects.push({ id, object });
        return Promise.resolve(undefined);
      },
      extendObjectAsync: () => Promise.resolve(undefined),
      getObjectAsync: () => Promise.resolve(undefined),
      delObjectAsync: () => Promise.resolve(undefined),
      setStateChangedAsync: () => Promise.resolve(undefined),
    };

    await new GoodWeStateManager(
      adapter,
      {} as unknown as GoodWeUdp,
    ).CreateObjectsFromRegisterMap();

    const readOnlyObjects: ObjectWrite[] = [];

    await new GoodWeStateManager(
      {
        ...adapter,
        config: { ...testConfig, enableControl: false },
        setObjectNotExistsAsync: (
          id: string,
          object: ioBroker.SettableObject,
        ) => {
          readOnlyObjects.push({ id, object });
          return Promise.resolve(undefined);
        },
      },
      {} as unknown as GoodWeUdp,
    ).CreateObjectsFromRegisterMap();

    assert.deepEqual(commonOf(objects, "Settings.EmsMode"), {
      role: "level",
      write: true,
    });
    assert.deepEqual(commonOf(objects, "Settings.Battery.DischargeDepth"), {
      role: "level",
      write: true,
    });
    assert.deepEqual(commonOf(objects, "Settings.Battery.DischargeVoltage"), {
      role: "value.voltage",
      write: false,
    });
    assert.deepEqual(
      commonOf(readOnlyObjects, "Settings.Battery.DischargeDepth"),
      { role: "value.battery", write: false },
    );
    // A read-only state may not keep the "level" role: ioBroker pairs it with
    // write access, and the repository object check rejects the mismatch.
    assert.deepEqual(commonOf(readOnlyObjects, "Settings.EmsMode"), {
      role: "value",
      write: false,
    });
    assert.deepEqual(commonOf(readOnlyObjects, "Settings.GridExportLimit"), {
      role: "value.power",
      write: false,
    });
    // A JSON text keeps its role either way; "level" would claim a number.
    assert.deepEqual(commonOf(objects, "Settings.EcoMode.Slot1.Json"), {
      role: "json",
      write: true,
    });
    assert.deepEqual(commonOf(readOnlyObjects, "Settings.EcoMode.Slot1.Json"), {
      role: "json",
      write: false,
    });
    assert.deepEqual(commonOf(objects, "Settings.EcoMode.Slot1.Start"), {
      role: "text",
      write: false,
    });
    const json = objects.find(
      (item) => item.id === "Settings.EcoMode.Slot1.Json",
    )?.object;
    assert.equal(json?.type === "state" && json.common.type, "string");
  });

  it("takes role and write permission back when control is switched off", async () => {
    const updates: Array<{ id: string; object: ioBroker.PartialObject }> = [];
    const adapter: StateAdapterLike = {
      config: testConfig,
      log: testLogger,
      setObjectNotExistsAsync: () => Promise.resolve(undefined),
      extendObjectAsync: (id: string, object: ioBroker.PartialObject) => {
        updates.push({ id, object });
        return Promise.resolve(undefined);
      },
      getObjectAsync: (id: string) =>
        Promise.resolve({
          _id: id,
          type: "state",
          common: {
            name: "EmsMode",
            type: "number",
            role: "level",
            read: true,
            write: true,
          },
          native: {},
        } as ioBroker.Object),
      delObjectAsync: () => Promise.resolve(undefined),
      setStateChangedAsync: () => Promise.resolve(undefined),
    };

    await new GoodWeStateManager(
      adapter,
      {} as unknown as GoodWeUdp,
    ).UpdateExistingControlFlags("Settings.EmsMode", "value", false);

    assert.deepEqual(updates, [
      {
        id: "Settings.EmsMode",
        object: { type: "state", common: { role: "value", write: false } },
      },
    ]);
  });

  it("writes a single register and accepts the inverter echo", async () => {
    const requests: Buffer[] = [];
    const socket = new RecordingSocket(requests, () =>
      buildWriteResponse(47511, 4),
    );
    const inverter = createInverter(socket);

    assert.equal(await inverter.WriteRegister(47511, 4), true);

    const request = requests[0];
    const crc = calculateCrc16(request, 0, 6);

    assert.deepEqual(
      Array.from(request.subarray(0, 6)),
      [0xf7, 0x06, 0xb9, 0x97, 0x00, 0x04],
    );
    assert.equal(request[6], crc >> 8);
    assert.equal(request[7], crc & 0xff);
  });

  it("refuses a write answer that echoes another value", async function () {
    this.timeout(10000);

    const sockets: ScriptedSocket[] = [];
    const inverter = createInverterWithSockets(() => {
      const socket = new ScriptedSocket(
        sockets.length === 0
          ? [buildIdInfoResponse(), buildWriteResponse(47511, 5)]
          : [null],
      );

      sockets.push(socket);

      return socket;
    });

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, {
        timeoutMs: 1000,
        retries: 0,
      }),
      true,
    );
    assert.equal(await inverter.WriteRegister(47511, 4), false);
  });

  it("acknowledges the confirmed value when the read back fails", async () => {
    const control = createControlContext(true, { readBack: false });

    await applyControlWrite(control.context, "goodwe.0.Settings.EmsMode", {
      val: 4,
      ack: false,
    } as ioBroker.State);

    assert.deepEqual(control.writes, [{ address: 47511, value: 4 }]);
    assert.deepEqual(control.updated, []);
    assert.deepEqual(control.acknowledged, [
      { id: "Settings.EmsMode", value: 4, ack: true },
    ]);
  });

  it("leaves an unconfirmed write unacknowledged", async () => {
    const control = createControlContext(true, {
      readBack: false,
      writeConfirmed: false,
    });

    await applyControlWrite(control.context, "goodwe.0.Settings.EmsMode", {
      val: 4,
      ack: false,
    } as ioBroker.State);

    assert.deepEqual(control.acknowledged, []);
  });

  describe("eco mode slot writes", () => {
    const stored: EcoSlot = {
      start: "02:00",
      end: "05:00",
      power: -100,
      days: 127,
      enabled: true,
    };
    const slotState = (slot: EcoSlot) => (state: string) =>
      state === "Settings.EcoMode.Slot2.Json" ? JSON.stringify(slot) : null;

    async function writeSlot(
      control: ReturnType<typeof createControlContext>,
      value: ioBroker.StateValue,
    ): Promise<void> {
      await applyControlWrite(
        control.context,
        "goodwe.0.Settings.EcoMode.Slot2.Json",
        { val: value, ack: false } as ioBroker.State,
      );
    }

    it("merges a partial slot and writes all four registers at once", async () => {
      const control = createControlContext(true, {
        stored: slotState(stored),
      });

      await writeSlot(control, '{"enabled":false,"power":-20}');

      assert.deepEqual(control.probes, [47547]);
      assert.deepEqual(control.writes, []);
      assert.deepEqual(control.multiWrites, [
        { start: 47519, values: [0x0200, 0x0500, 0xffec, 0x007f] },
      ]);
      // Read first for the fields the script left out, read back after.
      assert.deepEqual(control.reads, ["settingsEcoMode", "settingsEcoMode"]);
      assert.deepEqual(control.updated, ["Settings.EcoMode"]);
    });

    it("refuses invalid JSON before any request but the probe and the read back", async () => {
      for (const value of [
        "not json",
        '{"Power":-20}',
        // Only the newer slot layout has these.
        '{"soc":80}',
        '{"months":0}',
        '{"type":0}',
        '{"start":"24:00"}',
        '{"power":101}',
        "[]",
        42,
      ]) {
        const control = createControlContext(true, {
          stored: slotState(stored),
        });

        await writeSlot(control, value);

        // The probe decides which slot layout the read back takes.
        assert.deepEqual(control.probes, [47547], String(value));
        assert.deepEqual(control.multiWrites, [], String(value));
        // The refused text must not stay on the state unacknowledged.
        assert.deepEqual(control.updated, ["Settings.EcoMode"], String(value));
      }
    });

    describe("through the Enabled and Power states", () => {
      async function writeField(
        control: ReturnType<typeof createControlContext>,
        field: "Enabled" | "Power",
        value: ioBroker.StateValue,
      ): Promise<void> {
        await applyControlWrite(
          control.context,
          `goodwe.0.Settings.EcoMode.Slot2.${field}`,
          { val: value, ack: false } as ioBroker.State,
        );
      }

      it("writes the whole slot with the one field changed", async () => {
        for (const [field, value, registers] of [
          ["Enabled", false, [0x0200, 0x0500, 0xff9c, 0x007f]],
          ["Enabled", 0, [0x0200, 0x0500, 0xff9c, 0x007f]],
          // Toggles and input fields send these.
          ["Enabled", "0", [0x0200, 0x0500, 0xff9c, 0x007f]],
          ["Enabled", "false", [0x0200, 0x0500, 0xff9c, 0x007f]],
          ["Enabled", " FALSE ", [0x0200, 0x0500, 0xff9c, 0x007f]],
          ["Power", -30, [0x0200, 0x0500, 0xffe2, 0xff7f]],
          ["Power", " -30 ", [0x0200, 0x0500, 0xffe2, 0xff7f]],
          ["Power", 100, [0x0200, 0x0500, 0x0064, 0xff7f]],
          ["Power", -100, [0x0200, 0x0500, 0xff9c, 0xff7f]],
        ] as const) {
          const control = createControlContext(true, {
            stored: slotState(stored),
          });

          await writeField(control, field, value);

          const label = `${field} ${String(value)}`;
          assert.deepEqual(control.probes, [47547], label);
          assert.deepEqual(
            control.multiWrites,
            // -100 is what the slot already holds.
            field === "Power" && value === -100
              ? []
              : [{ start: 47519, values: [...registers] }],
            label,
          );
          assert.deepEqual(control.updated, ["Settings.EcoMode"], label);
        }
      });

      it("switches a slot on with true or 1", async () => {
        for (const value of [true, 1, "1", "true", " True "]) {
          const control = createControlContext(true, {
            stored: slotState({ ...stored, enabled: false }),
          });

          await writeField(control, "Enabled", value);

          assert.deepEqual(
            control.multiWrites,
            [{ start: 47519, values: [0x0200, 0x0500, 0xff9c, 0xff7f] }],
            String(value),
          );
        }
      });

      it("refuses values outside the field and reads the slot back", async () => {
        for (const [field, value] of [
          ["Power", 101],
          ["Power", -101],
          ["Power", 1.5],
          ["Power", "1.5"],
          ["Power", ""],
          ["Power", "-30 %"],
          ["Power", true],
          ["Power", "true"],
          ["Power", null],
          ["Enabled", 2],
          ["Enabled", -1],
          ["Enabled", "2"],
          ["Enabled", ""],
          ["Enabled", "yes"],
          ["Enabled", "on"],
          ["Enabled", "truee"],
          ["Enabled", null],
        ] as const) {
          const control = createControlContext(true, {
            stored: slotState(stored),
          });

          await writeField(control, field, value);

          const label = `${field} ${String(value)}`;
          assert.deepEqual(control.multiWrites, [], label);
          assert.deepEqual(control.writes, [], label);
          assert.deepEqual(control.reads, ["settingsEcoMode"], label);
          assert.deepEqual(control.updated, ["Settings.EcoMode"], label);
        }
      });

      it("refuses to switch on a slot without times", async () => {
        const control = createControlContext(true, {
          stored: slotState({ ...stored, start: "", enabled: false }),
        });

        await writeField(control, "Enabled", true);

        assert.deepEqual(control.multiWrites, []);
        assert.deepEqual(control.updated, ["Settings.EcoMode"]);
      });

      it("writes the newer slot layout on EcoModeV2 firmware", async () => {
        const control = createControlContext(true, {
          probe: "answered",
          stored: (state: string) =>
            state === "Settings.EcoMode.Slot2.Json"
              ? JSON.stringify({
                  ...stored,
                  type: 0,
                  soc: 90,
                  months: 0,
                })
              : null,
        });

        await writeField(control, "Power", -20);

        assert.deepEqual(control.multiWrites, [
          {
            start: 47553,
            values: [0x0200, 0x0500, 0xff7f, 0xffec, 0x005a, 0x0000],
          },
        ]);
        assert.deepEqual(control.reads, [
          "settingsEcoModeV2",
          "settingsEcoModeV2",
        ]);
      });

      it("acknowledges the field and the JSON when the read back fails", async () => {
        const control = createControlContext(true, {
          stored: slotState(stored),
        });
        let reads = 0;

        control.context.inverter.ReadGroup = (groupName: string) => {
          control.reads.push(groupName);
          return Promise.resolve(++reads === 1);
        };

        await writeField(control, "Enabled", false);

        assert.deepEqual(control.acknowledged, [
          {
            id: "Settings.EcoMode.Slot2.Json",
            value: JSON.stringify({ ...stored, enabled: false }),
            ack: true,
          },
          { id: "Settings.EcoMode.Slot2.Enabled", value: 0, ack: true },
        ]);
      });
    });

    describe("on firmware with the newer eco mode registers", () => {
      // Slot 2 as an ARM 29 firmware holds it after SolarGo: eco, on.
      const storedV2 = {
        start: "02:00",
        end: "05:00",
        power: -100,
        days: 127,
        enabled: true,
        type: 0,
        soc: 90,
        months: 0,
      };
      const v2State =
        (slot: Record<string, unknown>) =>
        (state: string): ioBroker.StateValue =>
          state === "Settings.EcoMode.Slot2.Json" ? JSON.stringify(slot) : null;

      it("merges a partial slot and writes all six registers at once", async () => {
        const control = createControlContext(true, {
          probe: "answered",
          stored: v2State(storedV2),
        });

        await writeSlot(control, '{"enabled":false,"power":-20,"soc":80}');

        assert.deepEqual(control.probes, [47547]);
        assert.deepEqual(control.multiWrites, [
          {
            start: 47553,
            values: [0x0200, 0x0500, 0x007f, 0xffec, 0x0050, 0x0000],
          },
        ]);
        // 47515 answers there too, but has no slot type.
        assert.deepEqual(control.reads, [
          "settingsEcoModeV2",
          "settingsEcoModeV2",
        ]);
        assert.deepEqual(control.updated, ["Settings.EcoModeV2"]);
      });

      it("turns a slot that was never set into an eco mode slot", async () => {
        const control = createControlContext(true, {
          probe: "answered",
          stored: v2State({
            start: "18:19",
            end: "18:19",
            power: 100,
            days: 0,
            enabled: false,
            type: 85,
            soc: 100,
            months: 0,
          }),
          readBack: true,
        });

        await writeSlot(
          control,
          '{"start":"01:00","end":"05:00","power":-50,"days":127,"enabled":true,"soc":80}',
        );

        // On/off byte 0xFF: eco mode (type 0), switched on.
        assert.deepEqual(control.multiWrites, [
          {
            start: 47553,
            values: [0x0100, 0x0500, 0xff7f, 0xffce, 0x0050, 0x0000],
          },
        ]);
      });

      it("refuses a slot of another type and reads the newer slots back", async () => {
        for (const type of [1, 3, 6, 128]) {
          const control = createControlContext(true, {
            probe: "answered",
            stored: v2State({ ...storedV2, type }),
          });

          await writeSlot(control, '{"enabled":false}');

          assert.deepEqual(control.multiWrites, [], String(type));
          assert.deepEqual(
            control.reads,
            ["settingsEcoModeV2", "settingsEcoModeV2"],
            String(type),
          );
          assert.deepEqual(
            control.updated,
            ["Settings.EcoModeV2"],
            String(type),
          );
        }
      });

      it("refuses invalid JSON and reads the newer slots back", async () => {
        for (const value of [
          "not json",
          '{"soc":101}',
          '{"soc":-1}',
          '{"months":4096}',
          '{"type":3}',
          '{"type":85}',
          '{"Soc":80}',
          '{"power":101}',
          '{"days":128}',
          '{"start":"24:00"}',
        ]) {
          const control = createControlContext(true, {
            probe: "answered",
            stored: v2State(storedV2),
          });

          await writeSlot(control, value);

          assert.deepEqual(control.multiWrites, [], value);
          // 47515 shows slots that were never set as switched on.
          assert.deepEqual(control.reads, ["settingsEcoModeV2"], value);
          assert.deepEqual(control.updated, ["Settings.EcoModeV2"], value);
        }
      });

      it("skips a slot the inverter already holds", async () => {
        const control = createControlContext(true, {
          probe: "answered",
          stored: v2State(storedV2),
        });

        // The JSON a script read, sent back unchanged.
        await writeSlot(control, JSON.stringify(storedV2));

        assert.deepEqual(control.multiWrites, []);
        assert.deepEqual(control.reads, ["settingsEcoModeV2"]);
        assert.deepEqual(control.updated, ["Settings.EcoModeV2"]);
      });

      it("acknowledges the written slot when the read back fails", async () => {
        const control = createControlContext(true, {
          probe: "answered",
          stored: v2State(storedV2),
        });
        let reads = 0;

        control.context.inverter.ReadGroup = (groupName: string) => {
          control.reads.push(groupName);
          return Promise.resolve(++reads === 1);
        };

        await writeSlot(control, '{"enabled":false}');

        assert.equal(control.multiWrites.length, 1);
        assert.deepEqual(control.acknowledged, [
          {
            id: "Settings.EcoMode.Slot2.Json",
            value: JSON.stringify({ ...storedV2, enabled: false }),
            ack: true,
          },
        ]);
      });
    });

    describe("when the eco mode registers could not be checked", () => {
      it("refuses the slot and reads back the older slots on EcoModeV1 firmware", async () => {
        const control = createControlContext(true, {
          probe: "lost",
          stored: slotState(stored),
        });

        control.context.inverter.ReadGroup = (groupName: string) => {
          control.reads.push(groupName);
          // EcoModeV1 firmware rejects 47547.
          return Promise.resolve(groupName === "settingsEcoMode");
        };

        await writeSlot(control, '{"enabled":false}');

        assert.deepEqual(control.multiWrites, []);
        assert.deepEqual(control.reads, [
          "settingsEcoModeV2",
          "settingsEcoMode",
        ]);
        assert.deepEqual(control.updated, ["Settings.EcoMode"]);
      });

      it("refuses the slot and reads back the newer slots on EcoModeV2 firmware", async () => {
        const control = createControlContext(true, {
          probe: "lost",
          stored: slotState(stored),
        });

        await writeSlot(control, '{"enabled":false}');

        assert.deepEqual(control.multiWrites, []);
        // 47515 would show slots that were never set as switched on.
        assert.deepEqual(control.reads, ["settingsEcoModeV2"]);
        assert.deepEqual(control.updated, ["Settings.EcoModeV2"]);
      });

      it("leaves the states alone when neither read answers", async () => {
        const control = createControlContext(true, {
          probe: "lost",
          readBack: false,
          stored: slotState(stored),
        });

        await writeSlot(control, '{"enabled":false}');

        assert.deepEqual(control.multiWrites, []);
        assert.deepEqual(control.reads, [
          "settingsEcoModeV2",
          "settingsEcoMode",
        ]);
        assert.deepEqual(control.updated, []);
        assert.deepEqual(control.acknowledged, []);
      });
    });

    it("refuses a slot it could not read first", async () => {
      for (const readBack of [false, true]) {
        // true: the read works but leaves no slot behind.
        const control = createControlContext(true, {
          readBack,
          stored: readBack ? () => null : slotState(stored),
        });

        await writeSlot(control, '{"enabled":false}');

        assert.deepEqual(control.multiWrites, [], String(readBack));
        assert.deepEqual(control.acknowledged, [], String(readBack));
      }
    });

    it("takes the times off a slot that is switched off", async () => {
      const control = createControlContext(true, {
        stored: slotState(stored),
      });

      await writeSlot(control, '{"start":"","end":"","enabled":false}');

      assert.deepEqual(control.multiWrites, [
        { start: 47519, values: [0x3000, 0x3000, 0xff9c, 0x007f] },
      ]);
    });

    it("refuses to take the times off a slot that stays on", async () => {
      const control = createControlContext(true, {
        stored: slotState(stored),
      });

      await writeSlot(control, '{"end":""}');

      assert.deepEqual(control.multiWrites, []);
      assert.deepEqual(control.updated, ["Settings.EcoMode"]);
    });

    it("refuses to enable a slot without days", async () => {
      const control = createControlContext(true, {
        stored: slotState({ ...stored, enabled: false }),
      });

      await writeSlot(control, '{"days":0,"enabled":true}');

      assert.deepEqual(control.multiWrites, []);
      assert.deepEqual(control.updated, ["Settings.EcoMode"]);
    });

    it("refuses to enable a slot without times", async () => {
      const control = createControlContext(true, {
        stored: slotState({ ...stored, start: "", end: "", enabled: false }),
      });

      await writeSlot(control, '{"enabled":true}');

      assert.deepEqual(control.multiWrites, []);
      assert.deepEqual(control.updated, ["Settings.EcoMode"]);
    });

    it("skips a slot the inverter already holds", async () => {
      const control = createControlContext(true, {
        stored: slotState(stored),
      });

      await writeSlot(control, '{"start":"02:00","enabled":true}');

      assert.deepEqual(control.multiWrites, []);
      assert.deepEqual(control.updated, ["Settings.EcoMode"]);
    });

    it("acknowledges the whole slot when the read back fails", async () => {
      let reads = 0;
      const control = createControlContext(true, {
        stored: slotState(stored),
      });
      const readGroup = control.context.inverter.ReadGroup;

      // The read before the write works, the read back does not.
      control.context.inverter.ReadGroup = (groupName, options) =>
        reads++ === 0 ? readGroup(groupName, options) : Promise.resolve(false);

      await writeSlot(control, '{"days":62}');

      assert.equal(control.multiWrites[0].values[3], 0xff3e);
      assert.deepEqual(control.acknowledged, [
        {
          id: "Settings.EcoMode.Slot2.Json",
          value:
            '{"start":"02:00","end":"05:00","power":-100,"days":62,"enabled":true}',
          ack: true,
        },
      ]);
    });
  });

  describe("work mode and EMS mode", () => {
    const ems =
      (mode: number, limit: number, workMode = 0) =>
      (state: string): ioBroker.StateValue =>
        (
          ({
            "Settings.EmsMode": mode,
            "Settings.EmsPowerLimit": limit,
            "Settings.WorkMode": workMode,
          }) as Record<string, number>
        )[state] ?? null;

    async function writeWorkMode(
      control: ReturnType<typeof createControlContext>,
      value: number,
    ): Promise<void> {
      await applyControlWrite(control.context, "goodwe.0.Settings.WorkMode", {
        val: value,
        ack: false,
      } as ioBroker.State);
    }

    it("sets the EMS mode to auto in one request before the work mode", async () => {
      const control = createControlContext(true, { stored: ems(4, 500) });

      await writeWorkMode(control, 3);

      assert.deepEqual(control.multiWrites, [{ start: 47511, values: [1, 0] }]);
      assert.deepEqual(control.writes, [{ address: 47000, value: 3 }]);
      assert.deepEqual(
        control.sequence.filter((step) => step.startsWith("write")),
        ["writeMulti", "write"],
      );
    });

    it("leaves an EMS mode alone that is already auto", async () => {
      const control = createControlContext(true, { stored: ems(1, 0) });

      await writeWorkMode(control, 3);

      assert.deepEqual(control.multiWrites, []);
      assert.deepEqual(control.writes, [{ address: 47000, value: 3 }]);
    });

    it("sets auto again when only the power limit is left over", async () => {
      const control = createControlContext(true, { stored: ems(1, 1) });

      await writeWorkMode(control, 0);

      assert.deepEqual(control.multiWrites, [{ start: 47511, values: [1, 0] }]);
    });

    it("sets auto even when the work mode does not change", async () => {
      const control = createControlContext(true, { stored: ems(4, 500, 3) });

      await writeWorkMode(control, 3);

      assert.deepEqual(control.multiWrites, [{ start: 47511, values: [1, 0] }]);
      assert.deepEqual(control.writes, []);
    });

    it("does not switch the work mode when the EMS mode stays manual", async () => {
      const control = createControlContext(true, {
        stored: ems(4, 500),
        writeConfirmed: false,
      });

      await writeWorkMode(control, 3);

      // The single write fallback fails at the EMS mode as well.
      assert.deepEqual(control.writes, [{ address: 47511, value: 1 }]);
      assert.ok(control.reads.includes("settingsWorkMode"));
    });

    it("falls back to single writes when the inverter refuses 0x10", async () => {
      const control = createControlContext(true, {
        stored: ems(4, 500),
        multiWriteConfirmed: false,
      });

      await writeWorkMode(control, 3);

      assert.deepEqual(control.multiWrites, [{ start: 47511, values: [1, 0] }]);
      // Auto first, then the limit, then the work mode.
      assert.deepEqual(control.writes, [
        { address: 47511, value: 1 },
        { address: 47512, value: 0 },
        { address: 47000, value: 3 },
      ]);
    });

    it("writes only the EMS register that differs in the fallback", async () => {
      for (const [mode, limit, expected] of [
        [1, 500, 47512],
        [4, 0, 47511],
      ] as const) {
        const control = createControlContext(true, {
          stored: ems(mode, limit),
          multiWriteConfirmed: false,
        });

        await writeWorkMode(control, 3);

        assert.deepEqual(
          control.writes.map((write) => write.address),
          [expected, 47000],
          `${mode}/${limit}`,
        );
      }
    });

    it("does not fall back once the 0x10 write took the inverter offline", async () => {
      const control = createControlContext(true, { stored: ems(4, 500) });
      const inverter = control.context.inverter;

      // A lost answer takes the connection offline.
      inverter.WriteRegisters = () => {
        inverter.Status = false;
        return Promise.resolve(false);
      };

      await writeWorkMode(control, 3);

      assert.deepEqual(control.writes, []);
    });

    it("writes 47533 = 1 after switching to general", async () => {
      const control = createControlContext(true, { stored: ems(1, 0, 3) });

      await writeWorkMode(control, 0);

      assert.deepEqual(control.writes, [
        { address: 47000, value: 0 },
        { address: 47533, value: 1 },
      ]);
    });

    it("writes 47533 only after a confirmed switch to general", async () => {
      for (const [options, workMode, value] of [
        // Eco needs it not, marcelblijleven/goodwe leaves it out there too.
        [{}, 0, 3],
        // Already general: a script repeating it must not write every cycle.
        [{}, 0, 0],
        // The inverter refused the work mode.
        [{ writeConfirmed: false }, 3, 0],
      ] as const) {
        const control = createControlContext(true, {
          ...options,
          stored: ems(1, 0, workMode),
        });

        await writeWorkMode(control, value);

        assert.ok(
          !control.writes.some((write) => write.address === 47533),
          `${workMode} to ${value}`,
        );
      }
    });

    it("keeps the switch to general when 47533 is refused", async () => {
      const control = createControlContext(true, { stored: ems(1, 0, 3) });
      const inverter = control.context.inverter;

      inverter.WriteRegister = (address: number, value: number) => {
        control.writes.push({ address, value });
        return Promise.resolve(address !== 47533);
      };

      await writeWorkMode(control, 0);

      assert.deepEqual(
        control.writes.map((write) => write.address),
        [47000, 47533],
      );
      // Read back as after every write.
      assert.ok(control.reads.includes("settingsWorkMode"));
    });

    it("refuses a work mode outside general and eco before touching EMS", async () => {
      const control = createControlContext(true, { stored: ems(4, 500) });

      await writeWorkMode(control, 1);

      assert.deepEqual(control.multiWrites, []);
      assert.deepEqual(control.writes, []);
    });
  });

  it("keeps the writable register group enabled while control is on", () => {
    // settingsEcoModeV2 is read only, but shares the eco mode slot states.
    assert.deepEqual(Array.from(writableGroups), [
      "settingsBattery",
      "settingsEms",
      "settingsWorkMode",
      "settingsEcoMode",
      "settingsEcoModeV2",
    ]);

    const manager = new GoodWeStateManager(
      {
        config: {
          ...testConfig,
          enableControl: true,
          pollExtended: false,
          pollSettings: false,
        },
        log: testLogger,
      } as unknown as StateAdapterLike,
      {} as unknown as GoodWeUdp,
    );

    // Without this the poll switches would delete the very objects main.ts
    // subscribes for inverter control.
    assert.equal(manager.IsRegisterGroupEnabled("settingsEms"), true);
    assert.equal(manager.IsRegisterGroupEnabled("settingsBattery"), true);
    assert.equal(manager.IsRegisterGroupEnabled("settingsEcoModeV2"), true);
    assert.equal(manager.IsRegisterGroupEnabled("bmsDetail"), false);
  });
});

describe("eco mode slots", () => {
  // 02:00-05:00, charge with 100 %, on, every day.
  const active = Buffer.from([0x02, 0x00, 0x05, 0x00, 0xff, 0x9c, 0xff, 0x7f]);
  // A slot SolarGo never set (#61): hour 48, power 100, off, no days.
  const unused = Buffer.from([0x30, 0x00, 0x30, 0x00, 0x00, 0x64, 0x00, 0x00]);

  it("decodes and encodes a slot", () => {
    const slot = decodeEcoSlot(active);

    assert.deepEqual(slot, {
      start: "02:00",
      end: "05:00",
      power: -100,
      days: 127,
      enabled: true,
    });
    assert.deepEqual(encodeEcoSlot(slot), [0x0200, 0x0500, 0xff9c, 0xff7f]);

    const empty = decodeEcoSlot(unused);

    assert.deepEqual(empty, {
      start: "",
      end: "",
      power: 100,
      days: 0,
      enabled: false,
    });
    assert.deepEqual(encodeEcoSlot(empty), [0x3000, 0x3000, 0x0064, 0x0000]);
  });

  it("counts every on/off byte but zero as on", () => {
    const odd = Buffer.from(active);

    odd[6] = 0x01;
    assert.equal(decodeEcoSlot(odd).enabled, true);
    odd[6] = 0x00;
    assert.equal(decodeEcoSlot(odd).enabled, false);
  });

  it("accepts partial slot JSON up to its boundaries", () => {
    assert.deepEqual(parseEcoSlotChanges('{"enabled":false}'), {
      changes: { enabled: false },
    });
    assert.deepEqual(parseEcoSlotChanges("{}"), { changes: {} });
    assert.deepEqual(
      parseEcoSlotChanges(
        '{"start":"00:00","end":"23:59","power":-100,"days":0}',
      ),
      { changes: { start: "00:00", end: "23:59", power: -100, days: 0 } },
    );
    assert.deepEqual(parseEcoSlotChanges('{"power":100,"days":127}'), {
      changes: { power: 100, days: 127 },
    });
    // "" takes the time off; checkEcoSlot() decides whether the slot may.
    assert.deepEqual(parseEcoSlotChanges('{"start":"","end":""}'), {
      changes: { start: "", end: "" },
    });
  });

  it("refuses slot JSON it cannot write as it was meant", () => {
    for (const value of [
      null,
      42,
      true,
      "",
      "not json",
      "null",
      "[]",
      '"02:00"',
      '{"Power":-20}',
      '{"soc":100}',
      '{"start":"24:00"}',
      '{"start":"2:00"}',
      '{"start":"12:60"}',
      '{"end":" "}',
      '{"end":null}',
      '{"end":1200}',
      '{"power":101}',
      '{"power":-101}',
      '{"power":1.5}',
      '{"power":"50"}',
      '{"days":128}',
      '{"days":-1}',
      '{"days":3.5}',
      '{"enabled":1}',
      '{"enabled":"true"}',
    ]) {
      assert.ok("error" in parseEcoSlotChanges(value), String(value));
    }
  });

  it("checks the merged slot, including what the inverter holds", () => {
    const slot: EcoSlot = {
      start: "02:00",
      end: "05:00",
      power: -100,
      days: 127,
      enabled: true,
    };

    assert.equal(checkEcoSlot(slot), null);
    // SolarGo leaves unused slots without times; they may stay off.
    assert.equal(
      checkEcoSlot({ ...slot, start: "", end: "", enabled: false }),
      null,
    );
    assert.match(
      checkEcoSlot({ ...slot, start: "" }) ?? "",
      /set before the slot is enabled/,
    );
    assert.match(checkEcoSlot({ ...slot, end: "25:00" }) ?? "", /end time/);
    assert.match(checkEcoSlot({ ...slot, power: 200 }) ?? "", /power/);
    // Some firmware reports every day as 0xFF; writing it back is fine.
    assert.equal(checkEcoSlot({ ...slot, days: 0xff }), null);
    assert.match(checkEcoSlot({ ...slot, days: 200 }) ?? "", /days/);
    // On without a day would never act; off it may keep no day.
    assert.match(checkEcoSlot({ ...slot, days: 0 }) ?? "", /at least one day/);
    assert.equal(checkEcoSlot({ ...slot, days: 1 }), null);
    assert.equal(checkEcoSlot({ ...slot, days: 0, enabled: false }), null);
  });

  it("reads back only the slot JSON it writes itself", () => {
    const slot: EcoSlot = {
      start: "",
      end: "05:00",
      power: -100,
      days: 0,
      enabled: false,
    };

    assert.deepEqual(ecoSlotFromJson(JSON.stringify(slot)), slot);
    for (const value of [
      null,
      42,
      "",
      "not json",
      "null",
      "[]",
      '{"start":"02:00"}',
      JSON.stringify({ ...slot, power: "-100" }),
      JSON.stringify({ ...slot, enabled: 1 }),
    ]) {
      assert.equal(ecoSlotFromJson(value), null, String(value));
    }
  });

  // Read from a GW10K-ET with ARM 29 (47547-47570): slot 1 an eco slot that is
  // off, slots 2-4 never set.
  const v2Off = Buffer.from("000000000000000000640000", "hex");
  const v2NotSet = Buffer.from("121312135500006400640000", "hex");

  it("decodes the newer slots as an ARM 29 firmware holds them", () => {
    assert.deepEqual(decodeEcoSlotV2(v2Off), {
      start: "00:00",
      end: "00:00",
      power: 0,
      days: 0,
      enabled: false,
      type: 0,
      soc: 100,
      months: 0,
    });
    // The V1 decoder read the same 0x55 in 47515 as switched on.
    assert.deepEqual(decodeEcoSlotV2(v2NotSet), {
      start: "18:19",
      end: "18:19",
      power: 100,
      days: 0,
      enabled: false,
      type: 85,
      soc: 100,
      months: 0,
    });

    // marcelblijleven/goodwe encode_charge(): 00:00-23:59, on, every day,
    // charge with 50 % up to 80 % SoC, every month.
    assert.deepEqual(
      decodeEcoSlotV2(Buffer.from("0000173bff7fffce00500fff", "hex")),
      {
        start: "00:00",
        end: "23:59",
        power: -50,
        days: 127,
        enabled: true,
        type: 0,
        soc: 80,
        months: 0x0fff,
      },
    );
  });

  it("decodes the slot type from the on/off byte up to its boundaries", () => {
    // Off: the type itself, 0 to 9.
    assert.equal(decodeSlotType(0x00), 0);
    assert.equal(decodeSlotType(0x03), 3);
    assert.equal(decodeSlotType(0x09), 9);
    // On: -1 - type, -1 to -9.
    assert.equal(decodeSlotType(0xff), 0);
    assert.equal(decodeSlotType(0xfc), 3);
    assert.equal(decodeSlotType(0xf7), 8);
    assert.equal(decodeSlotType(0x55), 85);
    // Unknown bytes stay as they are and collide with no known type.
    for (const byte of [0x0a, 0x54, 0x56, 0x7f, 0x80, 0xf6]) {
      assert.equal(decodeSlotType(byte), byte, String(byte));
    }

    const slot = Buffer.from(v2Off);

    for (const [byte, enabled] of [
      [0xff, true],
      [0xf7, true],
      [0xf6, false],
      [0x00, false],
      [0x55, false],
      [0x80, false],
    ] as const) {
      slot[4] = byte;
      assert.equal(decodeEcoSlotV2(slot).enabled, enabled, String(byte));
    }
  });

  it("encodes a newer slot back into the registers it came from", () => {
    const charge = Buffer.from("0000173bff7fffce00500fff", "hex");

    for (const bytes of [v2Off, v2NotSet, charge]) {
      const registers = Array.from({ length: 6 }, (_, index) =>
        bytes.readUInt16BE(index * 2),
      );

      assert.deepEqual(
        encodeEcoSlotV2(decodeEcoSlotV2(bytes)),
        registers,
        bytes.toString("hex"),
      );
    }
  });

  it("accepts the fields of the newer slots up to their boundaries", () => {
    assert.deepEqual(
      parseEcoSlotChanges('{"soc":0,"months":0,"type":0}', true),
      { changes: { soc: 0, months: 0, type: 0 } },
    );
    assert.deepEqual(parseEcoSlotChanges('{"soc":100,"months":4095}', true), {
      changes: { soc: 100, months: 4095 },
    });
    // The fields both layouts share keep their limits on the newer one.
    assert.deepEqual(
      parseEcoSlotChanges('{"power":-100,"days":0,"start":""}', true),
      { changes: { power: -100, days: 0, start: "" } },
    );
    assert.deepEqual(
      parseEcoSlotChanges('{"power":100,"days":127,"end":"23:59"}', true),
      { changes: { power: 100, days: 127, end: "23:59" } },
    );

    for (const value of [
      '{"power":101}',
      '{"power":-101}',
      '{"power":1.5}',
      '{"days":128}',
      '{"days":-1}',
      '{"start":"24:00"}',
      '{"end":"5:00"}',
    ]) {
      assert.ok("error" in parseEcoSlotChanges(value, true), value);
    }

    for (const value of [
      '{"soc":101}',
      '{"soc":-1}',
      '{"soc":50.5}',
      '{"soc":"80"}',
      '{"months":4096}',
      '{"months":-1}',
      '{"months":1.5}',
      '{"type":1}',
      '{"type":85}',
      '{"type":"0"}',
      '{"Soc":80}',
    ]) {
      assert.ok("error" in parseEcoSlotChanges(value, true), value);
    }
    // The older layout has no such fields.
    for (const value of ['{"soc":80}', '{"months":0}', '{"type":0}']) {
      assert.ok("error" in parseEcoSlotChanges(value), value);
    }
  });

  it("writes only eco mode slots and slots that were never set", () => {
    const eco = JSON.stringify(decodeEcoSlotV2(v2Off));

    const written = mergeEcoSlot(eco, { enabled: true, days: 127 }, true);

    assert.deepEqual(written, {
      values: [0x0000, 0x0000, 0xff7f, 0x0000, 0x0064, 0x0000],
      unchanged: false,
      shown:
        '{"start":"00:00","end":"00:00","power":0,"days":127,"enabled":true,"type":0,"soc":100,"months":0}',
    });
    assert.deepEqual(mergeEcoSlot(eco, {}, true), {
      values: [0x0000, 0x0000, 0x0000, 0x0000, 0x0064, 0x0000],
      unchanged: true,
      shown: eco,
    });

    // A slot that was never set becomes an eco mode slot, even unchanged.
    const notSetJson = JSON.stringify(decodeEcoSlotV2(v2NotSet));
    const notSet = mergeEcoSlot(notSetJson, {}, true);

    assert.ok("values" in notSet && !notSet.unchanged);
    assert.equal("values" in notSet && notSet.values[2], 0x0000);

    // The registers the live test on ARM 29 read back after these writes.
    for (const [changes, registers] of [
      [{ enabled: false }, [0x1213, 0x1213, 0x0000, 0x0064, 0x0064, 0x0000]],
      // Hour 48 marks a slot without time, as marcelblijleven encodes it.
      [
        { start: "", end: "" },
        [0x3000, 0x3000, 0x0000, 0x0064, 0x0064, 0x0000],
      ],
    ] as const) {
      const merged = mergeEcoSlot(notSetJson, changes, true);

      assert.deepEqual(
        "values" in merged && merged.values,
        registers,
        JSON.stringify(changes),
      );
    }

    for (const type of [1, 2, 3, 4, 5, 6, 9, 128]) {
      const slot = { ...decodeEcoSlotV2(v2Off), type };

      assert.match(
        (mergeEcoSlot(JSON.stringify(slot), {}, true) as { error: string })
          .error,
        /only eco mode slots/,
        String(type),
      );
    }

    // Broken stored values and a slot that could not be read are not merged.
    assert.match(
      (
        mergeEcoSlot(
          JSON.stringify({ ...decodeEcoSlotV2(v2Off), soc: 200 }),
          {},
          true,
        ) as { error: string }
      ).error,
      /soc/,
    );
    assert.match(
      (
        mergeEcoSlot(
          JSON.stringify({ ...decodeEcoSlotV2(v2Off), months: 0xffff }),
          {},
          true,
        ) as { error: string }
      ).error,
      /months/,
    );
    // V1 JSON lacks type, soc and months.
    assert.deepEqual(
      mergeEcoSlot(
        '{"start":"","end":"","power":100,"days":0,"enabled":false}',
        {},
        true,
      ),
      { error: "could not read the slot first" },
    );
    assert.deepEqual(mergeEcoSlot(null, {}, true), {
      error: "could not read the slot first",
    });
    // Enabled without a day still never acts.
    assert.match(
      (mergeEcoSlot(eco, { enabled: true }, true) as { error: string }).error,
      /at least one day/,
    );
    // Neither does a slot without times, on either end.
    for (const changes of [
      { start: "", end: "", days: 127, enabled: true },
      { start: "", days: 127, enabled: true },
      { end: "", days: 127, enabled: true },
    ]) {
      assert.match(
        (mergeEcoSlot(eco, changes, true) as { error: string }).error,
        /start and end have to be set/,
        JSON.stringify(changes),
      );
    }
  });

  it("writes six registers in one request", async function () {
    this.timeout(10000);

    const requests: Buffer[] = [];
    const inverter = createInverter(
      new RecordingSocket(requests, () => buildWriteResponse(47553, 6, 0x10)),
    );

    assert.equal(
      await inverter.WriteRegisters(
        47553,
        [0x0100, 0x0500, 0xff7f, 0xffce, 0x0050, 0x0000],
      ),
      true,
    );
    assert.deepEqual(
      Array.from(requests[0].subarray(0, 7)),
      [0xf7, 0x10, 0xb9, 0xc1, 0x00, 0x06, 0x0c],
    );
    assert.equal(requests[0].length, 7 + 12 + 2);
  });

  it("reads the newer slots into the same states as the older ones", async () => {
    const socket = new FakeSocket(() =>
      buildRegisterResponse(registerGroups.settingsEcoModeV2, (response) => {
        v2Off.copy(response, 5);
        v2NotSet.copy(response, 5 + 12);
        Buffer.from("0000173bff7fffce00500fff", "hex").copy(response, 5 + 24);
        v2NotSet.copy(response, 5 + 36);
      }),
    );
    const inverter = createInverter(socket);

    assert.equal(await inverter.ReadGroup("settingsEcoModeV2"), true);

    const slots = (inverter.Settings.EcoMode ?? {}) as Record<
      string,
      Record<string, unknown>
    >;

    assert.deepEqual(slots.Slot3, {
      Start: "00:00",
      End: "23:59",
      Type: 0,
      Enabled: 1,
      Days: 127,
      Power: -50,
      Soc: 80,
      Months: 4095,
      Json: '{"start":"00:00","end":"23:59","power":-50,"days":127,"enabled":true,"type":0,"soc":80,"months":4095}',
    });
    assert.equal(slots.Slot2.Type, 85);
    assert.equal(slots.Slot2.Enabled, 0);
    assert.equal(slots.Slot4.Start, "18:19");
    assert.equal(optionalGroupConfigs.settingsEcoModeV2, "pollSettings");

    // Same state ids, so scripts do not depend on the firmware; as on V1 the
    // JSON, Enabled and Power states are writable.
    const v1States = registerGroups.settingsEcoMode.entries.map(
      (item) => item.state,
    );

    for (const group of [
      registerGroups.settingsEcoMode,
      registerGroups.settingsEcoModeV2,
    ]) {
      for (const item of group.entries) {
        assert.match(item.state, /^Settings\.EcoMode\.Slot[1-4]\./);
        assert.equal(
          item.writable !== undefined,
          /\.(Json|Enabled|Power)$/.test(item.state),
          item.state,
        );
      }
    }
    for (const state of v1States) {
      assert.ok(
        registerGroups.settingsEcoModeV2.entries.some(
          (item) => item.state === state,
        ),
        state,
      );
    }
  });

  it("reads the slots into fields and JSON", async () => {
    const socket = new FakeSocket(() =>
      buildRegisterResponse(registerGroups.settingsEcoMode, (response) => {
        active.copy(response, 5);
        unused.copy(response, 5 + 8);
      }),
    );
    const inverter = createInverter(socket);

    assert.equal(await inverter.ReadGroup("settingsEcoMode"), true);

    const slots = (inverter.Settings.EcoMode ?? {}) as Record<
      string,
      Record<string, unknown>
    >;

    assert.deepEqual(slots.Slot1, {
      Start: "02:00",
      End: "05:00",
      Power: -100,
      Days: 127,
      Enabled: 1,
      Json: '{"start":"02:00","end":"05:00","power":-100,"days":127,"enabled":true}',
    });
    assert.equal(slots.Slot2.Start, "");
    assert.equal(slots.Slot2.Enabled, 0);
    assert.equal(optionalGroupConfigs.settingsEcoMode, "pollSettings");
  });

  it("writes several registers in one request and checks the echo", async function () {
    this.timeout(10000);

    const requests: Buffer[] = [];
    const socket = new RecordingSocket(requests, () =>
      buildWriteResponse(47519, 4, 0x10),
    );
    const inverter = createInverter(socket);

    assert.equal(
      await inverter.WriteRegisters(47519, [0x0200, 0x0500, 0xffec, 0xff7f]),
      true,
    );

    const request = requests[0];
    const crc = calculateCrc16(request, 0, 15);

    assert.deepEqual(
      Array.from(request.subarray(0, 15)),
      [
        0xf7, 0x10, 0xb9, 0x9f, 0x00, 0x04, 0x08, 0x02, 0x00, 0x05, 0x00, 0xff,
        0xec, 0xff, 0x7f,
      ],
    );
    assert.equal(request.length, 17);
    assert.equal(request[15], crc >> 8);
    assert.equal(request[16], crc & 0xff);

    // An echo with another register count belongs to another request.
    const sockets: ScriptedSocket[] = [];
    const other = createInverterWithSockets(() => {
      const scripted = new ScriptedSocket(
        sockets.length === 0
          ? [buildIdInfoResponse(), buildWriteResponse(47519, 3, 0x10)]
          : [null],
      );

      sockets.push(scripted);

      return scripted;
    });

    assert.equal(
      await other.Connect("192.168.178.42", 8899, {
        timeoutMs: 1000,
        retries: 0,
      }),
      true,
    );
    assert.equal(await other.WriteRegisters(47519, [0, 0, 0, 0]), false);
  });

  it("refuses register values that do not fit into a frame", async () => {
    const requests: Buffer[] = [];
    const inverter = createInverter(
      new RecordingSocket(requests, () => buildWriteResponse(47519, 1, 0x10)),
    );

    for (const values of [[], [0x10000], [-1], [1.5], new Array(7).fill(0)]) {
      assert.equal(
        await inverter.WriteRegisters(47519, values as number[]),
        false,
      );
    }
    assert.equal(requests.length, 0);
  });

  it("tells a rejected probe from an answered one", async function () {
    this.timeout(10000);

    const rejected = createInverter(
      new RecordingSocket([], () => buildExceptionResponse(0x03, 2)),
    );

    assert.equal(await rejected.ProbeRegisters(47547, 6), "rejected");

    const answered = createInverter(
      new RecordingSocket([], () =>
        buildRegisterResponse(
          { ...registerGroups.settingsEcoMode, start: 47547, count: 6 },
          () => undefined,
        ),
      ),
    );

    assert.equal(await answered.ProbeRegisters(47547, 6), "answered");
  });

  it("stays online when a probe gets no answer", async function () {
    this.timeout(10000);

    const inverter = createInverter(
      new ScriptedSocket([buildIdInfoResponse(), null]),
    );

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, {
        timeoutMs: 1000,
        retries: 0,
      }),
      true,
    );
    assert.equal(await inverter.ProbeRegisters(47547, 6), "lost");
    // Like an optional group read: the next poll decides about the connection.
    assert.equal(inverter.Status, true);
  });
});

describe("Modbus exceptions", () => {
  it("fails a rejected write at once instead of retrying into timeouts", async function () {
    this.timeout(10000);

    const socket = new ScriptedSocket([
      buildIdInfoResponse(),
      buildExceptionResponse(0x06, 2),
    ]);
    const inverter = createInverter(socket);

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, {
        timeoutMs: 1000,
        retries: 5,
      }),
      true,
    );

    const started = Date.now();

    assert.equal(await inverter.WriteRegister(47511, 4), false);
    assert.ok(
      Date.now() - started < 1000,
      "a rejected write must not wait out six timeouts",
    );
    // An answered request proves the inverter is reachable, so the adapter must
    // not drop to offline just because it declined this register.
    assert.equal(inverter.Status, true);
  });

  it("keeps the repeated rejection away from the next request", async function () {
    this.timeout(10000);

    // Seen live on a GW10K-ET: the dongle answers a rejected register twice,
    // 240 to 280 ms apart, and answers the next request only after that. Sent
    // at once, the next request took the second rejection as its own.
    let sent = 0;
    const socket = new EventEmitter() as EventEmitter & {
      send: FakeSocket["send"];
      close: () => void;
    };
    socket.close = noop;
    socket.send = (_buffer, _offset, _length, _port, _ip, callback) => {
      sent++;
      callback(undefined);
      const emitAfter = (ms: number, frame: Buffer): void => {
        setTimeout(() => socket.emit("message", frame), ms);
      };

      if (sent === 1) {
        emitAfter(1, buildIdInfoResponse());
      } else if (sent === 2) {
        emitAfter(5, buildExceptionResponse(0x03, 2));
        emitAfter(280, buildExceptionResponse(0x03, 2));
      } else {
        emitAfter(
          sent === 3 ? 300 : 5,
          buildRegisterResponse(registerGroups.bmsInfo, (response) => {
            response.writeUInt16BE(77, 5 + (37007 - 37002) * 2);
          }),
        );
      }
    };
    const inverter = createInverter(socket);

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, { retries: 0 }),
      true,
    );
    assert.equal(
      await inverter.ReadGroup("powerLimit", { optional: true }),
      false,
    );
    assert.equal(await inverter.ReadGroup("bmsInfo"), true);
    assert.equal(inverter.BmsInfo.SOC, 77);
  });

  it("reports the exception code instead of a timeout", async () => {
    const messages: string[] = [];
    const socket = new ScriptedSocket([
      buildIdInfoResponse(),
      buildExceptionResponse(0x03, 2),
    ]);
    const { GoodWeUdp } = proxyquire("../src/GoodWe/GoodWe", {
      "node:dgram": { createSocket: () => socket },
    }) as { GoodWeUdp: new (logHost: { log: ioBroker.Logger }) => GoodWeUdp };
    const inverter = new GoodWeUdp({
      log: {
        ...testLogger,
        warn: (message: string) => messages.push(message),
      },
    });

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, { retries: 3 }),
      true,
    );
    assert.equal(await inverter.ReadGroup("powerLimit"), false);
    assert.match(messages[0], /Modbus exception 2 \(illegal data address\)/);
  });
});

describe("request serialization", () => {
  it("sends the next request only after the running one is answered", async () => {
    const inFlight: number[] = [];
    let concurrent = 0;
    const socket = new (class extends EventEmitter {
      send(
        _buffer: Uint8Array,
        _offset: number,
        _length: number,
        _port: number,
        _ip: string,
        callback: (error?: Error) => void,
      ): void {
        concurrent++;
        inFlight.push(concurrent);
        callback(undefined);
        setTimeout(() => {
          concurrent--;
          this.emit(
            "message",
            buildRegisterResponse(registerGroups.settingsEms, () => {}),
          );
        }, 5);
      }

      close(): void {}
    })();
    const inverter = createInverter(socket);

    await Promise.all([
      inverter.ReadGroup("settingsEms"),
      inverter.ReadGroup("settingsEms"),
      inverter.ReadGroup("settingsEms"),
    ]);

    assert.deepEqual(inFlight, [1, 1, 1]);
  });
});

describe("runtime config normalization", () => {
  it("keeps UDP unless the transport is set to tcp", () => {
    assert.equal(normalizeTransport("tcp"), "tcp");
    assert.equal(normalizeTransport(" TCP "), "tcp");
    assert.equal(normalizeTransport("udp"), "udp");
    // Configs from before the option and hand edits must stay on UDP.
    assert.equal(normalizeTransport(undefined), "udp");
    assert.equal(normalizeTransport(""), "udp");
    assert.equal(normalizeTransport("modbus"), "udp");
    assert.equal(normalizeTransport(502), "udp");
  });

  it("normalizes boolean options from booleans, strings and numbers", () => {
    assert.equal(normalizeBoolean(true, false), true);
    assert.equal(normalizeBoolean(false, true), false);
    assert.equal(normalizeBoolean("true", false), true);
    assert.equal(normalizeBoolean("FALSE", true), false);
    assert.equal(normalizeBoolean("1", false), true);
    assert.equal(normalizeBoolean("0", true), false);
    assert.equal(normalizeBoolean("", true), false);
    assert.equal(normalizeBoolean(1, false), true);
    assert.equal(normalizeBoolean(0, true), false);
  });

  it("falls back to the io-package default for missing and invalid values", () => {
    assert.equal(normalizeBoolean(undefined, true), true);
    assert.equal(normalizeBoolean(null, false), false);
    assert.equal(normalizeBoolean("maybe", true), true);
    assert.equal(normalizeBoolean({}, false), false);
  });

  it("normalizes a stored native config in place", () => {
    const config: Record<string, unknown> = {
      pollExtended: "false",
      pollSimccid: "true",
      pollBmsDetail: 1,
    };

    normalizeBooleanConfig(config);

    assert.equal(config.pollExtended, false);
    assert.equal(config.pollSimccid, true);
    assert.equal(config.pollBmsDetail, true);
    assert.equal(config.pollFlashInfo, true);
    assert.equal(config.pollPowerLimit, false);
  });

  it("covers every optional register group switch", () => {
    for (const configKey of Object.values(optionalGroupConfigs)) {
      assert.equal(configKey in booleanDefaults, true, configKey);
    }
  });

  it("keeps optional groups enabled for string typed switches", () => {
    const manager = (config: Record<string, unknown>): GoodWeStateManager =>
      new GoodWeStateManager(
        {
          config: config as unknown as ioBroker.AdapterConfig,
          log: testLogger,
          setObjectNotExistsAsync: () => Promise.resolve(undefined),
          extendObjectAsync: () => Promise.resolve(undefined),
          getObjectAsync: () => Promise.resolve(undefined),
          delObjectAsync: () => Promise.resolve(undefined),
          setStateChangedAsync: () => Promise.resolve(undefined),
        },
        {} as unknown as GoodWeUdp,
      );

    assert.equal(
      manager({ ...testConfig, pollFlashInfo: "true" }).IsRegisterGroupEnabled(
        "flashInfo",
      ),
      true,
    );
    assert.equal(
      manager({ ...testConfig, pollFlashInfo: "false" }).IsRegisterGroupEnabled(
        "flashInfo",
      ),
      false,
    );
    assert.equal(
      manager({
        ...testConfig,
        pollExtended: "false",
        pollFlashInfo: true,
      }).IsRegisterGroupEnabled("flashInfo"),
      false,
    );
  });
});

describe("unload safety", () => {
  it("stops writing states once the adapter unloaded", async () => {
    const writes: StateWrite[] = [];
    const manager = new GoodWeStateManager(
      {
        config: testConfig,
        log: testLogger,
        setObjectNotExistsAsync: () => Promise.resolve(undefined),
        extendObjectAsync: () => Promise.resolve(undefined),
        getObjectAsync: () => Promise.resolve(undefined),
        delObjectAsync: () => Promise.resolve(undefined),
        setStateChangedAsync: (
          id: string,
          value: ioBroker.StateValue,
          ack: boolean,
        ) => {
          writes.push({ id, value, ack });
          return Promise.resolve(undefined);
        },
      },
      {} as unknown as GoodWeUdp,
    );

    await manager.SetConnection(true);
    manager.Stop();
    await manager.SetConnection(false);

    assert.deepEqual(writes, [
      { id: "info.connection", value: true, ack: true },
    ]);
  });
});

describe("reconnect backoff", () => {
  it("stops hammering the inverter while it stays offline", async () => {
    let idInfoCalls = 0;
    const inverter = {
      Status: false,
      ReadIdInfo: () => {
        idInfoCalls++;
        return Promise.resolve(false);
      },
    } as unknown as GoodWeUdp;
    const states = {
      SetConnection: () => Promise.resolve(undefined),
    } as unknown as GoodWeStateManager;
    const scheduler = new GoodWePollScheduler(
      {
        config: testConfig,
        log: testLogger,
        setTimeout: () => 1 as ioBroker.Timeout,
        clearTimeout: noop,
      },
      inverter,
      states,
      1000,
    );

    for (let tick = 0; tick < 8; tick++) {
      await scheduler.Poll();
    }

    assert.equal(idInfoCalls, 3);
  });
});

describe("UDP frame safety", () => {
  it("decodes unsigned 32 bit registers above 2^31", async () => {
    const socket = new FakeSocket(() => {
      return buildRegisterResponse(registerGroups.runningData, (response) => {
        response.writeUInt32BE(0xffffffff, 5 + (35220 - 35100) * 2);
      });
    });
    const inverter = createInverter(socket);

    assert.equal(await inverter.ReadGroup("runningData"), true);
    assert.equal(inverter.RunningData.DiagStatusL, 4294967295);
  });

  it("discards a late answer that matches the next request", async function () {
    this.timeout(10000);

    const staleFrame = buildRegisterResponse(
      registerGroups.flashInfo,
      (response) => {
        response.writeUInt16BE(0x1234, 5);
      },
    );
    const sockets: ScriptedSocket[] = [];
    const inverter = createInverterWithSockets(() => {
      const socket = new ScriptedSocket(
        sockets.length === 0 ? [buildIdInfoResponse(), null] : [null],
      );

      sockets.push(socket);

      return socket;
    });

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, {
        timeoutMs: 1000,
        retries: 0,
      }),
      true,
    );
    // flashInfo stays unanswered and times out, which rebinds the socket.
    assert.equal(
      await inverter.ReadGroup("flashInfo", { optional: true }),
      false,
    );
    assert.equal(sockets.length, 2);

    // The inverter answers the abandoned request after the rebind. powerLimit
    // reads the same number of registers, so that answer would match its
    // matcher - it must not reach the new socket.
    sockets[0].emit("message", staleFrame);

    assert.equal(
      await inverter.ReadGroup("powerLimit", { optional: true }),
      false,
    );
    assert.deepEqual(inverter.PowerLimit, {});
  });

  it("recovers when the timed out answer never arrives", async function () {
    this.timeout(10000);

    const socket = new ScriptedSocket([
      buildIdInfoResponse(),
      // The answer to the first register read is lost on the network.
      null,
      buildRegisterResponse(registerGroups.runningData, () => {}),
    ]);
    const inverter = createInverter(socket);

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, {
        timeoutMs: 1000,
        retries: 0,
      }),
      true,
    );
    assert.equal(await inverter.ReadGroup("runningData"), false);
    // The lost frame never shows up, so the next answer has to be accepted
    // instead of being dropped as the late one forever.
    assert.equal(await inverter.ReadGroup("runningData"), true);
  });

  it("reads an optional group again at once when its backoff is off", async function () {
    this.timeout(10000);

    const socket = new ScriptedSocket([
      buildIdInfoResponse(),
      null,
      buildRegisterResponse(registerGroups.settingsEms, () => {}),
    ]);
    const inverter = createInverter(socket);
    const options = { optional: true, backoff: false };

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, {
        timeoutMs: 1000,
        retries: 0,
      }),
      true,
    );
    assert.equal(await inverter.ReadGroup("settingsEms", options), false);
    assert.equal(await inverter.ReadGroup("settingsEms", options), true);
  });

  it("pauses an optional group after a failed read", async function () {
    this.timeout(10000);

    const socket = new ScriptedSocket([
      buildIdInfoResponse(),
      null,
      buildRegisterResponse(registerGroups.flashInfo, () => {}),
    ]);
    const inverter = createInverter(socket);
    let sent = 0;
    const send = socket.send.bind(socket);

    socket.send = (...args: Parameters<ScriptedSocket["send"]>) => {
      sent++;
      send(...args);
    };

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, {
        timeoutMs: 1000,
        retries: 0,
      }),
      true,
    );
    assert.equal(
      await inverter.ReadGroup("flashInfo", { optional: true }),
      false,
    );
    assert.equal(sent, 2);
    // Paused for an hour: no request, although the inverter would answer now.
    assert.equal(
      await inverter.ReadGroup("flashInfo", { optional: true }),
      false,
    );
    assert.equal(sent, 2);
    // The connection stays online, only the group sleeps.
    assert.equal(inverter.Status, true);
    assert.equal(await inverter.ReadGroup("flashInfo"), true);
  });

  it("warns once when the inverter stops answering", async function () {
    this.timeout(10000);

    const warnings: string[] = [];
    const socket = new ScriptedSocket([buildIdInfoResponse(), null]);
    const { GoodWeUdp } = proxyquire("../src/GoodWe/GoodWe", {
      "node:dgram": { createSocket: () => socket },
    }) as { GoodWeUdp: new (logHost: { log: ioBroker.Logger }) => GoodWeUdp };
    const inverter = new GoodWeUdp({
      log: {
        ...testLogger,
        warn: (message: string) => warnings.push(message),
      },
    });

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, {
        timeoutMs: 1000,
        retries: 0,
      }),
      true,
    );
    assert.equal(await inverter.ReadIdInfo(), false);
    assert.equal(await inverter.ReadIdInfo(), false);

    // The scheduler keeps probing while the inverter is gone; only the
    // transition is worth a warning.
    assert.deepEqual(warnings, [
      "ReadIdInfo: ReadIdInfo timed out after 1000 ms",
    ]);
  });

  it("reads a paused optional group again after a reconnect", async function () {
    this.timeout(10000);

    const socket = new ScriptedSocket([
      buildIdInfoResponse(),
      // The inverter drops off the network: the optional read pauses its group,
      // the live read takes the connection down.
      null,
      null,
      buildIdInfoResponse(),
      buildRegisterResponse(registerGroups.settingsBattery, () => {}),
    ]);
    const inverter = createInverter(socket);
    const options = { optional: true };

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, {
        timeoutMs: 1000,
        retries: 0,
      }),
      true,
    );
    assert.equal(await inverter.ReadGroup("settingsBattery", options), false);
    assert.equal(await inverter.ReadGroup("runningData"), false);
    assert.equal(inverter.Status, false);
    assert.equal(await inverter.ReadIdInfo(), true);
    // The group only failed because the inverter was gone, so it must not stay
    // paused for an hour.
    assert.equal(await inverter.ReadGroup("settingsBattery", options), true);
  });

  it("stays online while a retry recovers a lost answer", async function () {
    this.timeout(10000);

    const socket = new ScriptedSocket([
      buildIdInfoResponse(),
      null,
      buildRegisterResponse(registerGroups.runningData, () => {}),
    ]);
    const inverter = createInverter(socket);
    const statusAtSend: boolean[] = [];
    const send = socket.send.bind(socket);

    socket.send = (...args: Parameters<ScriptedSocket["send"]>) => {
      statusAtSend.push(inverter.Status);
      send(...args);
    };

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, {
        timeoutMs: 1000,
        retries: 1,
      }),
      true,
    );
    assert.equal(await inverter.ReadGroup("runningData"), true);
    // Connect, first attempt, retry. A control write arriving during the retry
    // reads this status and would be refused as offline.
    assert.deepEqual(statusAtSend, [false, true, true]);
  });

  it("stays quiet about requests the unload cut off", async () => {
    const warnings: string[] = [];
    const socket = new ScriptedSocket([buildIdInfoResponse(), null]);
    const { GoodWeUdp } = proxyquire("../src/GoodWe/GoodWe", {
      "node:dgram": { createSocket: () => socket },
    }) as { GoodWeUdp: new (logHost: { log: ioBroker.Logger }) => GoodWeUdp };
    const inverter = new GoodWeUdp({
      log: {
        ...testLogger,
        warn: (message: string) => warnings.push(message),
      },
    });

    assert.equal(
      await inverter.Connect("192.168.178.42", 8899, {
        timeoutMs: 1000,
        retries: 2,
      }),
      true,
    );

    const write = inverter.WriteRegister(47511, 4);
    const read = inverter.ReadGroup("runningData");

    await new Promise((resolve) => setImmediate(resolve));
    inverter.destructor();

    assert.equal(await write, false);
    assert.equal(await read, false);
    assert.equal(inverter.Closed, true);
    // The adapter is shutting down; a warning here only reads like a fault.
    assert.deepEqual(warnings, []);
  });

  it("logs an unmatched frame when the logger appears after construction", () => {
    const socket = new EventEmitter();
    const { GoodWeUdp } = proxyquire("../src/GoodWe/GoodWe", {
      "node:dgram": { createSocket: () => socket },
    }) as { GoodWeUdp: new (logHost: { log: ioBroker.Logger }) => GoodWeUdp };
    // The adapter assigns its logger asynchronously after the constructor ran.
    const logHost = {} as { log: ioBroker.Logger };

    new GoodWeUdp(logHost);
    logHost.log = testLogger;

    assert.doesNotThrow(() => socket.emit("message", Buffer.alloc(8)));
  });
});

describe("BMS status high words", () => {
  it("keeps the reserved high words out of the decoded alarm text", () => {
    const states = getDecodedBmsStatuses(
      {
        ErrorCode: 0b11,
        // Bit 16~31 of both codes are reserved in GoodWe API v1.7
        // (tables 8-7 and 8-8), so a set high word must not change the text.
        ErrorCodeH: 0xffff,
        WarningCodeL: 0b1,
        WarningCodeH: 0xffff,
        DRMStatus: 0,
      },
      true,
    );

    assert.equal(
      states.find((state) => state.id === "BMSInfo.ErrorCodeActive")?.value,
      "Charging over-voltage2, Discharging under-voltage2",
    );
    assert.equal(
      states.find((state) => state.id === "BMSInfo.WarningCodeActive")?.value,
      "Charging over-voltage1",
    );
  });
});

describe("Modbus TCP transport", () => {
  const servers: FakeModbusTcpServer[] = [];
  const tcp = { timeoutMs: 1000, transport: "tcp" as const };

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  async function startServer(
    answer: (request: Buffer, socket: net.Socket) => void,
  ): Promise<FakeModbusTcpServer> {
    const server = await FakeModbusTcpServer.start(answer);

    servers.push(server);

    return server;
  }

  it("reads register groups as Modbus TCP requests", async function () {
    this.timeout(10000);

    const server = await startServer((request, socket) => {
      socket.write(
        request.readUInt16BE(8) === 35000
          ? toModbusTcpAnswer(request, buildReadAnswer(1))
          : toModbusTcpAnswer(
              request,
              buildRegisterResponse(registerGroups.runningData, (response) => {
                response.writeInt16BE(-230, 5 + (35140 - 35100) * 2);
                response.writeUInt16BE(2315, 5 + (35121 - 35100) * 2);
              }),
            ),
      );
    });
    const inverter = createTcpInverter();

    assert.equal(
      await inverter.Connect("127.0.0.1", server.port, { ...tcp, retries: 0 }),
      true,
    );
    assert.equal(await inverter.ReadGroup("runningData"), true);
    assert.equal(inverter.RunningData.AcActivePower, -230);
    assert.equal(inverter.RunningData.GridL1.Voltage, 231.5);
    inverter.destructor();

    // MBAP header with a counting transaction id, protocol 0 and the length of
    // unit id plus PDU, then the RTU frame without its CRC.
    assert.equal(
      server.requests[0].toString("hex"),
      "000100000006f70388b80001",
    );
    assert.equal(server.requests[1].readUInt16BE(0), 2);
    assert.equal(server.requests[1].readUInt16BE(8), 35100);
    assert.equal(
      server.requests[1].readUInt16BE(10),
      registerGroups.runningData.count,
    );
    assert.equal(server.connections, 1);
  });

  it("joins an answer split across segments and skips a stale one", async function () {
    this.timeout(10000);

    const server = await startServer((request, socket) => {
      const answer = toModbusTcpAnswer(request, buildReadAnswer(1));
      // A rejection: taken for the answer, it would fail the request.
      const stale = toModbusTcpAnswer(request, buildExceptionResponse(0x03, 2));

      stale.writeUInt16BE(request.readUInt16BE(0) - 1, 0);
      socket.write(Buffer.concat([stale, answer.subarray(0, 4)]));
      globalThis.setTimeout(() => socket.write(answer.subarray(4)), 50);
    });
    const inverter = createTcpInverter();

    assert.equal(
      await inverter.Connect("127.0.0.1", server.port, { ...tcp, retries: 0 }),
      true,
    );
    inverter.destructor();
  });

  it("fails a rejected write at once", async function () {
    this.timeout(10000);

    const server = await startServer((request, socket) => {
      const functionCode = request[7];

      socket.write(
        toModbusTcpAnswer(
          request,
          functionCode === 0x03
            ? buildReadAnswer(1)
            : buildExceptionResponse(functionCode, 2),
        ),
      );
    });
    const inverter = createTcpInverter();

    assert.equal(
      await inverter.Connect("127.0.0.1", server.port, { ...tcp, retries: 3 }),
      true,
    );

    const started = Date.now();

    assert.equal(await inverter.WriteRegister(47511, 4), false);
    // Neither a timeout nor the 600 ms the UDP dongle needs to repeat its
    // rejection: over Modbus TCP the repetition has the old transaction id.
    assert.ok(Date.now() - started < 300, "a rejection must not wait");
    assert.equal(inverter.Status, true);
    inverter.destructor();
  });

  it("keeps the connection when an answer is lost", async function () {
    this.timeout(10000);

    let requests = 0;
    const server = await startServer((request, socket) => {
      // The answer to the first request never arrives.
      if (requests++ > 0) {
        socket.write(toModbusTcpAnswer(request, buildReadAnswer(1)));
      }
    });
    const inverter = createTcpInverter();

    assert.equal(
      await inverter.Connect("127.0.0.1", server.port, { ...tcp, retries: 1 }),
      true,
    );
    // The dongle 2.0 has few client slots; a reconnect per lost answer could
    // use them up.
    assert.equal(server.connections, 1);
    inverter.destructor();
  });

  it("connects again once every attempt is lost", async function () {
    this.timeout(10000);

    let firstConnection: net.Socket | undefined;
    const server = await startServer((request, socket) => {
      firstConnection ??= socket;

      // A half open connection: the dongle rebooted and forgot it.
      if (socket !== firstConnection) {
        socket.write(toModbusTcpAnswer(request, buildReadAnswer(1)));
      }
    });
    const inverter = createTcpInverter();

    assert.equal(
      await inverter.Connect("127.0.0.1", server.port, { ...tcp, retries: 1 }),
      false,
    );
    assert.equal(server.connections, 1);
    assert.equal(await inverter.ReadIdInfo(), true);
    assert.equal(server.connections, 2);
    inverter.destructor();
  });

  it("connects again after the dongle closed the connection", async function () {
    this.timeout(10000);

    const server = await startServer((request, socket) => {
      socket.end(toModbusTcpAnswer(request, buildReadAnswer(1)));
    });
    const inverter = createTcpInverter();

    assert.equal(
      await inverter.Connect("127.0.0.1", server.port, { ...tcp, retries: 0 }),
      true,
    );
    // Let the client see the close before it sends again.
    await new Promise((resolve) => globalThis.setTimeout(resolve, 50));
    assert.equal(await inverter.ReadIdInfo(), true);
    assert.equal(server.connections, 2);
    inverter.destructor();
  });

  // 0 and 1 cannot hold unit id and function code, 255 is one byte more than
  // the largest Modbus frame, 0xffff would wait for 64 KiB that never come.
  for (const length of [0, 1, 255, 0xffff]) {
    it(`connects again after an answer with length field ${length}`, async function () {
      this.timeout(10000);

      let answered = 0;
      const server = await startServer((request, socket) => {
        const answer = toModbusTcpAnswer(request, buildReadAnswer(1));

        if (answered++ === 0) {
          answer.writeUInt16BE(length, 4);
        }

        socket.write(answer);
      });
      const inverter = createTcpInverter();

      assert.equal(
        await inverter.Connect("127.0.0.1", server.port, {
          ...tcp,
          retries: 1,
        }),
        true,
      );
      assert.equal(server.connections, 2);
      inverter.destructor();
    });
  }

  it("accepts an answer of the largest Modbus frame", async function () {
    this.timeout(10000);

    // 125 registers: unit id, function code, byte count and 250 data bytes,
    // the 254 the length field may hold at most.
    const server = await startServer((request, socket) => {
      socket.write(
        toModbusTcpAnswer(request, buildReadAnswer(request.readUInt16BE(10))),
      );
    });
    const inverter = createTcpInverter();

    assert.equal(
      await inverter.Connect("127.0.0.1", server.port, { ...tcp, retries: 0 }),
      true,
    );
    assert.equal(registerGroups.runningData.count, 125);
    assert.equal(await inverter.ReadGroup("runningData"), true);
    assert.equal(server.connections, 1);
    inverter.destructor();
  });

  it("names the cause when the connection is refused", async function () {
    this.timeout(10000);

    const server = await startServer(() => {});
    const port = server.port;

    await server.close();

    const messages: string[] = [];
    const inverter = createTcpInverter({
      ...testLogger,
      debug: (message: string) => messages.push(message),
    });

    assert.equal(
      await inverter.Connect("127.0.0.1", port, { ...tcp, retries: 0 }),
      false,
    );
    assert.equal(inverter.Status, false);
    assert.ok(
      messages.some((message) => message.includes("ECONNREFUSED")),
      messages.join("\n"),
    );
  });

  it("sends nothing after the unload", async function () {
    this.timeout(10000);

    const server = await startServer((request, socket) => {
      socket.write(toModbusTcpAnswer(request, buildReadAnswer(1)));
    });
    const inverter = createTcpInverter();

    assert.equal(
      await inverter.Connect("127.0.0.1", server.port, { ...tcp, retries: 0 }),
      true,
    );
    inverter.destructor();
    assert.equal(await inverter.ReadIdInfo(), false);
    assert.equal(server.requests.length, 1);
  });
});

describe("Modbus TCP discovery", () => {
  const servers: FakeModbusTcpServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  async function probeServer(
    answer: (request: Buffer) => Buffer,
  ): Promise<DiscoveryTypes.ProbeResult> {
    const server = await FakeModbusTcpServer.start((request, socket) =>
      socket.write(toModbusTcpAnswer(request, answer(request))),
    );

    servers.push(server);

    return probeModbusTcp({ log: testLogger }, "127.0.0.1", 1000, server.port);
  }

  it("reads model and serial number of a GoodWe inverter", async function () {
    this.timeout(10000);

    const result = await probeServer((request) =>
      request.readUInt16BE(10) === 1
        ? buildReadAnswer(1)
        : buildRegisterResponse(registerGroups.deviceInfo, (response) => {
            writeAscii(response, 5 + 3 * 2, 16, "5010KETU229W0123");
            writeAscii(response, 5 + 11 * 2, 10, "GW8KN-ET");
          }),
    );

    assert.deepEqual(result, {
      ip: "127.0.0.1",
      reachable: true,
      transport: "tcp",
      idInfo: {
        modelName: "GW8KN-ET",
        serialNumber: "5010KETU229W0123",
        internalVersion: "",
      },
    });
  });

  it("skips a Modbus device that rejects the GoodWe registers", async function () {
    this.timeout(10000);

    const result = await probeServer(() => buildExceptionResponse(0x03, 2));

    assert.equal(result.reachable, false);
  });

  it("skips a Modbus device without a serial number in 35003", async function () {
    this.timeout(10000);

    const result = await probeServer((request) =>
      request.readUInt16BE(10) === 1
        ? buildReadAnswer(1)
        : buildRegisterResponse(registerGroups.deviceInfo, (response) => {
            // Control bytes are no serial number either.
            response.fill(0x01, 5 + 3 * 2, 5 + 11 * 2);
          }),
    );

    assert.equal(result.reachable, false);
    assert.match(result.error ?? "", /no GoodWe inverter/);
  });

  function loadDiscovery(answerUdp: boolean): {
    discovery: typeof DiscoveryTypes;
    udpSockets: () => number;
  } {
    let udpSockets = 0;
    const discovery = proxyquire("../src/lib/goodwe-discovery", {
      "node:dgram": {
        createSocket: () => {
          udpSockets++;
          return new IdInfoSocket(answerUdp);
        },
      },
    }) as typeof DiscoveryTypes;

    return { discovery, udpSockets: () => udpSockets };
  }

  it("searches only with the probe of the selected connection", async () => {
    const { discovery, udpSockets } = loadDiscovery(true);
    const result = await discovery.discoverGoodWeInverters({
      subnet: "192.168.178.0/24",
      timeoutMs: 100,
      concurrency: 254,
      probe: (ip) =>
        Promise.resolve(
          ip === "192.168.178.42"
            ? { ip, reachable: true, transport: "tcp" }
            : { ip, reachable: false },
        ),
    });

    assert.equal(result.searched, 254);
    assert.deepEqual(result.found, [
      { ip: "192.168.178.42", reachable: true, transport: "tcp" },
    ]);
    // The UDP probe would list a dongle answering both protocols a second time.
    assert.equal(udpSockets(), 0);
  });

  it("searches over UDP without a probe", async () => {
    const { discovery } = loadDiscovery(true);
    const result = await discovery.discoverGoodWeInverters({
      subnet: "192.168.178.0/24",
      timeoutMs: 100,
      concurrency: 254,
    });

    assert.equal(result.found.length, 254);
    assert.equal(result.found[0].transport, "udp");
    assert.equal(result.found[0].idInfo?.modelName, "GW10K-ET");
  });

  it("reports an address without UDP answer as unreachable", async () => {
    const { discovery } = loadDiscovery(false);
    const result = await discovery.probeGoodWeInverter("192.168.178.42", {
      timeoutMs: 100,
    });

    assert.deepEqual(result, {
      ip: "192.168.178.42",
      reachable: false,
      error: "No GoodWe response within 100 ms",
    });
  });
});

describe("admin messages", () => {
  // Records which probe runs; neither one reaches the network.
  function loadAdminMessages(): {
    handleAdapterMessage: typeof AdminMessages.handleAdapterMessage;
    probes: string[];
  } {
    const probes: string[] = [];
    const { handleAdapterMessage } = proxyquire("../src/api/admin-messages", {
      "../GoodWe/GoodWe": {
        GoodWeUdp: class {
          Connect(ip: string, port: number): Promise<boolean> {
            probes.push(`tcp ${ip}:${port}`);
            return Promise.resolve(false);
          }

          destructor(): void {}
        },
      },
      "../lib/goodwe-discovery": {
        probeGoodWeInverter: (ip: string) => {
          probes.push(`udp ${ip}`);
          return Promise.resolve({ ip, reachable: false });
        },
        discoverGoodWeInverters: async (
          options: DiscoveryTypes.DiscoveryOptions,
        ) => {
          await options.probe?.("192.168.178.7", 700);
          return { searched: 1, found: [] };
        },
      },
    }) as typeof AdminMessages;

    return { handleAdapterMessage, probes };
  }

  async function send(
    command: string,
    message: Record<string, unknown>,
    config: Partial<ioBroker.AdapterConfig>,
  ): Promise<{ probes: string[]; response: Record<string, unknown> }> {
    const { handleAdapterMessage, probes } = loadAdminMessages();
    const responses: Record<string, unknown>[] = [];

    await handleAdapterMessage(
      {
        config: { ...testConfig, ...config },
        log: testLogger,
        sendTo: (_instance, _command, payload) => responses.push(payload),
      },
      {
        command,
        message,
        from: "system.adapter.admin.0",
        callback: { message: {}, id: 1, ack: false, time: 0 },
      } as unknown as ioBroker.Message,
    );

    return { probes, response: responses[0] };
  }

  it("checks the IP with the transport of the unsaved form", async () => {
    const { probes, response } = await send(
      "validateIp",
      { ip: "192.168.178.42", transport: "tcp" },
      { transport: "udp" },
    );

    assert.deepEqual(probes, ["tcp 192.168.178.42:502"]);
    assert.equal(response.reachable, false);
    assert.match(String(response.error), /192\.168\.178\.42:502/);
  });

  it("checks the IP with the stored transport when the form sends none", async () => {
    assert.deepEqual(
      (await send("validateIp", { ip: "192.168.178.42" }, { transport: "tcp" }))
        .probes,
      ["tcp 192.168.178.42:502"],
    );
    assert.deepEqual(
      (
        await send(
          "validateIp",
          { ip: "192.168.178.42", transport: "udp" },
          { transport: "tcp" },
        )
      ).probes,
      ["udp 192.168.178.42"],
    );
  });

  it("searches with the selected transport only", async () => {
    assert.deepEqual(
      (await send("discoverInverters", { transport: "tcp" }, {})).probes,
      ["tcp 192.168.178.7:502"],
    );
    assert.deepEqual(
      (await send("discoverInverters", {}, { transport: "udp" })).probes,
      ["udp 192.168.178.7"],
    );
  });

  it("refuses an invalid IP without probing", async () => {
    const { probes, response } = await send(
      "validateIp",
      { ip: "127.0.0.1" },
      { ipAddr: "" },
    );

    assert.deepEqual(probes, []);
    assert.equal(response.valid, false);
    // An unusable address in the form falls back to the stored one, empty here.
    assert.equal(response.error, "IP address must contain four octets");
  });

  it("answers an unknown command with an error", async () => {
    const { response } = await send("reboot", {}, {});

    assert.equal(response.error, "Unknown command: reboot");
  });
});

describe("admin message limits", () => {
  it("clamps probe timeouts from admin messages", () => {
    assert.equal(clampProbeTimeout(undefined), 700);
    assert.equal(clampProbeTimeout("not a number"), 700);
    assert.equal(clampProbeTimeout(0), 700);
    assert.equal(clampProbeTimeout(1), 100);
    assert.equal(clampProbeTimeout(1e9), 10000);
    assert.equal(clampProbeTimeout(1500.9), 1500);
  });
});

describe("configured inverter address", () => {
  it("tells a missing entry from an unusable one", () => {
    assert.deepEqual(readConfiguredIp("192.168.178.20"), {
      ip: "192.168.178.20",
    });
    assert.deepEqual(readConfiguredIp("GW10K-ET (192.168.178.20)"), {
      ip: "192.168.178.20",
    });
    for (const value of [undefined, null, "", "   "]) {
      assert.deepEqual(readConfiguredIp(value), { ip: "" }, String(value));
    }
    for (const [value, reason] of [
      ["127.0.0.1", "127.0.0.0/8 is localhost"],
      ["0.1.2.3", "0.0.0.0/8 is not a usable host address"],
      [
        "255.255.255.255",
        "multicast and reserved addresses are not usable host addresses",
      ],
      ["256.1.1.1", "IP address octets must be 0-255"],
      ["192.168.178", "IP address must contain four octets"],
      ["inverter", "IP address must contain four octets"],
      [42, "IP address must be a string"],
    ] as const) {
      assert.deepEqual(
        readConfiguredIp(value),
        { ip: "", invalid: reason },
        String(value),
      );
    }
  });
});

describe("health page of admin", () => {
  const healthy = {
    ipAddr: "192.168.178.20",
    online: true,
    workMode: 1,
    errorMessage: 0,
    bmsErrorCode: 0,
  };

  it("reports nothing for a reachable inverter without faults", () => {
    assert.deepEqual(healthFindings(healthy), []);
  });

  it("reports a missing address as a config error", () => {
    for (const ipAddr of [undefined, null, "", "  "]) {
      const findings = healthFindings({ ...healthy, ipAddr, online: false });

      assert.deepEqual(
        findings.map((f) => [f.check, f.severity, f.lens]),
        [["ipMissing", "error", "config"]],
        String(ipAddr),
      );
      assert.ok(findings[0].title.de && findings[0].message.de);
    }
  });

  it("reports an unusable address with the reason as a config error", () => {
    const findings = healthFindings({
      ...healthy,
      ipAddr: "127.0.0.1",
      online: false,
    });

    assert.deepEqual(
      findings.map((f) => [f.check, f.severity, f.lens]),
      [["ipInvalid", "error", "config"]],
    );
    assert.match(findings[0].message.de, /127\.0\.0\.0\/8 is localhost/);
  });

  it("finds the address in a pasted text like onReady does", () => {
    assert.deepEqual(
      healthFindings({ ...healthy, ipAddr: "GW10K-ET at 192.168.178.20" }),
      [],
    );
  });

  it("lists the active inverter faults and battery alarms, lowest and highest bit", () => {
    const findings = healthFindings({
      ...healthy,
      errorMessage: 0x80000001,
      bmsErrorCode: 0x8000,
    });

    assert.deepEqual(
      findings.map((f) => [f.check, f.severity, f.lens]),
      [
        ["inverterFault", "error", "devices"],
        ["batteryAlarm", "error", "devices"],
      ],
    );
    assert.equal(
      findings[0].message.en,
      "The inverter reports: GFCI Device Check Failure, Internal Communication Failure.",
    );
    assert.equal(
      findings[1].message.de,
      "Das Batteriemanagement meldet: Charging over-voltage3.",
    );
  });

  it("ignores battery alarm bits beyond the specified sixteen", () => {
    assert.deepEqual(healthFindings({ ...healthy, bmsErrorCode: 0x10000 }), []);
  });

  it("leaves out the utility loss in off-grid mode only", () => {
    const utilityLoss = 1 << 9;
    const check = (workMode: number, errorMessage: number): string[] =>
      healthFindings({ ...healthy, workMode, errorMessage }).map(
        (f) => f.message.en,
      );

    assert.deepEqual(check(2, utilityLoss), []);
    assert.deepEqual(check(2, utilityLoss | 0x2000), [
      "The inverter reports: Over Temperature.",
    ]);
    for (const workMode of [0, 1, 3]) {
      assert.deepEqual(
        check(workMode, utilityLoss),
        ["The inverter reports: Utility Loss."],
        String(workMode),
      );
    }
  });

  it("drops device findings while the inverter is offline, the values may be old", () => {
    assert.deepEqual(
      healthFindings({
        ...healthy,
        online: false,
        errorMessage: 0xffffffff,
        bmsErrorCode: 0xffff,
      }),
      [],
    );
  });
});

function createTcpInverter(log: ioBroker.Logger = testLogger): GoodWeUdp {
  const { GoodWeUdp } = proxyquire("../src/GoodWe/GoodWe", {}) as {
    GoodWeUdp: new (logHost: { log: ioBroker.Logger }) => GoodWeUdp;
  };

  return new GoodWeUdp({ log });
}

// Read answer in the AA55 format with the given number of zero registers.
function buildReadAnswer(count: number): Buffer {
  return buildRegisterResponse(
    { ...registerGroups.deviceInfo, count, entries: [] },
    () => {},
  );
}

// Turns an AA55 answer into the Modbus TCP answer to the given request: MBAP
// header of the request, unit id and PDU, no CRC.
function toModbusTcpAnswer(request: Buffer, frame: Buffer): Buffer {
  const unitAndPdu = frame.subarray(2, frame.length - 2);
  const header = Buffer.from(request.subarray(0, 6));

  header.writeUInt16BE(unitAndPdu.length, 4);

  return Buffer.concat([header, unitAndPdu]);
}

// Hands every 12 byte request to the answer callback; the client sends one
// register read or write at a time, each 12 bytes long.
class FakeModbusTcpServer {
  readonly requests: Buffer[] = [];
  connections = 0;
  private readonly sockets = new Set<net.Socket>();
  private readonly server: net.Server;

  private constructor(answer: (request: Buffer, socket: net.Socket) => void) {
    this.server = net.createServer((socket) => {
      let received = Buffer.alloc(0);

      this.connections++;
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
      socket.on("data", (chunk) => {
        received = Buffer.concat([received, chunk]);

        while (received.length >= 12) {
          const request = received.subarray(0, 12);

          received = received.subarray(12);
          this.requests.push(request);
          answer(request, socket);
        }
      });
    });
  }

  static async start(
    answer: (request: Buffer, socket: net.Socket) => void,
  ): Promise<FakeModbusTcpServer> {
    const server = new FakeModbusTcpServer(answer);

    await new Promise<void>((resolve) =>
      server.server.listen(0, "127.0.0.1", resolve),
    );

    return server;
  }

  get port(): number {
    return (this.server.address() as net.AddressInfo).port;
  }

  close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }

    // Closed twice by the refused connection test: the second call would
    // otherwise never resolve.
    if (!this.server.listening) {
      return Promise.resolve();
    }

    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

// UDP discovery socket that answers the ID request, or stays silent.
class IdInfoSocket extends EventEmitter {
  private readonly answer: boolean;

  constructor(answer: boolean) {
    super();
    this.answer = answer;
  }

  send(
    _request: Buffer,
    _port: number,
    _ip: string,
    callback: (error: Error | null) => void,
  ): void {
    callback(null);

    if (this.answer) {
      process.nextTick(() => this.emit("message", buildIdInfoResponse()));
    }
  }

  close(): void {}
}

// Answers the n-th send with frames[n], or nothing when that entry is null.
// The last entry is repeated for every further send.
class ScriptedSocket extends EventEmitter {
  private readonly frames: (Buffer | null)[];
  private sendCount = 0;

  constructor(frames: (Buffer | null)[]) {
    super();
    this.frames = frames;
  }

  send(
    _buffer: Buffer,
    _offset: number,
    _length: number,
    _port: number,
    _ip: string,
    callback: (error?: Error) => void,
  ): void {
    callback(undefined);

    const frame =
      this.sendCount < this.frames.length
        ? this.frames[this.sendCount]
        : this.frames[this.frames.length - 1];

    this.sendCount++;

    if (frame) {
      process.nextTick(() => this.emit("message", frame));
    }
  }

  close(): void {}
}
