"use strict";

const {decodeUtf8} = require("../../lib/StrictUtf8");

const MAX_BYTES = 64 * 1024;
const MAX_ORDERS = 128;
const MAX_ROOMS = 64;
const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const bit = value => value === 0 || value === 1;
const integerFields = ["orderid", "weekday", "day_time", "windpower", "waterlevel", "map_id", "is_map_room_available"];

/** Andon selector 7; cache-grade observation only, no request correlation. */
function decodeOrderReport(frame) {
    if (frame?.selector !== 7) return undefined;
    const invalid = Object.freeze({kind: "invalid-order-report"});
    const {payload} = frame;
    if (!(payload instanceof Uint8Array) || payload.byteLength === 0 || payload.byteLength > MAX_BYTES) return invalid;
    try {
        // Stock serializer emits these members in fixed order, but do not require that order.
        const outer = JSON.parse(decodeUtf8(payload));
        const orders = outer?.orderlist;
        if (!Array.isArray(orders) || orders.length > MAX_ORDERS) return invalid;
        const normalized = [];
        const seen = new Set();
        for (const row of orders) {
            if (!row || typeof row !== "object" || Array.isArray(row) ||
                !integerFields.every(key => Object.hasOwn(row, key) && uint32(row[key])) ||
                !bit(row.enable) || !bit(row.repeat) || row.weekday > 127 || row.day_time > 1439 ||
                ![0, 1, 2].includes(row.cleanmode) || row.vacuum_mop_mode !== row.cleanmode ||
                !Array.isArray(row.rooms_id) || row.rooms_id.length > MAX_ROOMS || !row.rooms_id.every(uint32) ||
                !Array.isArray(row.rooms_name) || row.rooms_name.length > MAX_ROOMS ||
                !row.rooms_name.every(name => typeof name === "string") || seen.has(row.orderid)) return invalid;
            seen.add(row.orderid);
            // Do not retain potentially household-identifying room names, or require parallel lengths.
            normalized.push(Object.freeze({id: row.orderid, enabled: row.enable === 1, repeat: row.repeat === 1,
                weekdayMask: row.weekday, minuteOfDay: row.day_time, mapId: row.map_id,
                mapRoomAvailable: row.is_map_room_available, cleanMode: row.cleanmode,
                windPower: row.windpower, waterLevel: row.waterlevel, roomIds: Object.freeze([...row.rooms_id])}));
        }
        return Object.freeze({kind: "order-report", grade: "cache", orders: Object.freeze(normalized)});
    } catch {
        return invalid;
    }
}

/**
 * Process-local exclusion/admission. Only trusted in-process evidence owners may
 * call beginExclusiveCustody or supply readiness/UTC. No proof from the LAN API,
 * a decoded order report, a transport handshake, Date.now, or the native latch.
 */
class ScheduleAdmission {
    #session;
    #custodyUntil = -Infinity;
    #custody;
    #lastReport;
    #conflict = false;
    #lastMonotonic = -Infinity;
    #monotonic;
    #maxCustodyMs;
    #maxReadinessAgeMs;

    constructor({monotonic = () => performance.now(), maxCustodyMs = 15 * 60_000, maxReadinessAgeMs = 3_000} = {}) {
        if (typeof monotonic !== "function" || !Number.isSafeInteger(maxCustodyMs) || maxCustodyMs <= 0 ||
            !Number.isSafeInteger(maxReadinessAgeMs) || maxReadinessAgeMs <= 0) throw new TypeError("Invalid scheduler evidence limits");
        this.#monotonic = monotonic;
        this.#maxCustodyMs = maxCustodyMs;
        this.#maxReadinessAgeMs = maxReadinessAgeMs;
    }

    #time() {
        const now = this.#monotonic();
        if (!Number.isFinite(now) || now < 0 || now < this.#lastMonotonic) {
            this.disconnect();
            return;
        }
        this.#lastMonotonic = now;
        return now;
    }

    connect(session) {
        if (typeof session !== "string" || !session) throw new TypeError("Unique session id required");
        this.disconnect();
        this.#session = session;
    }

    disconnect() {
        this.#session = undefined;
        this.revokeCustody();
        this.#lastReport = undefined;
        this.#conflict = false;
    }

    /** Call only after verifying absence of enabled entries in active native memory,
     * no pending native work, and exclusive appointment-writer custody for leaseMs.
     * @param {{session?: string, leaseMs?: number, activeNativeAppointments?: number, pendingNativeWork?: boolean, writersExcluded?: boolean}} proof
     */
    beginExclusiveCustody({session, leaseMs, activeNativeAppointments, pendingNativeWork, writersExcluded} = {}) {
        const now = this.#time();
        if (now === undefined || !this.#session || session !== this.#session || this.#conflict) return false;
        if (activeNativeAppointments !== 0 || pendingNativeWork !== false || writersExcluded !== true) {
            // A current owner can no longer attest custody; do not keep the old lease.
            this.revokeCustody();
            return false;
        }
        if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0 || leaseMs > this.#maxCustodyMs) return false;
        this.#custody = Symbol("schedule custody");
        this.#custodyUntil = now + leaseMs;
        return true;
    }

    revokeCustody() {
        this.#custody = undefined;
        this.#custodyUntil = -Infinity;
    }

    observeFrame(session, frame) {
        if (!this.#session || session !== this.#session) return;
        const report = decodeOrderReport(frame);
        if (!report) return;
        this.#lastReport = report;
        if (report.kind !== "order-report" || report.orders.some(order => order.enabled)) {
            this.#conflict = true;
            this.revokeCustody();
        }
        return report;
    }

    get lastReport() { return this.#lastReport; }

    /** Return services/scheduler.cjs proof only inside the current unambiguous due window.
     * readiness.observedAt and utc.observedAt use this same monotonic source.
     * UTC providers establish their own trust; uncertaintyMs covers error through use.
     * @param {{readiness?: {session: string, ready: boolean, observedAt: number}, utc?: {now: number, uncertaintyMs: number, observedAt: number}}} proof
     */
    getAdmission({readiness, utc} = {}) {
        const now = this.#time();
        if (now === undefined || now >= this.#custodyUntil || !this.#session || this.#conflict ||
            readiness?.session !== this.#session || readiness?.ready !== true || !Number.isFinite(readiness.observedAt) ||
            readiness.observedAt < 0 || readiness.observedAt > now || now - readiness.observedAt > this.#maxReadinessAgeMs ||
            !Number.isSafeInteger(utc?.now) || utc.now < 0 || utc.now > 8.64e15 ||
            !Number.isFinite(utc.observedAt) || utc.observedAt < 0 || utc.observedAt > now || now - utc.observedAt > 1_000 ||
            !Number.isFinite(utc.uncertaintyMs) || utc.uncertaintyMs < 0) return undefined;
        const elapsed = now - utc.observedAt;
        const wholeMs = Math.floor(elapsed);
        const epoch = utc.now + wholeMs;
        if (!Number.isSafeInteger(epoch) || epoch > 8.64e15 || (epoch === 8.64e15 && elapsed !== wholeMs)) return undefined;
        // Keep fractional monotonic time for the gate without rounding at the epoch magnitude.
        const phase = epoch % 60_000 + (elapsed - wholeMs);
        if (phase - utc.uncertaintyMs < 0 || phase + utc.uncertaintyMs >= 10_000) return undefined;
        return Object.freeze({nativeSchedules: "disabled", ready: true, session: this.#session, custody: this.#custody, now: epoch});
    }
}

module.exports = {decodeOrderReport, ScheduleAdmission};
