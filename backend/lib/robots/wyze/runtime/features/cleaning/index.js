"use strict";

const {decodeUtf8} = require("../../lib/StrictUtf8");

const FAN_PRESETS = Object.freeze({low: 2, medium: 1, high: 0});
const FAN_READ = Object.freeze(["high", "medium", "low", "off"]);
const CTRL = Object.freeze({fan: 1, carpet: 5, mapMemory: 6});
const ROOM_LIMIT = 50;
const ZONE_LIMIT = 20; // (0x73c - 12) / 92; firmware may refuse otherwise valid subsets.
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const time = v => integer(v, 0, Number.MAX_SAFE_INTEGER);
const own = (obj, key) => Object.hasOwn(obj, key);
const field = f => f?.status === "ok" ? f.value : undefined;
const reject = (code, message) => {
    throw Object.assign(new Error(message), {code: code});
};

function buildPreferenceRead(kind) {
    if (typeof kind !== "string" || !own(CTRL, kind)) {
        throw new TypeError("Unknown cleaning preference");
    }
    return {cmd: "get_preference", ctrltype: CTRL[kind]};
}

// These are N-class native config writes, never a substitute for a volatile setting.
function buildPreferenceWrite(kind, value) {
    if (kind === "fan" && typeof value === "string" && own(FAN_PRESETS, value)) {
        return {cmd: "set_preference", ctrltype: 1, value: FAN_PRESETS[value]};
    }
    if (kind === "carpet" && typeof value === "boolean") {
        return {cmd: "set_preference", ctrltype: 5, value: Number(value)};
    }
    throw new TypeError("Unknown or unsupported cleaning preference value");
}

function decodePreferenceFrame(frame) {
    let {selector, payload} = frame ?? {};
    if (selector !== 1) {
        return null;
    }
    try {
        if (typeof payload === "string") {
            if (payload.length > 256 || Buffer.byteLength(payload) > 256) {
                return null;
            }
        } else {
            if (!(payload instanceof Uint8Array) || payload.length > 256) {
                return null;
            }
            payload = decodeUtf8(payload);
        }
        const data = JSON.parse(payload);
        if (!data || Array.isArray(data) || typeof data !== "object" || Object.keys(data).length !== 2 ||
            !own(data, "count") || !time(data.count)) {
            return null;
        }
        if (own(data, "eco_mode") && integer(data.eco_mode, -0x80000000, 0x7fffffff)) {
            return Object.freeze({kind: "fan", raw: data.eco_mode, value: FAN_READ[data.eco_mode] ?? null});
        }
        // Raw stock cache word only. Do not infer boolean semantics or expose a setter.
        if (own(data, "memory_map") && integer(data.memory_map, -0x80000000, 0x7fffffff)) {
            return Object.freeze({kind: "mapMemory", raw: data.memory_map, value: null});
        }
        if (own(data, "carpet_turbo") && integer(data.carpet_turbo, -0x80000000, 0x7fffffff)) {
            return Object.freeze({kind: "carpet", raw: data.carpet_turbo,
                value: data.carpet_turbo === 0 ? false : data.carpet_turbo === 1 ? true : null});
        }
    } catch { /* malformed selector-1 frames are not cleaning preferences */ }
    return null;
}

/**
 * @param {{session: number}} previous
 * @param {object} frame
 * @param {{session?: number, receivedAt?: number, sequence?: number}} receipt
 */
function reducePreference(previous, frame, {session, receivedAt, sequence} = {}) {
    if (!time(session) || !time(receivedAt) || !time(sequence)) {
        throw new TypeError("Invalid preference receipt metadata");
    }
    if (previous?.session > session) {
        return previous;
    } // Late report from a retired local epoch.
    const state = previous?.session === session ? previous : Object.freeze({session: session, fan: null, carpet: null});
    const report = decodePreferenceFrame(frame);
    // Local socket order is independent of wall-clock adjustments and the
    // stock count field does not establish a fresh sample or a write outcome.
    if (!report || (state[report.kind]?.sequence ?? -1) >= sequence) {
        return state;
    }
    return Object.freeze({...state, [report.kind]: Object.freeze({...report, receivedAt: receivedAt, sequence: sequence,
        grade: "cache", sourceFreshness: "unverified", outcome: "unconfirmed"})});
}

function geometryKey(geometry) {
    const {session, mapId, generation} = geometry ?? {};
    if (!(time(session) && integer(mapId, 1, 0xffffffff) && time(generation))) {
        reject("ERR_CLEANING_MAP", "A positive active map ID and local generation are required");
    }
    return Object.freeze({session: session, mapId: mapId, generation: generation});
}

function sameGeometry(a, b) {
    return !!a && !!b && a.session === b.session && a.mapId === b.mapId && a.generation === b.generation;
}

/**
 * @typedef {{session: number, mapId: number, generation: number}} GeometryKey
 * @typedef {{session: number, receivedAt: number, sourceFreshness: string, fields: {[key: string]: {status: string, value: number}}}} MotionStatus
 * @param {object} context
 * @param {{status: MotionStatus, session: number, map: GeometryKey & {receivedAt: number}}} [context.snapshot]
 * @param {GeometryKey & {receivedAt: number, provenance: string}} [context.geometry]
 * @param {GeometryKey} [context.selectedGeometry]
 * @param {number} [context.now]
 * @param {number} [context.maxAgeMs]
 */
function admitGeometry({snapshot, geometry, selectedGeometry, now, maxAgeMs} = {}) {
    const key = geometryKey(geometry);
    const status = snapshot?.status;
    const freshArrival = receivedAt => time(receivedAt) && receivedAt <= now && now - receivedAt <= maxAgeMs;
    if (!(time(now) && integer(maxAgeMs, 1, 179999))) {
        throw new TypeError("Invalid cleaning freshness budget");
    }
    if (!sameGeometry(key, selectedGeometry) || geometry.provenance !== "verified-active" ||
        snapshot?.session !== key.session || snapshot?.map?.session !== key.session ||
        snapshot.map.mapId !== key.mapId || snapshot.map.generation !== key.generation ||
        status?.session !== key.session || field(status.fields?.current_map_id) !== key.mapId ||
        !freshArrival(geometry.receivedAt) || !freshArrival(snapshot.map.receivedAt) || !freshArrival(status.receivedAt)) {
        reject("ERR_CLEANING_MAP", "Selected geometry is stale or not attributable to the active map generation");
    }
    if (field(status.fields?.mode) !== 0 || field(status.fields?.fault_code) !== 0 ||
        status.sourceFreshness !== "verified") {
        reject("ERR_CLEANING_MOTION", "A verified fresh, idle, fault-free work report is required");
    }
    return key;
}

function iterations(options) {
    if (Reflect.ownKeys(options).some(key => key !== "iterations" && key !== "customOrder")) {
        reject("ERR_CLEANING_OPTIONS", "Unrecognized targeted-cleaning option");
    }
    if (options.iterations !== undefined && options.iterations !== 1 ||
        options.customOrder !== undefined && options.customOrder !== false) {
        reject("ERR_CLEANING_OPTIONS", "Only one pass and native ordering are supported");
    }
}

function boundedList(items, limit, kind) {
    if (!Array.isArray(items) || items.length < 1 || items.length > limit) {
        reject("ERR_CLEANING_BOUNDS", "Invalid " + kind + " list length");
    }
    for (let i = 0; i < items.length; i++) {
        if (!own(items, i)) {
            reject("ERR_CLEANING_BOUNDS", "Sparse " + kind + " list");
        }
    }
}

/**
 * @param {{segmentIds?: string[], iterations?: number, customOrder?: boolean}} selection
 * @param {object} context
 */
function buildRoomStart({segmentIds, ...options} = {}, context) {
    iterations(options);
    boundedList(segmentIds, ROOM_LIMIT, "room");
    admitGeometry(context);
    if (!(context.geometry.nativeRoomIds instanceof Map)) {
        throw new TypeError("Missing active room ID mapping");
    }
    const ids = segmentIds.map(segmentId => {
        if (typeof segmentId !== "string" || !integer(segmentId.length, 1, 128)) {
            throw new TypeError("Room ID must be an exact map segment string");
        }
        const nativeId = context.geometry.nativeRoomIds.get(segmentId);
        if (!integer(nativeId, 1, 255)) {
            reject("ERR_CLEANING_ROOM", "Unknown or unrepresentable native room ID");
        }
        return nativeId;
    });
    if (new Set(ids).size !== ids.length) {
        reject("ERR_CLEANING_ROOM", "Duplicate native room IDs");
    }
    // Even a one-room selection is ambiguous if an unselected segment
    // resolves to the same native room. Check the active roster, not just
    // the requested list, before producing a room command.
    const selected = new Set(segmentIds);
    const nativeSelection = new Set(ids);
    for (const [segmentId, nativeId] of context.geometry.nativeRoomIds) {
        if (!selected.has(segmentId) && nativeSelection.has(nativeId)) {
            reject("ERR_CLEANING_ROOM", "Selected native room aliases another segment");
        }
    }
    return {cmd: "set_room_clean", rooms_id: ids, value: 1, vacuum_mop_mode: 0};
}

const inside = (v, min, max) => Number.isFinite(v) && Number.isFinite(min) && Number.isFinite(max) && v >= min && v <= max;
function rectangle(corners, bounds, convert) {
    if (corners.some(p => !inside(p?.x, bounds.minX, bounds.maxX) || !inside(p?.y, bounds.minY, bounds.maxY))) {
        reject("ERR_CLEANING_ZONE", "Non-finite or out-of-map zone");
    }
    const xs = [...new Set(corners.map(p => p.x))].sort((a, b) => a - b);
    const ys = [...new Set(corners.map(p => p.y))].sort((a, b) => a - b);
    if (xs.length !== 2 || ys.length !== 2) {
        reject("ERR_CLEANING_ZONE", "Degenerate or sloped zone");
    }
    const [x0, x1] = xs, [y0, y1] = ys;
    const code = p => 2 * Number(p.x === x1) + Number(p.y === y1);
    const steps = corners.map(code);
    if (new Set(steps).size !== 4 || steps.some((step, i) => (step ^ steps[(i + 1) % 4]) === 3)) {
        reject("ERR_CLEANING_ZONE", "Only a simple axis-aligned rectangle is supported");
    }
    if (!convert) {
        return;
    }
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => convert(x, y));
}

// Polygon order is normalized in the *native* frame, after the parent-supplied
// projection. No identity transform or assumed metres/centimetres conversion.
/**
 * @param {{zones?: {points: Record<string, {x: number, y: number}>}[], iterations?: number, customOrder?: boolean}} selection
 * @param {object} context
 */
function buildZoneStart({zones, ...options} = {}, context) {
    iterations(options);
    boundedList(zones, ZONE_LIMIT, "zone");
    admitGeometry(context);
    const {uiBounds, nativeBounds, toNative} = context.geometry;
    if (!uiBounds || !nativeBounds || typeof toNative !== "function") {
        throw new TypeError("Missing verified zone transform");
    }
    const areas = zones.map(zone => {
        const input = ["pA", "pB", "pC", "pD"].map(k => zone?.points?.[k]);
        const transformed = rectangle(input, uiBounds, (x, y) => {
            const p = toNative({x: x, y: y});
            if (!inside(p?.x, nativeBounds.minX, nativeBounds.maxX) || !inside(p?.y, nativeBounds.minY, nativeBounds.maxY)) {
                reject("ERR_CLEANING_ZONE", "Native coordinate outside projected map");
            }
            return {x: p.x, y: p.y};
        });
        // Quantization must neither hide skew nor collapse or move the requested rectangle out of bounds.
        const quantized = rectangle(transformed, nativeBounds, (x, y) => {
            const x32 = Math.fround(x) + 0, y32 = Math.fround(y) + 0; // Normalize negative zero as JSON does.
            if (Math.hypot(x - 1100, y - 1100) <= 1 || Math.hypot(x32 - 1100, y32 - 1100) <= 1) {
                reject("ERR_CLEANING_ZONE", "Native area point matches the Everest invalid-pose sentinel");
            }
            return {x: x32, y: y32};
        });
        return {PointList: rectangle(quantized, nativeBounds, (PointX, PointY) => ({PointX: PointX, PointY: PointY}))};
    });
    return {cmd: "set_area_clean", areas: areas, type: 6, value: 1, vacuum_mop_mode: 0};
}

module.exports = {FAN_PRESETS: FAN_PRESETS, ROOM_LIMIT: ROOM_LIMIT, ZONE_LIMIT: ZONE_LIMIT, buildPreferenceRead: buildPreferenceRead, buildPreferenceWrite: buildPreferenceWrite,
    decodePreferenceFrame: decodePreferenceFrame, reducePreference: reducePreference, geometryKey: geometryKey, sameGeometry: sameGeometry, admitGeometry: admitGeometry, buildRoomStart: buildRoomStart, buildZoneStart: buildZoneStart};
