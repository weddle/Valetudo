"use strict";

const {decodeUtf8} = require("./StrictUtf8");
const {MAX_POSITION_BYTES, parsePositionReport} = require("../features/maps/current-position.cjs");
const {stockMapReport, stockRoomCollector} = require("../features/maps/stock-map-stream.cjs");

const {inflateMap} = require("./InflateMap");
const {project} = require("../wyze-map-replay.cjs");
const {isSavedPreview, MAX_SAVED_PREVIEW_CELLS, MAX_MAP_DIMENSION,
    MAX_COMPRESSED_MAP_BYTES, MAX_INFLATED_MAP_BYTES} = require("../features/maps/saved-preview-profile.cjs");

const MAX_STATUS_BYTES = 64 * 1024;
// Runtime admission policy; these are not firmware or Valetudo format limits.
const MAX_MAP_FIELDS = 128; // Aggregate scanned tags across supported messages.
const MAX_MAP_CELLS = 256 * 1024;
const MAX_PROJECTED_CELLS = 128 * 1024; // Two numbers per retained cell.
const MAX_PROJECTED_RUNS = 16 * 1024; // Three numbers per upstream RLE run.
const MAX_PIXEL_SIZE_CM = 100;
const statusMarkers = ["mode", "battary", "chargeState", "fault_code"];
// RobotApp mode values (0x3db4c / 0x41704): idle, global/area/room/spot cleaning, paused, returning.
const reportedModes = new Set([0, 1, 4, 5, 7, 9, 10, 11, 12, 13, 14, 25, 26, 27, 29, 30, 31, 32, 33, 35, 36, 37, 38, 40, 45, 46, 47, 48]);
const statusSources = Object.freeze(["requested-cache", "unsolicited-status"]);
const mapSources = Object.freeze({
    3: Object.freeze(["live-update", "forced-map", "cached-clean-result"]),
    4: Object.freeze(["query-class-snapshot", "saved-history"]),
});

const missing = Object.freeze({status: "missing"});
const invalid = Object.freeze({status: "invalid"});
const unobserved = Object.freeze({status: "unknown"});
const unknown = raw => Object.freeze({status: "unknown", raw: raw});
const ok = value => Object.freeze({status: "ok", value: value});
const inRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const word = value => inRange(value, 0, 0xffffffff);
const isTime = time => Number.isSafeInteger(time) && time >= 0;
const isBytes = payload => payload instanceof Uint8Array;
const numericField = (report, name, valid, known = _value => true) => {
    if (!Object.hasOwn(report, name)) {
        return missing;
    }
    const value = report[name];
    return !valid(value) ? invalid : known(value) ? ok(value) : unknown(value);
};

function parseSelectorOne(payload) {
    let text;
    if (typeof payload === "string" && payload.length <= MAX_STATUS_BYTES &&
        Buffer.byteLength(payload) <= MAX_STATUS_BYTES) {
        text = payload;
    } else if (isBytes(payload) && payload.length <= MAX_STATUS_BYTES) {
        text = decodeUtf8(payload);
    } else {
        throw new Error("Invalid status payload type/size");
    }
    const report = JSON.parse(text);
    if (!report || typeof report !== "object" || Array.isArray(report)) {
        throw new Error("Not an object");
    }
    return {report: report, byteLength: typeof payload === "string" ? Buffer.byteLength(payload) : payload.length};
}

function statusFields(report) {
    // Selector 1 also carries metadata, command notifications and pose JSON.
    // An ID by itself is not a work-status marker.
    if (!statusMarkers.some(key => Object.hasOwn(report, key))) {
        return null;
    }
    return Object.freeze({
        mode: numericField(report, "mode", word, value => reportedModes.has(value)),
        // Already normalized by RobotApp. No offset/fallback (telemetry replay).
        battary: numericField(report, "battary", value => inRange(value, 0, 100)),
        chargeState: numericField(report, "chargeState", word, value => value === 0 || value === 1),
        fault_code: numericField(report, "fault_code", value => inRange(value, -0x80000000, 0xffffffff), () => false),
        current_map_id: numericField(report, "current_map_id", word, value => value !== 0),
        batteryFull: unobserved,
    });
}

function configureProjection(options) {
    if (options === undefined) {
        return null;
    }
    const {flipY, floor, wall} = options ?? {};
    const isPalette = palette => palette instanceof Set && palette.size <= 256 &&
        [...palette].every(value => inRange(value, 0, 255));
    if (typeof flipY !== "boolean" || !isPalette(floor) || !isPalette(wall) ||
        [...floor].some(value => wall.has(value))) {
        throw new TypeError("mapProjection requires explicit flipY and disjoint floor/wall byte Sets");
    }
    return {flipY: flipY, floor: new Set(floor), wall: new Set(wall)};
}

const MAP_WIRES = Object.freeze({1: 0, 3: 2, 4: 2, 8: 2});
const STOCK_MAP_WIRES = Object.freeze({1: 0, 3: 2, 4: 2});
const HEADER_WIRES = Object.freeze({1: 0, 2: 0, 3: 0, 4: 5, 5: 5, 6: 5, 7: 5, 8: 5});
const RASTER_WIRES = Object.freeze({1: 2});
const ROBOT_WIRES = Object.freeze({3: 5, 4: 5, 5: 5});

// Runtime reader for the header/raster/optional robot pose subset of full
// RobotMap. Skip unknown fields in place; never build a generic field tree.
// Keep the budget shared across the inspected messages, counting unknown tags
// too. Unused length-delimited blobs are never traversed.
// The optional path has an independent bounded budget and cannot invalidate
// the raster merely because its singular field is duplicated or mistyped.
/**
 * @param {Buffer} bytes
 * @param {{[key: number]: number}} wires
 * @param {{remaining: number}} budget
 * @param {object} options
 * @param {number[]} [options.optionalFields]
 * @param {number} [options.repeatedField]
 * @param {(raw: Buffer) => void} [options.readRepeated]
 * @param {{field: number, read: (raw: Buffer) => void}} [options.optionalRepeated]
 * @param {(raw: Buffer) => void} [options.wallReader]
 */
function scanMapFields(bytes, wires, budget, {optionalFields = [], repeatedField, readRepeated, optionalRepeated, wallReader} = {}) {
    const result = [];
    let offset = 0;
    const varint = () => {
        let value = 0n;
        for (let shift = 0n; shift < 70n && offset < bytes.length; shift += 7n) {
            const byte = bytes[offset++];
            if (shift === 63n && byte > 1) {
                break;
            }
            value |= BigInt(byte & 127) << shift;
            if (byte < 128) {
                return value;
            }
        }
        throw new Error("Invalid map varint");
    };
    while (offset < bytes.length) {
        if (--budget.remaining < 0) {
            throw new Error("Map field budget exceeded");
        }
        const tag = varint();
        if (tag < 8n || tag > 0xffffffffn) {
            throw new Error("Invalid map tag");
        }
        const numberTag = Number(tag);
        const field = numberTag >>> 3;
        const wire = numberTag & 7;
        const wanted = Object.hasOwn(wires, field);
        if ((field === repeatedField && wire !== 2) ||
            (wanted && (wire !== wires[field] || result[field] !== undefined))) {
            throw new Error("Unexpected map field");
        }
        const optional = optionalFields.includes(field);
        if (optional && (wire !== 2 || result[field] !== undefined)) {
            result[field] = null;
        }
        if (field === 9 && wire !== 2) {
            wallReader?.(null);
        }
        if (field === optionalRepeated?.field && wire !== 2) {
            optionalRepeated.read(null);
        }
        if (wire === 0) {
            const value = varint();
            if (wanted) {
                if (value > 0xffffffffn) {
                    throw new Error("Invalid map scalar");
                }
                result[field] = Number(value);
            }
        } else {
            const length = wire === 2 ? Number(varint()) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
            if (length < 0 || length > bytes.length - offset) {
                throw new Error("Invalid map field length/wire");
            }
            if (field === 9 && wire === 2) {
                wallReader?.(bytes.subarray(offset, offset + length));
            }
            if (field === repeatedField) {
                readRepeated(bytes.subarray(offset, offset + length));
            }
            if (field === optionalRepeated?.field && wire === 2) {
                optionalRepeated.read(bytes.subarray(offset, offset + length));
            }
            if (optional && result[field] === undefined) {
                result[field] = bytes.subarray(offset, offset + length);
            }
            if (wanted) {
                if (wire === 2) {
                    result[field] = bytes.subarray(offset, offset + length);
                } else {
                    const value = bytes.readFloatLE(offset);
                    if (!Number.isFinite(value)) {
                        throw new Error("Nonfinite map scalar");
                    }
                    result[field] = value;
                }
            }
            offset += length;
        }
    }
    return result;
}

function liveRestrictions() {
    let list = [];
    const budget = {remaining: 512};
    return {
        read: function(bytes) {
            if (!list) {
                return;
            }
            try {
                if (!bytes || list.length >= 20) {
                    throw new Error("Invalid wall list");
                }
                const points = [];
                const r = scanMapFields(bytes, {1: 0, 2: 0, 3: 0}, budget, {
                    repeatedField: 4, readRepeated: function(raw) {
                        const [, x, y] = scanMapFields(raw, {1: 5, 2: 5}, budget);
                        if (x === undefined || y === undefined || points.length >= 4) {
                            throw new Error("Invalid wall point");
                        }
                        points.push(Object.freeze({x: x, y: y}));
                    }
                });
                if (![2, 4].includes(points.length)) {
                    throw new Error("Unsupported restriction");
                }
                list.push(Object.freeze({status: r[1], type: r[2], id: r[3], points: Object.freeze(points)}));
            } catch {
                list = null;
            }
        },
        result: () => list && Object.freeze(list)
    };
}

function decodeMap(payload, selector, attempt, stockTracking, shareInflated) {
    // Report only fixed stage codes, never exception text or native values.
    if (attempt) {
        attempt.failureStage = "inflate";
    }
    // Inflate exactly once and reject trailing bytes/concatenated zlib members.
    const buffer = inflateMap(payload, MAX_INFLATED_MAP_BYTES, attempt);
    shareInflated?.(buffer);
    const budget = {remaining: MAX_MAP_FIELDS};
    const stockRooms = stockTracking && selector !== 17 ? stockRoomCollector(scanMapFields) : null;
    if (attempt) {
        attempt.failureStage = "protobuf";
    }
    const stock = stockTracking && selector !== 17;
    const walls = liveRestrictions();
    const top = scanMapFields(buffer, stock ? STOCK_MAP_WIRES : MAP_WIRES, budget, selector !== 17 ?
        {optionalFields: stock ? [6, 7, 8, 13] : [6], wallReader: walls.read, optionalRepeated: stockRooms ? {field: 12, read: stockRooms.read} : undefined} : undefined);
    if (attempt) {
        attempt.failureStage = "header";
    }
    if (!Buffer.isBuffer(top[3])) {
        throw new Error("Missing map header");
    }
    const header = scanMapFields(top[3], HEADER_WIRES, budget);
    const [, id, width, height, minX, minY, maxX, maxY, resolution] = header;
    if (typeof width !== "number" || typeof height !== "number") {
        throw new Error("Missing map dimensions");
    }
    const cellCount = width * height;
    const savedPreview = isSavedPreview(selector, top[1]);
    const maxCells = savedPreview || (stockTracking && [3, 4, 13].includes(selector)) ?
        MAX_SAVED_PREVIEW_CELLS : MAX_MAP_CELLS;
    if (typeof id !== "number" || !inRange(width, 1, MAX_MAP_DIMENSION) || !inRange(height, 1, MAX_MAP_DIMENSION) ||
        cellCount > maxCells || ![minX, minY, maxX, maxY, resolution].every(Number.isFinite) ||
        resolution <= 0 || maxX < minX || maxY < minY || (savedPreview && (maxX === minX || maxY === minY))) {
        throw new Error("Invalid map header or cell budget exceeded");
    }
    if (attempt) {
        attempt.failureStage = "raster";
    }
    if (!Buffer.isBuffer(top[4])) {
        throw new Error("Missing map raster");
    }
    const pixels = scanMapFields(top[4], RASTER_WIRES, budget)[1];
    if (!Buffer.isBuffer(pixels) || pixels.length !== cellCount) {
        throw new Error("Invalid raster size");
    }
    let robot;
    // Optional stock pose metadata must not hide a usable native raster.
    if (Buffer.isBuffer(top[8])) {
        if (attempt) {
            attempt.failureStage = "pose";
        }
        try {
            const pose = scanMapFields(top[8], ROBOT_WIRES, stock ? {remaining: 12} : budget);
            const point = [pose[3], pose[4], pose[5]];
            if (!point.every(Number.isFinite)) {
                throw new Error("Invalid robot pose");
            }
            robot = point;
        } catch (err) {
            if (!stock) {
                throw err;
            }
        }
    }
    // Optional dock telemetry cannot invalidate a usable raster.
    let dock;
    if (Buffer.isBuffer(top[7])) {
        try {
            const fields = scanMapFields(top[7], {1: 5, 2: 5}, {remaining: 12});
            if (Number.isFinite(fields[1]) && Number.isFinite(fields[2])) {
                dock = [fields[1], fields[2]];
            }
        } catch { /* Omit malformed dock telemetry. */ }
    }
    return {id: id, type: top[1] ?? null, width: width, height: height, minX: minX, minY: minY, maxX: maxX, maxY: maxY, resolution: resolution, pixels: pixels, robot: robot,
        path: top[6], matrix: top[13], restrictions: walls.result(), dock: dock, hasPoseReport: Object.hasOwn(top, 8), stockRoomIds: stockRooms?.ids()};
}

function checkProjectionBudget({width, height, resolution, pixels}, {floor, wall}) {
    let cells = 0;
    let runs = 0;
    // RLE joins same-layer neighbors in one row only. Counts are unchanged
    // by reversing row order. No layer/coordinate allocation before admission.
    for (let y = 0; y < height; y++) {
        let previous = 0;
        for (let x = 0; x < width; x++) {
            const pixel = pixels[y * width + x];
            const layer = floor.has(pixel) ? 1 : wall.has(pixel) ? 2 : 0;
            if (layer !== 0 && (++cells > MAX_PROJECTED_CELLS ||
                (layer !== previous && ++runs > MAX_PROJECTED_RUNS))) {
                throw new Error("Map projection budget exceeded");
            }
            previous = layer;
        }
    }
    if (cells === 0 || Math.round(resolution * 100) > MAX_PIXEL_SIZE_CM) {
        throw new Error("No displayable map cells or unsuitable scale");
    }
}

function constructorOptions(decoded, projection) {
    checkProjectionBudget(decoded, projection);
    const {size, pixelSize, layers, entities} = project(decoded, projection);
    for (const layer of layers) {
        Object.freeze(layer.pixels);
        Object.freeze(layer);
    }
    for (const entity of entities) {
        Object.freeze(entity.points);
        Object.freeze(entity);
    }
    return Object.freeze({
        size: Object.freeze(size), pixelSize: pixelSize, layers: Object.freeze(layers), entities: Object.freeze(entities),
    });
}

// Synchronous, single-frame consumer. The transport owns framing and calls
// resetSession on connection boundaries before delivering frames for a new peer.
// Session numbers are local epochs only. Times are local arrivals, not sensor
// times or sequencing evidence. No command state is inferred here.
class ObservationStore {
    #session = 0;
    #status = null;
    #position = null;
    #map = null;
    #stockMap = null;
    preferHighDetail = true;
    #lastReportedMapId = null;
    #projection;
    #mapsEnabled;
    #stockTracking;
    #now;
    #captureEnabled;
    #captures = {preview: null, passive: null};
    #rawCapture = null;
    #captureSequence = 0;
    #lastCaptureAttempt = null;

    /**
     * @param {object} options
     * @param {{flipY: boolean, floor: Set<number>, wall: Set<number>}} [options.mapProjection]
     * @param {boolean} [options.mapsEnabled]
     * @param {boolean} [options.mapCapture]
     * @param {boolean} [options.stockTracking]
     * @param {() => number} [options.now]
     */
    constructor({mapProjection, mapsEnabled = true, mapCapture = false, stockTracking = false, now = Date.now} = {}) {
        if (typeof now !== "function") {
            throw new TypeError("now must be a function");
        }
        if (typeof mapsEnabled !== "boolean") {
            throw new TypeError("mapsEnabled must be a boolean");
        }
        if (typeof mapCapture !== "boolean") {
            throw new TypeError("mapCapture must be a boolean");
        }
        this.#captureEnabled = mapCapture;
        this.#mapsEnabled = mapsEnabled;
        this.#stockTracking = stockTracking === true;
        this.#now = now;
        this.#projection = configureProjection(mapProjection);
    }

    get mapsEnabled() {
        return this.#mapsEnabled;
    }
    get mapCaptureEnabled() {
        return this.#captureEnabled;
    }

    resetSession() {
        this.#session++;
        this.#status = null;
        this.#position = null;
        this.#map = null;
        this.#stockMap = null;
        this.#lastReportedMapId = null;
        this.#captures = {preview: null, passive: null};
        this.#rawCapture = null;
        this.#captureSequence = 0;
        this.#lastCaptureAttempt = null;
    }

    // Explicit diagnostic read: bytes never enter ordinary snapshots/events.
    // One native payload and two validated rasters; caller receives copies.
    mapCaptureSnapshot() {
        return structuredClone({enabled: this.#captureEnabled, session: this.#session,
            preview: this.#captures.preview, passive: this.#captures.passive,
            raw: this.#rawCapture, lastAttempt: this.#lastCaptureAttempt});
    }

    #capture(decoded, selector, receivedAt) {
        const preview = isSavedPreview(selector, decoded.type);
        const histogram = Array(256).fill(0);
        for (const value of decoded.pixels) {
            histogram[value]++;
        }
        // Exclude the raster, track and room metadata from the retained header.
        const {pixels, robot, ...header} = decoded;
        delete header.path;
        delete header.dock;
        delete header.stockRoomIds;
        this.#captures[preview ? "preview" : "passive"] = {
            sequence: ++this.#captureSequence, selector: selector, receivedAt: receivedAt, session: this.#session,
            provenance: preview ? "saved-preview" : "ambiguous",
            correlation: "unverified", sourceFreshness: "unverified",
            header: header, robot: robot ? [...robot] : null, histogram: histogram,
            // Copy only raster bytes; do not retain the inflated protobuf slab.
            pixels: Uint8Array.from(pixels), encoding: "raw-u8-row-major",
            orientation: "unconfigured", palette: "unconfigured",
        };
        this.#lastCaptureAttempt = {selector: selector, receivedAt: receivedAt, status: "captured"};
    }

    // Diagnostic only: not an event, a map entity or a sensor timestamp.
    positionSnapshot(now = this.#now()) {
        const position = this.#position;
        return position && {...position,
            ageMs: isTime(now) && now >= position.receivedAt ? now - position.receivedAt : null};
    }

    // Returns {kind: "status"|"position"|"map"|"map-capture"|"ignored"|"invalid", reason?: string}.
    // A malformed frame does not replace the last accepted observation.
    ingestFrame(frame, receivedAt = this.#now(), sharePreviewInflated) {
        const {selector, payload} = frame ?? {};
        if (!isTime(receivedAt)) {
            return {kind: "invalid", reason: "arrival-time"};
        }
        if (selector === 1) {
            let decoded;
            try {
                decoded = parseSelectorOne(payload);
            } catch {
                return {kind: "invalid", reason: "status-payload"};
            }
            const {report, byteLength} = decoded;
            if (Object.hasOwn(report, "current_position")) {
                try {
                    if (byteLength > MAX_POSITION_BYTES) {
                        throw new Error("Position payload too large");
                    }
                    const fields = parsePositionReport(report);
                    this.#position = {selector: selector, session: this.#session, receivedAt: receivedAt,
                        sampledAt: null, provenance: "position-reply-or-push", sourceFreshness: "unverified",
                        correlation: "unverified", fields: fields};
                    return {kind: "position"};
                } catch {
                    return {kind: "invalid", reason: "position-payload"};
                }
            }
            const fields = statusFields(report);
            if (!fields) {
                return {kind: "ignored", reason: "non-status-json"};
            }
            this.#status = {
                selector: selector, session: this.#session, receivedAt: receivedAt, grade: "cache",
                provenance: "ambiguous", possibleSources: statusSources, fields: fields,
            };
            if (fields.current_map_id.status === "ok") {
                this.#lastReportedMapId = fields.current_map_id.value;
                if (this.#map && this.#map.mapId !== this.#lastReportedMapId) {
                    this.#map = null;
                }
            }
            return {kind: "status"};
        }

        const stockOnly = selector === 13; // Direct, one-shot upload of the ordinary snapshot body.
        const previewOnly = this.#captureEnabled && selector === 17;
        if (selector !== 3 && selector !== 4 && !stockOnly && !previewOnly) {
            return {kind: "ignored", reason: "selector"};
        }
        if (!this.#mapsEnabled) {
            return {kind: "ignored", reason: "maps-disabled"};
        }
        const attempt = this.#captureEnabled ? {selector: selector, receivedAt: receivedAt, status: "invalid", reason: "map-payload"} : null;
        let decoded;
        let options = null;
        try {
            if (attempt) {
                this.#lastCaptureAttempt = attempt;
                // Don't make earlier bytes look like a newer oversized response.
                this.#rawCapture = null;
                attempt.failureStage = "payload-type";
            }
            if (!isBytes(payload)) {
                throw new Error("Invalid map payload type");
            }
            if (attempt) {
                attempt.failureStage = "compressed-size";
            }
            if (payload.length === 0 || payload.length > MAX_COMPRESSED_MAP_BYTES) {
                throw new Error("Invalid map payload size");
            }
            if (attempt) {
                // Copy only the original payload, not the transport backing slab.
                this.#rawCapture = {selector: selector, receivedAt: receivedAt, session: this.#session, byteLength: payload.length,
                    encoding: "native-map-payload", payload: Uint8Array.from(payload)};
            }
            decoded = decodeMap(payload, selector, attempt, this.#stockTracking, previewOnly ? sharePreviewInflated : undefined);
        } catch {
            return {kind: "invalid", reason: "map-payload-or-projection"};
        }
        if (this.#captureEnabled) {
            this.#capture(decoded, selector, receivedAt);
        }
        // Capture is independent of display identity and palette admission. A
        // saved preview never replaces the passive publication or unlocks control.
        if (previewOnly) {
            return {kind: "map-capture"};
        }
        // Keep the stock report independent of the cached status ID and
        // custom palette. Consumers match against their displayed exact grid.
        const previousStock = this.#stockMap;
        const reportedId = this.#lastReportedMapId;
        // A result/history packet for a different saved floor must not evict
        // the displayed floor or renew its receipt time. This is a display
        // guard only; the status cache does not prove localization or freshness.
        const foreignFloor = this.#stockTracking && reportedId !== null && decoded.id > 0 && decoded.id !== reportedId &&
            previousStock && (previousStock.mapId === reportedId || previousStock.mapId === 0);
        if (!foreignFloor) {
            this.#stockMap = stockMapReport(decoded, selector, this.#session, receivedAt, scanMapFields, this.#stockTracking, this.preferHighDetail);
        }
        const stockMapChanged = previousStock !== this.#stockMap;
        if (stockOnly) {
            return {kind: this.#captureEnabled ? "map-capture" : "stock-map",
                ...(this.#stockTracking && stockMapChanged ? {stockMapChanged: stockMapChanged} : {})};
        }
        try {
            if (this.#lastReportedMapId !== null && decoded.id !== this.#lastReportedMapId) {
                // Do not evict the last matching map merely because an unrelated
                // history/result payload arrives. A conflicting status does evict it.
                return {kind: "ignored", reason: "map-id-mismatch", ...(stockMapChanged ? {stockMapChanged: stockMapChanged} : {})};
            }
            if (this.#projection && decoded.width * decoded.height <= MAX_MAP_CELLS) {
                options = constructorOptions(decoded, this.#projection);
            }
        } catch {
            return {kind: "invalid", reason: "map-payload-or-projection", ...(stockMapChanged ? {stockMapChanged: stockMapChanged} : {})};
        }
        this.#map = {
            selector: selector, session: this.#session, receivedAt: receivedAt, provenance: "ambiguous",
            possibleSources: mapSources[selector], mapId: decoded.id,
            width: decoded.width, height: decoded.height, resolution: decoded.resolution,
            restrictions: decoded.restrictions,
            projectionStatus: options ? "configured" : "unconfigured", constructorOptions: options,
        };
        return {kind: "map", ...(this.#stockTracking && stockMapChanged ? {stockMapChanged: stockMapChanged} : {})};
    }

    snapshot(now = this.#now()) {
        const withAge = record => record && {
            ...record, ageMs: isTime(now) && now >= record.receivedAt ? now - record.receivedAt : null,
        };
        const map = withAge(this.#map);
        if (map) {
            // The latest status may omit or invalidate the ID. Keep the last
            // usable ID as a mismatch guard, not as current positive evidence.
            const observed = this.#status?.fields.current_map_id;
            map.identity = observed?.status === "ok" && observed.value === map.mapId ? "reported-match" : "unconfirmed";
        }
        return {session: this.#session, status: withAge(this.#status), map: map,
            ...(this.#stockMap ? {stockMap: withAge(this.#stockMap)} : {})};
    }
}

module.exports = {
    ObservationStore: ObservationStore, MAX_STATUS_BYTES: MAX_STATUS_BYTES, MAX_COMPRESSED_MAP_BYTES: MAX_COMPRESSED_MAP_BYTES, MAX_INFLATED_MAP_BYTES: MAX_INFLATED_MAP_BYTES,
    MAX_MAP_FIELDS: MAX_MAP_FIELDS, MAX_MAP_CELLS: MAX_MAP_CELLS, MAX_PROJECTED_CELLS: MAX_PROJECTED_CELLS, MAX_PROJECTED_RUNS: MAX_PROJECTED_RUNS,
};
