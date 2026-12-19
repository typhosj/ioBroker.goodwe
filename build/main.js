"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
/*
 * Created with @iobroker/create-adapter v2.3.0
 */
const utils = __importStar(require("@iobroker/adapter-core"));
const admin_messages_1 = require("./api/admin-messages");
const GoodWe_1 = require("./GoodWe/GoodWe");
const config_1 = require("./lib/config");
const control_1 = require("./lib/control");
const errors_1 = require("./lib/errors");
const health_1 = require("./lib/health");
const goodwe_discovery_1 = require("./lib/goodwe-discovery");
const scheduler_1 = require("./scheduler");
const states_1 = __importDefault(require("./states"));
class Goodwe extends utils.Adapter {
    inverter = new GoodWe_1.GoodWeUdp(this);
    states = new states_1.default(this, this.inverter);
    pollScheduler = new scheduler_1.GoodWePollScheduler(this, this.inverter, this.states, 1000);
    /**
     * @param [options]
     */
    constructor(options = {}) {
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
    async onReady() {
        // Must run before InitializeObjects(): a mistyped boolean would make the
        // state manager treat an enabled register group as disabled and delete it.
        (0, config_1.normalizeBooleanConfig)(this.config);
        await this.states.InitializeObjects();
        await this.states.SetConnection(false);
        const configured = (0, goodwe_discovery_1.readConfiguredIp)(this.config.ipAddr);
        if (configured.invalid !== undefined) {
            this.log.error(`Invalid inverter IP address "${this.config.ipAddr}": ${configured.invalid}`);
            return;
        }
        if (configured.ip === "") {
            this.log.warn("No inverter IP address configured yet");
            return;
        }
        this.config.ipAddr = configured.ip;
        const transport = (0, config_1.normalizeTransport)(this.config.transport);
        await this.inverter.Connect(this.config.ipAddr, config_1.transportPorts[transport], {
            timeoutMs: this.config.timeoutMs,
            retries: this.config.retries,
            transport,
        });
        // Only after the first connection attempt: until then the inverter counts
        // as offline, and a write to an offline inverter is refused.
        if (this.states.IsControlEnabled()) {
            await Promise.all((0, control_1.writableStateIds)().map((state) => this.subscribeStatesAsync(state)));
            this.log.info("Inverter control enabled, writable settings subscribed");
        }
        this.pollScheduler.start();
    }
    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param callback
     */
    onUnload(callback) {
        try {
            this.pollScheduler.stop();
            // Block writes first: a poll may still be in flight and destructor()
            // rejects it, which would otherwise write states after shutdown.
            this.states.Stop();
            this.inverter.destructor();
            callback();
        }
        catch (e) {
            this.log.error(`error: ${(0, errors_1.errorMessage)(e)}`);
            callback();
        }
    }
    async onMessage(obj) {
        // Page "Health" of admin 8.4.0 and later; answered from the last poll.
        if (obj?.command === "getHealth") {
            if (obj.callback) {
                const findings = (0, health_1.healthFindings)({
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
        await (0, admin_messages_1.handleAdapterMessage)(this, obj);
    }
    /**
     * Forwards a written control state to the inverter.
     *
     * @param id changed state id
     * @param state changed state
     */
    async onStateChange(id, state) {
        try {
            await (0, control_1.applyControlWrite)({ adapter: this, inverter: this.inverter, states: this.states }, id, state);
        }
        catch (e) {
            this.log.warn(`control write failed: ${(0, errors_1.errorMessage)(e)}`);
        }
    }
}
if (require.main !== module) {
    /**
     * @param [options]
     */
    module.exports = (options = {}) => new Goodwe(options);
}
else {
    new Goodwe({});
}
