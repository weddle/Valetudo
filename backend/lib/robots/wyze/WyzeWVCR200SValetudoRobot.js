"use strict";

const fs = require("node:fs");
const WyzeValetudoRobot = require("./WyzeValetudoRobot");
const {RobotAppTransport} = require("./runtime/lib/RobotAppTransport");
const {ObservationStore} = require("./runtime/lib/ObservationStore");
const {RuntimeController} = require("./runtime/lib/RuntimeController");
const {readStockVersion} = require("./runtime/features/device-info/stock-version.cjs");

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
            socketPath,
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
            transport,
            store,
            enableControls: true,
            allowNativeWrites: true,
            stockTracking: true,
            allowNativeBookingEdits: true,
            allowNativeBookingReconciliation: true,
        });

        super({
            config: options.config,
            valetudoEventStore: options.valetudoEventStore,
            controller,
            enableControls: true,
            allowNativeWrites: true,
            quietHours: true,
            wifiPersist,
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
