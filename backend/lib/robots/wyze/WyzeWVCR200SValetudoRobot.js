"use strict";

const fs = require("node:fs");
const NativeState = require("./WyzeOpenRobotState");
const WyzeValetudoRobot = require("./WyzeValetudoRobot");
const {ObservationStore} = require("./runtime/lib/ObservationStore");
const {readStockVersion} = require("./runtime/features/device-info/stock-version.cjs");
const {RobotAppTransport} = require("./runtime/lib/RobotAppTransport");
const {RuntimeController} = require("./runtime/lib/RuntimeController");

class WyzeWVCR200SValetudoRobot extends WyzeValetudoRobot {
    /**
     * @param {object} options
     * @param {import("../../Configuration")} options.config
     * @param {import("../../ValetudoEventStore")} options.valetudoEventStore
     */
    constructor(options) {
        const implConfig = options.config.get("robot")?.implementationSpecificConfig ?? {};
        const socketPath = implConfig.socketPath ?? "/tmp/wyze_sock";
        const wifiPersist = implConfig.wifiPersist !== false;

        const transport = new RobotAppTransport({
            socketPath: socketPath,
            connectTimeoutMs: 20_000,
            allowNativeWrites: true,
            allowNativeBookingEdits: true,
            allowNativeBookingReconciliation: true,
        });
        const store = new ObservationStore({
            stockTracking: true,
            mapsEnabled: true,
        });
        const controller = new RuntimeController({
            requireNative: NativeState.configured(options.config),
            transport: transport,
            store: store,
            enableControls: true,
            allowNativeWrites: true,
            stockTracking: true,
            allowNativeBookingEdits: true,
            allowNativeBookingReconciliation: true,
        });

        super({
            config: options.config,
            valetudoEventStore: options.valetudoEventStore,
            controller: controller,
            enableControls: true,
            allowNativeWrites: true,
            quietHours: true,
            wifiPersist: wifiPersist,
            allowNativeBookingEdits: true,
            allowNativeBookingReconciliation: true,
            firmwareVersion: readStockVersion(),
        });
    }

    static IMPLEMENTATION_AUTO_DETECTION_HANDLER() {
        try {
            const hasRobotApp = fs.existsSync("/usr/sbin/RobotApp") || fs.existsSync("/rom/usr/sbin/RobotApp");
            const hasWyzeMarker = fs.existsSync("/tmp/wyze_sock") || fs.existsSync("/mnt/UDISK/config/device_config.ini");
            return hasRobotApp && hasWyzeMarker;
        } catch {
            return false;
        }
    }
}

module.exports = WyzeWVCR200SValetudoRobot;
