"use strict";

const BASE = "/api/v2/robot/wyze";
const MUTATIONS = new Set(["openRobotSpot", "openRobotFloor", "resetConsumable", "writeQuietHours"]);
const waitForReport = new Set(["openRobotSpot", "openRobotFloor", "readFan", "readCarpet", "readMapMemory", "readQuietHours", "browseSavedMap"]);
const errors = Object.freeze({ERR_RUNTIME_NATIVE_WRITES_DISABLED: 403, ERR_RUNTIME_BUSY: 409,
    ERR_RUNTIME_DISARMED: 409, ERR_RUNTIME_HAZARD: 409, ERR_RUNTIME_BATTERY: 409, ERR_RUNTIME_DUSTBIN: 409,
    ERR_RUNTIME_NAVIGATION: 409, ERR_RUNTIME_UNAVAILABLE: 409, ERR_RUNTIME_STORAGE: 507,
    ERR_RUNTIME_MAP_UNAVAILABLE: 409, ERR_RUNTIME_NOT_CONNECTED: 503, ERR_RUNTIME_DISCONNECTED: 503,
    ERR_RUNTIME_READ_TIMEOUT: 504, ERR_RUNTIME_BOOKING_POLICY: 403, ERR_RUNTIME_BOOKING_REVISION: 409});

function noParams(body) {
    if (Object.keys(body).length !== 0) {
        throw new TypeError("Expected an empty object");
    }
    return undefined;
}

function isLoopback(req) {
    return req.get("host") === "127.0.0.1:" + req.socket.localPort &&
        ["127.0.0.1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
}

// Compose after authentication, same-origin admission and the bounded body parser.
// Each route has a fixed typed operation; nothing translates a client name to cmd.
function mountWyzeExtensionRoutes(app, {submit, snapshot, allowNativeWrites, dock, spot = false, nativeAppointments, positionSnapshot, pendingHistoryAvailable, speakerDiagnosticAvailable}) {
    /** @type {Array<["put"|"post", string, string, ((body: object) => unknown)?]>} */
    const routes = [
        ["post", "/open-robot/floors", "openRobotFloor"],
        ["post", "/consumables/read", "readConsumables", noParams],
        ["post", "/consumables/reset", "resetConsumable"],
        ["post", "/quiet-hours/read", "readQuietHours", noParams],
        ["put", "/quiet-hours", "writeQuietHours"],
        ["post", "/maps/read", "getSavedMaps", noParams],
        ["post", "/maps/inspect", "inspectSavedMap"],
        ["post", "/maps/preview", "browseSavedMap"],
        ["post", "/preferences/fan/read", "readFan", noParams],
        ["post", "/preferences/carpet/read", "readCarpet", noParams],
        ["post", "/preferences/map-memory/read", "readMapMemory", noParams],
    ];
    routes.push(["post", "/native-appointments/reconcile", "reconcileNativeBookings"],
        ["post", "/native-appointments/delete", "deleteNativeBooking"],
        ["post", "/native-appointments/replace", "replaceNativeBooking"]);
    app.get(BASE + "/native-appointments", (req, res) => {
        if (req.originalUrl !== BASE + "/native-appointments") {
            return res.sendStatus(404);
        }
        res.set("Cache-Control", "no-store").json(nativeAppointments());
    });
    if (dock) {
        routes.push(["post", "/dock", "dock", noParams]);
    }
    if (spot) {
        routes.push(["post", "/open-robot/spot", "openRobotSpot", noParams]);
    }
    if (positionSnapshot) {
        const path = BASE + "/position";
        app.get(path, (req, res) => {
            if (req.method !== "GET" || req.originalUrl !== path) {
                return res.sendStatus(404);
            }
            if (!isLoopback(req)) {
                return res.sendStatus(403);
            }
            res.set("Cache-Control", "no-store").json(positionSnapshot());
        });
        routes.push(["post", "/position/read", "readCurrentPosition", noParams]);
    }
    app.get(BASE + "/observations", (req, res) => {
        if (req.originalUrl !== BASE + "/observations") {
            return res.sendStatus(404);
        }
        res.set("Cache-Control", "no-store").json({...snapshot(),
            ...(pendingHistoryAvailable?.(req) === true ? {pendingHistoryAvailable: true} : {}),
            ...(speakerDiagnosticAvailable?.(req) === true ? {speakerDiagnosticAvailable: true} : {})});
    });
    for (const [method, suffix, operation, params = body => body] of routes) {
        const path = BASE + suffix;
        app[method](path, async (req, res) => {
            if (req.originalUrl !== path) {
                return res.sendStatus(404);
            }
            if (operation === "readCurrentPosition" && !isLoopback(req)) {
                return res.sendStatus(403);
            }
            if (MUTATIONS.has(operation) && !allowNativeWrites) {
                return res.sendStatus(403);
            }
            if (!req.is("application/json")) {
                return res.sendStatus(415);
            }
            if (req.body === null || typeof req.body !== "object" || Array.isArray(req.body)) {
                return res.sendStatus(400);
            }
            try {
                const typedParams = params(req.body);
                const receipt = operation === "dock" ? await dock() : await submit(operation, typedParams);
                const result = operation === "dock" ? {status: receipt.status, operation: operation} : receipt;
                const confirmed = waitForReport.has(operation) ||
                    (operation === "resetConsumable" && ["saved", "memory"].includes(result.result));
                res.status(result.status === "outcome-unknown" ? 503 : (confirmed ? 200 : 202)).set("Cache-Control", "no-store").json(result);
            } catch (err) {
                const status = errors[err?.code] ?? (err instanceof TypeError || err instanceof RangeError ? 400 : 503);
                res.sendStatus(status);
            }
        });
    }
}

module.exports = {mountWyzeExtensionRoutes: mountWyzeExtensionRoutes};
