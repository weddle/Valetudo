"use strict";

const {decodeUtf8} = require("./StrictUtf8");
const SELECTOR = 0x4f520001;
const MAX_AGE_MS = 2500; // Five default Everest report intervals.

function pose(value) {
    return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
}

function decode(payload) {
    if (!Buffer.isBuffer(payload) || payload.length > 4096) {
        return null;
    }
    let r;
    try {
        r = JSON.parse(decodeUtf8(payload));
    } catch {
        return null;
    }
    if (r?.version !== 1 ||
        !["armed", "telemetryFresh", "frontFresh", "cliffOrDrop", "bumper", "motionFault"].every(k => typeof r[k] === "boolean") ||
        !Number.isSafeInteger(r.scans) || r.scans < 0 ||
        !pose(r.odom) || !pose(r.pose) ||
        !(r.frontFresh ? Number.isFinite(r.frontRangeM) && r.frontRangeM > 0 && r.frontRangeM <= 8 : r.frontRangeM === null) ||
        !["stock", "enhanced-2cm", "native-2.5cm"].includes(r.mapExport) ||
        !["memory", "directory"].includes(r.usageStorage) ||
        !["main_brush", "side_brush", "filter"].every(k => Number.isInteger(r.usageMinutes?.[k]) &&
            r.usageMinutes[k] >= 0 && r.usageMinutes[k] <= 0xffffffff)) {
        return null;
    }

    const {main_brush, side_brush, filter} = r.usageMinutes;
    return Object.freeze({
        version: 1,
        armed: r.armed,
        telemetryFresh: r.telemetryFresh,
        frontFresh: r.frontFresh,
        frontRangeM: r.frontRangeM,
        cliffOrDrop: r.cliffOrDrop,
        bumper: r.bumper,
        motionFault: r.motionFault,
        scans: r.scans,
        odom: Object.freeze(r.odom),
        pose: Object.freeze(r.pose),
        mapExport: r.mapExport,
        usageStorage: r.usageStorage,
        usageMinutes: Object.freeze({main_brush: main_brush, side_brush: side_brush, filter: filter})
    });
}

function current(session, now) {
    if (session?.phase !== "connected" || !session.openRobot) {
        return null;
    }
    if (now >= session.openRobot.until || !session.openRobot.report) {
        return {stale: true};
    }
    return {stale: false, ...session.openRobot.report};
}

module.exports = {SELECTOR: SELECTOR, MAX_AGE_MS: MAX_AGE_MS, decode: decode, current: current};
