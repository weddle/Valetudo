'use strict';

const {decodeUtf8} = require("../../lib/StrictUtf8");

const {exact, uint} = require('./commands.cjs');
const MAX_JSON = 8192;
const MAX_HISTORY = 512 * 1024;
const MAX_HISTORY_ENTRIES = 64;
const parts = ['main_brush', 'side_brush', 'filter', 'dishcloth'];
const i31 = n => uint(n, 0x7fffffff);
const boolCode = n => n === 0 || n === 1;

function parseJson(payload) {
    if (!(payload instanceof Uint8Array) || payload.length > MAX_JSON) return null;
    const record = JSON.parse(decodeUtf8(payload));
    return record !== null && typeof record === 'object' && !Array.isArray(record) ? record : null;
}

// Metadata only; do not inflate or retain either packed map blob.
function fields(bytes, schema, budget) {
    let p = 0;
    const out = Object.create(null);
    const varint = () => {
        let value = 0n;
        for (let shift = 0n; shift <= 63n && p < bytes.length; shift += 7n) {
            const b = bytes[p++];
            if (shift === 63n && b > 1) break;
            value |= BigInt(b & 127) << shift;
            if (b < 128) return value;
        }
        throw new Error('Malformed history varint');
    };
    while (p < bytes.length) {
        if (--budget.left < 0) throw new Error('History field budget');
        const key = Number(varint());
        if (!uint(key) || key < 8) throw new Error('Malformed history tag');
        const n = key >>> 3;
        const wire = key & 7;
        const wanted = Object.hasOwn(schema, n);
        if (wanted && (schema[n] !== wire || Object.hasOwn(out, n))) throw new Error('History field shape');
        if (wire === 0) {
            const v = varint();
            if (wanted) {
                if (v > 0xffffffffn) throw new Error('History scalar range');
                out[n] = Number(v);
            }
        } else {
            const count = wire === 2 ? Number(varint()) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
            if (count < 0 || count > bytes.length - p) throw new Error('History field length/wire');
            if (wanted) out[n] = bytes.subarray(p, p + count);
            p += count;
        }
    }
    return out;
}

function historyMetadata(payload) {
    if (!(payload instanceof Uint8Array) || payload.length > MAX_HISTORY) return null;
    const budget = {left: 64};
    const outer = fields(payload, {1: 2, 2: 2, 3: 2}, budget);
    if (!outer[1] || !outer[2] || !outer[3]) return null;
    const task = fields(outer[1], {1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 7: 0, 9: 0}, budget);
    if (!uint(task[1]) || !i31(task[2]) || task[2] === 0 || !i31(task[3]) || task[3] < task[2] ||
        !i31(task[4]) || !i31(task[5]) || !uint(task[7]) || !uint(task[9])) return null;
    return {taskId: task[1], startedAtUnixSeconds: task[2], endedAtUnixSeconds: task[3],
        wireTime: task[5], wireArea: task[4], cleanType: task[7], mapId: task[9]};
}

/** @param {{selector?: number, payload?: Buffer}} frame */
function decodeMaintenanceReport({selector, payload} = {}) {
    try {
        if (selector === 5) {
            const event = historyMetadata(payload);
            return event && Object.freeze({kind: 'cleanResult', value: Object.freeze(event)});
        }
        if (selector !== 1 && selector !== 18) return null; // Selector 8 is not read-back.
        const r = parseJson(payload);
        if (!r) return null;
        if (selector === 18 && exact(r, 'mute', 'mute_type', 'start_time', 'end_time') &&
            boolCode(r.mute) && uint(r.start_time, 1439) && uint(r.end_time, 1440)) {
            const allDay = r.start_time === 0 && r.end_time === 1440;
            if (r.mute_type !== Number(allDay) || (r.end_time === 1440 && !allDay)) return null;
            return Object.freeze({kind: 'quietHours', value: Object.freeze({enabled: r.mute === 1,
                startMinute: r.start_time, endMinute: r.end_time, allDay, scope: 'sound-only'})});
        }
        if (selector === 1 && exact(r, ...parts) && parts.every(k => uint(r[k], Math.floor(0x7fffffff / 60)))) {
            return Object.freeze({kind: 'consumables', value: Object.freeze({main_brush: r.main_brush,
                side_brush: r.side_brush, filter: r.filter, dishcloth: r.dishcloth})});
        }
        if (selector === 1 && uint(r.mode) && ['mode', 'battary', 'chargeState', 'cleanTime', 'cleanSize'].every(k =>
            Object.hasOwn(r, k)) && uint(r.battary, 100) && boolCode(r.chargeState) && i31(r.cleanTime) && i31(r.cleanSize)) {
            // Keep raw fields for inspection. Convert only the traced normal vacuum values.
            // A cached report can mix cleaning mode with a docked charge state.
            // Keep the raw values, but do not publish those counters as current work.
            const activeCleaning = [1, 7, 10, 11, 25, 30, 33, 36, 45, 47, 48].includes(r.mode) && r.chargeState === 0;
            return Object.freeze({kind: 'current', value: Object.freeze({mode: r.mode,
                wireTime: r.cleanTime, wireArea: r.cleanSize, ...activeCleaning && {
                    durationSeconds: r.cleanTime * 60, areaCm2: r.cleanSize * 100}})});
        }
    } catch { /* Invalid frame is not an observation. */ }
    return null;
}

function createMaintenanceReports() {
    let snapshot;
    function resetSession(session) {
        snapshot = Object.freeze({session, current: null, consumables: null, quietHours: null,
            history: Object.freeze([])});
    }
    resetSession(null);
    return Object.freeze({
        resetSession,
        snapshot: () => snapshot,
        /**
         * @param {{selector: number, payload: Buffer}} frame
         * @param {{session?: number, receivedAt?: number}} receipt
         */
        ingestFrame(frame, {session, receivedAt} = {}) {
            if (session === null || session === undefined || session !== snapshot.session ||
                !Number.isSafeInteger(receivedAt) || receivedAt < 0) return null;
            const decoded = decodeMaintenanceReport(frame);
            if (!decoded) return null;
            const {kind, value} = decoded;
            const observation = Object.freeze({session, receivedAt, value,
                grade: kind === 'cleanResult' ? 'observed-result' : 'cache', sourceFreshness: 'unverified'});
            if (kind !== 'cleanResult') {
                // The caller ingests synchronously in socket order. The wall
                // clock is diagnostic metadata, not an ordering constraint.
                snapshot = Object.freeze({...snapshot, [kind]: observation});
            } else {
                const sameKey = e => e.value.taskId === value.taskId && e.value.mapId === value.mapId &&
                    e.value.startedAtUnixSeconds === value.startedAtUnixSeconds;
                if (snapshot.history.some(sameKey)) return null; // First seen; not a global job identifier.
                snapshot = Object.freeze({...snapshot, history: Object.freeze(
                    [...snapshot.history.slice(1 - MAX_HISTORY_ENTRIES), observation])});
            }
            return kind;
        },
    });
}

module.exports = {createMaintenanceReports, decodeMaintenanceReport, MAX_HISTORY, MAX_HISTORY_ENTRIES};
