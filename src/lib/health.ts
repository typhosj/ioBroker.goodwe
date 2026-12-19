"use strict";

/**
 * Findings for the page "Health" of admin 8.4.0 and later, the answer to its
 * message getHealth. A finding is a condition: it is built from the current
 * state of the instance alone, without a request to the inverter, and it is
 * gone as soon as it is no longer true. A lost connection is not reported
 * here, admin reports info.connection itself.
 */

import { readConfiguredIp } from "./goodwe-discovery";
import { bitfields, decodeBitfield } from "./status-definitions";

// RunningData.WorkMode "Off-Grid", see valueStates.workMode.
const WorkModeOffGrid = 2;
// Bit 9 of RunningData.ErrorMessage.
const UtilityLoss = bitfields.errorMessage[9];

interface Text {
  en: string;
  de: string;
}

interface HealthFinding {
  check: "ipMissing" | "ipInvalid" | "inverterFault" | "batteryAlarm";
  // admin raises its notification "New errors in the system" for every error.
  severity: "error";
  lens: "config" | "devices";
  title: Text;
  message: Text;
}

interface HealthStatus {
  /** Configured inverter address, as stored in the instance settings. */
  ipAddr: unknown;
  /** The inverter answered the last request. */
  online: boolean;
  /** RunningData.WorkMode of the last read. */
  workMode: number;
  /** RunningData.ErrorMessage of the last read. */
  errorMessage: number;
  /** BMSInfo.ErrorCode of the last read. */
  bmsErrorCode: number;
}

/**
 * @param status current state of the instance
 * @returns the findings, empty when nothing is wrong
 */
function healthFindings(status: HealthStatus): HealthFinding[] {
  const configured = readConfiguredIp(status.ipAddr);

  if (configured.invalid !== undefined) {
    return [
      {
        check: "ipInvalid",
        severity: "error",
        lens: "config",
        title: {
          en: "Invalid inverter address",
          de: "Ungültige Wechselrichter-Adresse",
        },
        message: {
          en: `The inverter address in the instance settings is invalid: ${configured.invalid}. The adapter reads nothing until it is corrected.`,
          de: `Die Wechselrichter-Adresse in den Instanz-Einstellungen ist ungültig: ${configured.invalid}. Der Adapter liest nichts, bis sie korrigiert ist.`,
        },
      },
    ];
  }

  if (configured.ip === "") {
    return [
      {
        check: "ipMissing",
        severity: "error",
        lens: "config",
        title: {
          en: "No inverter address",
          de: "Keine Wechselrichter-Adresse",
        },
        message: {
          en: "The IP address of the inverter is missing in the instance settings. The adapter reads nothing until it is entered.",
          de: "In den Instanz-Einstellungen fehlt die IP-Adresse des Wechselrichters. Der Adapter liest nichts, bis sie eingetragen ist.",
        },
      },
    ];
  }

  // Offline, the last values may be hours old; admin reports the connection.
  if (!status.online) {
    return [];
  }

  const findings: HealthFinding[] = [];
  // Off-grid, the missing grid is the operating mode, not a fault.
  const faults = decodeBitfield(
    status.errorMessage,
    bitfields.errorMessage,
  ).filter(
    (fault) => status.workMode !== WorkModeOffGrid || fault !== UtilityLoss,
  );
  const alarms = decodeBitfield(status.bmsErrorCode, bitfields.bmsAlarm);

  // The fault names are those of the GoodWe specification, also in German, so
  // they match the state RunningData.ErrorMessageActive.
  if (faults.length > 0) {
    findings.push({
      check: "inverterFault",
      severity: "error",
      lens: "devices",
      title: { en: "Inverter fault", de: "Fehler am Wechselrichter" },
      message: {
        en: `The inverter reports: ${faults.join(", ")}.`,
        de: `Der Wechselrichter meldet: ${faults.join(", ")}.`,
      },
    });
  }

  if (alarms.length > 0) {
    findings.push({
      check: "batteryAlarm",
      severity: "error",
      lens: "devices",
      title: { en: "Battery alarm", de: "Alarm der Batterie" },
      message: {
        en: `The battery management system reports: ${alarms.join(", ")}.`,
        de: `Das Batteriemanagement meldet: ${alarms.join(", ")}.`,
      },
    });
  }

  return findings;
}

export type { HealthFinding, HealthStatus };
export { healthFindings };
