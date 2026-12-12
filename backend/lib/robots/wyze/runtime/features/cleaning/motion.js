"use strict";

const {geometryKey, sameGeometry} = require("./index");
const timestamp = v => Number.isSafeInteger(v) && v >= 0;

// Intent tracker, not a transport or robot state machine. The controller owns
// the single shared lock and rejects another start while this intent is pending.
/** @param {{kind?: "room"|"zone", geometry?: import("./index").GeometryKey, submittedAt?: number, timeoutMs?: number}} options */
function beginMotion({kind, geometry, submittedAt, timeoutMs} = {}) {
    if (kind !== "room" && kind !== "zone" || !timestamp(submittedAt) ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !timestamp(submittedAt + timeoutMs)) {
        throw new TypeError("Invalid cleaning motion intent");
    }
    return Object.freeze({kind: kind, geometry: geometryKey(geometry), submittedAt: submittedAt,
        deadline: submittedAt + timeoutMs, outcome: "pending", evidence: "none"});
}

/**
 * @param {ReturnType<typeof beginMotion> & {writtenAt?: number}} intent
 * @param {object} event
 * @param {string} [event.kind]
 * @param {number} [event.now]
 * @param {import("./index").GeometryKey} [event.geometry]
 * @param {import("./index").MotionStatus} [event.status]
 */
function reduceMotion(intent, {kind, now, geometry, status} = {}) {
    if (!intent || intent.outcome !== "pending") {
        return intent;
    }
    if (!timestamp(now) || now < intent.submittedAt) {
        throw new TypeError("Invalid cleaning event time");
    }
    const finish = reason => Object.freeze({...intent, outcome: "indeterminate", reason: reason});
    if (kind === "disconnect" || kind === "write-error") {
        return finish(kind);
    }
    // An explicit update with no binding means the owner lost geometry.
    // Other event types may omit geometry without reporting such a loss.
    if ((kind === "geometry" || geometry !== undefined) && !sameGeometry(intent.geometry, geometry)) {
        return finish("geometry-changed");
    }
    if (now >= intent.deadline) {
        return finish("timeout");
    }
    if (kind === "written") {
        return intent.writtenAt === undefined ?
            Object.freeze({...intent, evidence: "socket-write", writtenAt: now}) : intent;
    }
    // A same-ID status from an unbound plan is not evidence for this intent.
    if (kind !== "status" || intent.writtenAt === undefined || !sameGeometry(intent.geometry, geometry) ||
        !status || status.session !== intent.geometry.session ||
        status.sourceFreshness !== "verified" || !timestamp(status.receivedAt) ||
        status.receivedAt <= intent.writtenAt || status.receivedAt > now ||
        status.fields?.current_map_id?.status !== "ok" ||
        status.fields.current_map_id.value !== intent.geometry.mapId) {
        return intent;
    }
    // A mode can support that cleanup/pausing was observed, but not prove which
    // UI intent caused it or that these specific room IDs / rectangles were used.
    const mode = status.fields?.mode;
    if (mode?.status !== "ok" || ![1, 4, 10, 11].includes(mode.value)) {
        return intent;
    }
    return Object.freeze({...intent, outcome: "motion-observed-target-unconfirmed", observedMode: mode.value});
}

module.exports = {beginMotion: beginMotion, reduceMotion: reduceMotion};
