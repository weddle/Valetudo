"use strict";

const {decodeOrderReport} = require("../scheduling/index.cjs");
const MAX_ID = 0x7fffffff;
const REMOTE_CLOCK_ID = 0x5a490980;
const MAX_ROOMS = 32;
const int = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const id = n => int(n, 1, MAX_ID);
const orderId = n => id(n) && n !== REMOTE_CLOCK_ID;
const exact = (o, keys) => o && typeof o === "object" && !Array.isArray(o) &&
    Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));
const dense = (a, max) => Array.isArray(a) && a.length <= max &&
    Array.from(a).every((_, i) => Object.hasOwn(a, i));
const goodName = n => typeof n === "string" && Buffer.byteLength(n) <= 128 && !/[\x00-\x1f\x7f]/u.test(n) &&
    Buffer.from(n).toString("utf8") === n;
const kinds = Object.freeze({refresh: "native-reconciliation", replace: "native-booking-write", delete: "native-booking-write"});

function weekdayMask(days) {
    if (!dense(days, 7) || days.length < 1 || !days.every(day => int(day, 0, 6)) || new Set(days).size !== days.length) {
        throw new TypeError("Expected unique local weekdays 0–6 (Sunday first)");
    }
    return days.reduce((mask, day) => mask | (1 << day), 0);
}

// 'map' is supplied by the trusted map controller; never decode a cached saved preview as active.
function buildNativeScheduleCommand(operation, request, map) {
    if (operation === "refresh" && request === undefined) return Object.freeze({cmd: "get_order"});
    if (operation === "delete" && exact(request, ["orderId"]) && orderId(request.orderId)) {
        return Object.freeze({cmd: "delete_order", orderid: request.orderId});
    }
    if (operation !== "replace" || !exact(request, ["orderId", "enabled", "days", "hour", "minute", "mapId", "roomIds"]) ||
        !orderId(request.orderId) || typeof request.enabled !== "boolean" || !int(request.hour, 0, 23) || !int(request.minute, 0, 59) ||
        !id(request.mapId) || map?.mapId !== request.mapId || !dense(request.roomIds, MAX_ROOMS) ||
        !request.roomIds.every(id) || new Set(request.roomIds).size !== request.roomIds.length) {
        throw new TypeError("Invalid repeating vacuum booking or unverified active map");
    }
    if (request.roomIds.length && !(map.rooms instanceof Map)) throw new TypeError("Active room roster required");
    const names = request.roomIds.map(room => map.rooms.get(room));
    if (!names.every(goodName)) throw new TypeError("Unverified room identity or invalid native room name");
    return Object.freeze({cmd: "set_order", orderid: request.orderId, enable: Number(request.enabled), repeat: 1,
        weekday: weekdayMask(request.days), day_time: 60 * request.hour + request.minute, map_id: request.mapId,
        vacuum_mop_mode: 0, windpower: 2, waterlevel: 12,
        rooms_id: Object.freeze([...request.roomIds]), rooms_name: Object.freeze(names)});
}

/** Secondary allowlist only. Typed bridge must enforce authorization, revision and active map context. */
function isNativeScheduleCommand(command, {allowNativeBookingEdits = false, allowNativeBookingReconciliation = false} = {}) {
    if (command?.cmd === "get_order") return allowNativeBookingReconciliation === true && exact(command, ["cmd"]);
    if (allowNativeBookingEdits !== true) return false;
    if (command?.cmd === "delete_order") return exact(command, ["cmd", "orderid"]) && orderId(command.orderid);
    return command?.cmd === "set_order" && exact(command, ["cmd", "orderid", "enable", "repeat", "weekday", "day_time", "map_id",
        "vacuum_mop_mode", "windpower", "waterlevel", "rooms_id", "rooms_name"]) && orderId(command.orderid) &&
        int(command.enable, 0, 1) && command.repeat === 1 && int(command.weekday, 1, 127) && int(command.day_time, 0, 1439) &&
        id(command.map_id) && command.vacuum_mop_mode === 0 && command.windpower === 2 && command.waterlevel === 12 &&
        dense(command.rooms_id, MAX_ROOMS) && command.rooms_id.every(id) &&
        new Set(command.rooms_id).size === command.rooms_id.length && dense(command.rooms_name, MAX_ROOMS) &&
        command.rooms_name.length === command.rooms_id.length && command.rooms_name.every(goodName);
}

/** No transport, timer, startup read, retries, or persistent configuration in this bridge. */
class NativeScheduleBridge {
    #session;
    #lifetime;
    #revision = 0;
    #report;
    #busy = false;
    #submit;
    #getActiveMap;
    #policy;
    constructor({submit, getActiveMap = _session => undefined, allowNativeBookingEdits = false, allowNativeBookingReconciliation = false}) {
        if (typeof submit !== "function" || typeof getActiveMap !== "function") throw new TypeError("Native command lane required");
        this.#submit = submit;
        this.#getActiveMap = getActiveMap;
        this.#policy = Object.freeze({allowNativeBookingEdits, allowNativeBookingReconciliation});
    }
    startSession(session) {
        if (typeof session !== "string" || !session) throw new TypeError("Unique current session required");
        this.endSession();
        this.#session = session;
        this.#lifetime = {};
    }
    endSession() {
        this.#session = undefined;
        this.#lifetime = undefined;
        this.#report = undefined;
        this.#revision++;
    }
    observe(session, frame) {
        if (!this.#session || session !== this.#session) return;
        const decoded = decodeOrderReport(frame);
        if (!decoded) return;
        this.#revision++;
        this.#report = decoded.kind === "order-report" ? decoded : undefined;
        return this.snapshot();
    }
    snapshot() {
        return Object.freeze({session: this.#session, revision: this.#revision, report: this.#report});
    }
    /**
     * @param {object} options
     * @param {string} [options.session]
     * @param {number} [options.revision]
     * @param {keyof typeof kinds} [options.operation]
     * @param {{orderId: number}} [options.request]
     * @param {boolean} [options.expectPresent]
     * @param {boolean} [options.confirmed]
     */
    async execute({session, revision, operation, request, expectPresent, confirmed} = {}) {
        if (!this.#session || session !== this.#session || this.#busy || confirmed !== true || !Object.hasOwn(kinds, operation)) {
            throw new Error("Native booking submission unavailable or not explicitly confirmed");
        }
        if (operation !== "refresh") {
            if (revision !== this.#revision || !this.#report || typeof expectPresent !== "boolean" ||
                (operation === "delete" && !expectPresent)) throw new Error("Current booking projection required");
            const present = this.#report.orders.some(row => row.id === request?.orderId);
            if (present !== expectPresent) throw new Error("Booking projection does not match requested create/replace/delete");
        }
        const map = operation === "replace" ? this.#getActiveMap(session) : undefined;
        if (operation === "replace" && !((typeof map?.generation === "string" && map.generation.length > 0) ||
            (Number.isSafeInteger(map?.generation) && map.generation > 0))) throw new Error("Verified active map generation required");
        const command = buildNativeScheduleCommand(operation, request, map);
        if (!isNativeScheduleCommand(command, this.#policy)) throw new Error("Native booking operation not enabled");
        this.#busy = true;
        const lifetime = this.#lifetime;
        const token = ++this.#revision;
        this.#report = undefined; // No reuse as a read-after-write or after uncertain submission.
        try {
            // Shared lane must check bound session (and map generation for a set) at byte submission.
            await this.#submit({session, command, mapGeneration: map?.generation});
            return Object.freeze({status: this.#lifetime === lifetime ? "sent-unconfirmed" : "outcome-unknown",
                operation, classification: kinds[operation], session, revision: token});
        } finally {
            this.#busy = false;
        }
    }
}

module.exports = {NativeScheduleBridge, buildNativeScheduleCommand, isNativeScheduleCommand, weekdayMask, decodeOrderReport};
