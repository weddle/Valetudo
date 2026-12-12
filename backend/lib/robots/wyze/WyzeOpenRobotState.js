"use strict";

const RobotError = require("../../entities/core/ValetudoRobotError");
const {StatusStateAttribute} = require("../../entities/state/attributes");
const {VALUE, FLAG} = StatusStateAttribute;
const {SUBSYSTEM} = RobotError;

function configured(config) {
    const impl = config.get("robot")?.implementationSpecificConfig;
    return impl?.openRobot === true || impl?.socketPath?.endsWith("/wyze.sock") === true;
}

function fault(subsystem, code, message) {
    return new RobotError({
        severity: {kind: RobotError.SEVERITY_KIND.TRANSIENT, level: RobotError.SEVERITY_LEVEL.ERROR},
        subsystem: subsystem,
        message: message,
        vendorErrorCode: "OPEN_ROBOT_" + code
    });
}

function errorFor(r) {
    if (!r || r.stale || !["serial", "simulated"].includes(r.backend)) {
        return fault(SUBSYSTEM.CORE, "UNAVAILABLE", "Open Robot status unavailable");
    }
    if (!r.telemetryFresh) {
        return fault(SUBSYSTEM.SENSORS, "TELEMETRY", "Chassis data expired");
    }
    if (r.liftDetected) {
        return fault(SUBSYSTEM.NAVIGATION, "LIFT", r.hazardActive ?
            "Both wheels dropped. Place the robot on a safe floor." :
            "Position lost after a lift. Restore the correct floor or start a blank map.");
    }
    if (r.cliffOrDrop || r.hazardActive) {
        return fault(SUBSYSTEM.SENSORS, "CLIFF_OR_DROP", r.hazardActive === false ?
            "Cliff or wheel drop stop latched. Check the robot before restarting." : "Cliff or wheel drop detected");
    }
    if (r.battery?.level === "blocked") {
        return fault(SUBSYSTEM.POWER, "VOLTAGE", "Battery voltage outside operating range or recovering");
    }
    if (r.wheelFault === "discontinuity") {
        return fault(SUBSYSTEM.NAVIGATION, "ODOMETRY", "Wheel position lost. Verify the map before starting.");
    }
    if (r.recoveryRequired) {
        return fault(SUBSYSTEM.NAVIGATION, "LOCALIZATION", "Unable to verify the current floor");
    }
    if (r.wheelFault) {
        const wheel = r.wheelFault === "both" ? "both wheels" : "the " + r.wheelFault + " wheel";
        return fault(SUBSYSTEM.MOTORS, "WHEEL_" + r.wheelFault.toUpperCase(), "No movement detected on " + wheel);
    }
    if (r.dustbinInstalled === false) {
        return fault(SUBSYSTEM.ATTACHMENTS, "DUSTBIN", "Dustbin missing");
    }
    if (r.dock?.stage === "failed" || r.dock?.stage === "blocked") {
        return fault(SUBSYSTEM.DOCK, "DOCK", r.dock.stage === "blocked" ? "Dock departure blocked" : "Docking failed");
    }
    if (r.routeFault === "rearBlocked") {
        return fault(SUBSYSTEM.NAVIGATION, "REAR_BLOCKED", "Cannot back up. Check the space behind the robot and the lidar.");
    }
    if (r.routeFault === "restricted") {
        return fault(SUBSYSTEM.NAVIGATION, "RESTRICTED", "Travel stopped at a map or cleaning boundary. Verify the robot position.");
    }
    if (r.routeFault) {
        return fault(SUBSYSTEM.NAVIGATION, "ROUTE", "Unable to follow the planned route. Check the map and path.");
    }
    if (r.motionFault) {
        return fault(SUBSYSTEM.NAVIGATION, "MOTION", "Motion interrupted. Check the robot before restarting.");
    }
    if (!r.mission) {
        return fault(SUBSYSTEM.CORE, "MISSION", "Current task unavailable");
    }
}

function project(report) {
    const error = errorFor(report);
    if (error) {
        return {value: VALUE.ERROR, flag: FLAG.NONE, error: error};
    }

    const job = report.mission;
    if (job.paused) {
        return {value: VALUE.PAUSED, flag: FLAG.RESUMABLE};
    }
    switch (job.kind) {
        case "idle":
            return {value: report.dock?.contact ? VALUE.DOCKED : VALUE.IDLE, flag: FLAG.NONE};
        case "return":
            return {value: VALUE.RETURNING, flag: FLAG.NONE};
        case "goto":
            return {value: VALUE.MOVING, flag: FLAG.TARGET};
        case "explore":
            return {value: VALUE.MOVING, flag: FLAG.MAPPING};
        default:
            return {value: VALUE.CLEANING, flag: ({
                rooms: FLAG.SEGMENT, zones: FLAG.ZONE, spot: FLAG.SPOT
            })[job.kind] ?? FLAG.NONE};
    }
}

module.exports = {configured: configured, project: project};
