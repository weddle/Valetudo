"use strict";

const {isDisplayRoomLabel} = require("./room-label.cjs");
const {ORIENTATION, savedGrid, worldToDisplay} = require("./saved-grid-projection.cjs");
const {MAX_SAVED_DISPLAY_RUNS} = require("./saved-current-display.cjs");

// Local display limits, not firmware maxima. No history ring, incremental
// append, downsampling, extrapolation, or merging across native packets.
const MAX_STOCK_PATH_POINTS = 8192;
const MAX_STOCK_PATH_SEGMENTS = 64;
const MAX_STOCK_PATH_FIELDS = 5 * MAX_STOCK_PATH_POINTS + 64;
const GRID_KEYS = ["width", "height", "minX", "minY", "maxX", "maxY", "resolution"];
const PATH_WIRES = Object.freeze({1: 0, 3: 0});
const POINT_WIRES = Object.freeze({1: 0, 2: 5, 3: 5});
const ROOM_WIRES = Object.freeze({1: 0});
const ROOM_NAME_WIRES = Object.freeze({2: 2});
const {decodeUtf8} = require("../../lib/StrictUtf8.js");
const MAX_ROOM_FIELDS = 512;
const sentinel = (x, y) => Math.abs(x - 1100) <= 1 && Math.abs(y - 1100) <= 1;
const displayPoint = (grid, x, y) => sentinel(x, y) ? null : worldToDisplay(grid, x, y);

// RobotMap field 6: DeviceHistoryPoseInfo; field 2 repeats the unpacked
// DeviceCoverPointDataInfo messages. See planning/everest-semantic-next.md.
// The producer-dependent marker is not a count or a sequence. Flag zero is
// not an invalid coordinate; the flag controls raster coverage on one producer
// but does not establish the stock line style. Show only the reported trail.
function readPath(bytes, grid, scanFields) {
    if (!bytes) return null;
    const budget = {remaining: MAX_STOCK_PATH_FIELDS};
    const segments = [];
    let count = 0, current = [];
    const endSegment = () => {
        if (current.length >= 4) {
            if (segments.length === MAX_STOCK_PATH_SEGMENTS) throw new Error("Path segment budget exceeded");
            segments.push(Object.freeze(current));
        }
        current = [];
    };
    try {
        const metadata = scanFields(bytes, PATH_WIRES, budget, {repeatedField: 2, readRepeated: item => {
            if (++count > MAX_STOCK_PATH_POINTS) throw new Error("Path point budget exceeded");
            const [, flag, x, y] = scanFields(item, POINT_WIRES, budget);
            if (flag === undefined || flag > 255 || x === undefined || y === undefined) {
                throw new Error("Invalid native path point");
            }
            const p = displayPoint(grid, x, y);
            if (!p) endSegment(); // never bridge an omitted point
            else if (current.at(-2) !== p[0] || current.at(-1) !== p[1]) current.push(p[0], p[1]);
        }});
        endSegment();
        return segments.length ? Object.freeze({marker: metadata[1] ?? null, pathType: metadata[3] ?? null,
            segments: Object.freeze(segments)}) : null;
    } catch {
        return null; // Optional telemetry must not poison geometry or retain the previous trail.
    }
}

// RobotMap field 12 repeats RoomDataInfo (same wire contract as saved preview).
// Keep bounded display names with their packet-local IDs. A malformed name
// does not invalidate the room ID, and a bad ID list supplies no room bindings.
function stockRoomCollector(scanFields) {
    const ids = new Map();
    const budget = {remaining: MAX_ROOM_FIELDS};
    let valid = true;
    return {
        read(bytes) {
            if (!valid) return;
            if (!bytes) { valid = false; return; }
            try {
                const [, id] = scanFields(bytes, ROOM_WIRES, budget);
                if (!id || ids.has(id)) throw new Error("Invalid room ID");
                let label;
                if (id >= 10 && id <= 59) {
                    try {
                        const raw = scanFields(bytes, ROOM_NAME_WIRES, {remaining: 32})[2];
                        if (raw?.length && raw.length <= 512) {
                            // A leading BOM is part of these native label bytes.
                            const value = decodeUtf8(raw, {ignoreBOM: true});
                            // Explicit Cc/Cf ranges: the target has no ICU property tables.
                            if (isDisplayRoomLabel(value)) label = value;
                        }
                    } catch { /* Keep the segment ID without a name. */ }
                }
                ids.set(id, label);
            } catch {
                valid = false;
            }
        },
        ids: () => valid ? ids : null,
    };
}

// Evidence: Everest live worker 0x24dfdc and clean-result writer 0x284398
// share binarization 0x2efcb0, optional literal room fill 0x2f1a9c and
// coverage writer 0x2f0a94..cc. See planning/everest-semantic-next.md.
// Project the common floor classes (1, its covered form 2, and the
// traced room range 10..59 / +50 with an ID in this frame). Both known
// stock writers use the same palette, but the selectors cannot distinguish
// live from replay. These display labels do not verify room identity,
// coverage, or geometry for commands. No guessed walls or RGB.
function projectStockRaster(pixels, grid, roomIds, semantic = false) {
    const createLayer = (type, metaData) => ({type, metaData, compressedPixels: [], count: 0,
        sumX: 0, sumY: 0, minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity});
    const floor = createLayer("floor", {});
    const layers = [floor];
    const byByte = Array(256).fill(null);
    byByte[1] = byByte[2] = floor;
    if (semantic) {
        const wall = createLayer("wall", {});
        layers.push(wall);
        // Bumper contacts, cliff returns and laser obstacles are all non-floor.
        byByte[252] = byByte[253] = byByte[254] = wall;
    }
    const coveredByte = new Uint8Array(256);
    // insertArea writes the low byte of the ID. An out-of-domain ID never
    // creates a segment, but can conflict with an eligible room byte or
    // its covered form. Preserve that part of the silhouette as floor.
    const aliases = new Set();
    for (const id of roomIds?.keys() ?? []) {
        if (id < 10 || id > 59) aliases.add(id & 255);
    }
    coveredByte[2] = Number(!aliases.has(2));
    for (let id = 10; id <= 59; id++) {
        if (!roomIds?.has(id)) continue;
        const name = roomIds.get(id);
        const segment = aliases.has(id) ? floor : createLayer("segment", {segmentId: String(id), ...(name ? {name} : {})});
        if (segment !== floor) layers.push(segment);
        byByte[id] = segment;
        byByte[id + 50] = aliases.has(id + 50) ? floor : segment;
        coveredByte[id + 50] = Number(!aliases.has(id) && !aliases.has(id + 50));
    }
    const {width, height, pixelSize, widthCm, heightCm} = grid;
    let runs = 0, coveredCells = 0;
    for (let y = 0; y < height; y++) {
        const start = (height - 1 - y) * width;
        for (let x = 0; x < width;) {
            const x0 = x++;
            const layer = byByte[pixels[start + x0]];
            if (!layer) continue;
            // Adjacent bytes in the same layer coalesce (including a room
            // and its covered form). All layers share one run budget.
            coveredCells += coveredByte[pixels[start + x0]];
            while (x < width && byByte[pixels[start + x]] === layer) {
                coveredCells += coveredByte[pixels[start + x++]];
            }
            if (++runs > MAX_SAVED_DISPLAY_RUNS) return null;
            const last = x - 1, length = x - x0;
            layer.compressedPixels.push(x0, y, length);
            layer.count += length;
            layer.sumX += (x0 + last) * length / 2;
            layer.sumY += y * length;
            layer.minX = Math.min(layer.minX, x0);
            layer.maxX = Math.max(layer.maxX, last);
            layer.minY = Math.min(layer.minY, y);
            layer.maxY = Math.max(layer.maxY, y);
        }
    }
    if (!runs) return null;
    const axis = (min, max, sum, count) => Object.freeze({min, max, mid: Math.round((min + max) / 2), avg: Math.round(sum / count)});
    const projected = layers.filter(layer => layer.count).map(l => Object.freeze({type: l.type,
        metaData: Object.freeze(l.metaData), compressedPixels: Object.freeze(l.compressedPixels),
        dimensions: Object.freeze({pixelCount: l.count, x: axis(l.minX, l.maxX, l.sumX, l.count),
            y: axis(l.minY, l.maxY, l.sumY, l.count)})}));
    return Object.freeze({size: Object.freeze({x: widthCm, y: heightCm}), pixelSize, orientation: ORIENTATION,
        layers: Object.freeze(projected),
        ...(coveredCells ? {coverage: Object.freeze({markedAreaCm2: coveredCells * pixelSize ** 2,
            source: semantic ? "open-robot-raster" : "stock-raster", sourceFreshness: "unverified"})} : {})});
}

// Project only a complete WVC2 v1 sidecar registered to this packet's 5 cm
// base grid. Never change the command grid, entity coordinates or map identity.
function projectHighDetail(map, grid, scanFields) {
    if (!map.matrix || grid.pixelSize !== 5) return null;
    let matrix;
    try {
        matrix = scanFields(map.matrix, {1: 2}, {remaining: 4})[1];
    } catch {
        return null;
    }
    const width = grid.width * 2, height = grid.height * 2;
    const cells = width * height;
    if (cells > 720000 || matrix?.length !== 22 + cells ||
        matrix.readUInt32LE(0) !== 0x32435657 || matrix[4] !== 1 || matrix[5] !== 2 ||
        matrix.readUInt16LE(6) !== width || matrix.readUInt16LE(8) !== height ||
        matrix.readFloatLE(10) !== grid.minX || matrix.readFloatLE(14) !== grid.minY ||
        matrix.readFloatLE(18) !== Math.fround(0.025)) return null;
    const pixels = matrix.subarray(22);
    for (let i = 0; i < pixels.length; i++) {
        const b = pixels[i];
        if (b > 2 && !(b >= 10 && b <= 109) && !(b >= 252 && b <= 254)) return null;
    }
    return projectStockRaster(pixels, {...grid, width, height, pixelSize: 2.5}, map.stockRoomIds, true);
}

// Consume already validated RobotMap data from ObservationStore's single inflate
// and field scan. Neither raw raster storage nor the inflated slab is retained.
function stockMapReport(map, selector, session, receivedAt, scanFields, stockTracking, preferHighDetail = true) {
    // Zero is explicitly emitted by the stock live worker when no metadata
    // ID is available (0x24dfdc), and by the result exporter when its saved
    // ID guard fails. It can display its own grid but cannot bind to a floor.
    // The live worker also copies HalfRobotMap.type to RobotMap.type, and
    // can emit type 3 without history. Selector 17, not type alone, separates
    // the saved exporter; ObservationStore never sends selector 17 here.
    if (!stockTracking && (map.id === 0 || map.type === 3)) return null;
    const grid = savedGrid(map);
    if (!grid) return null;
    const header = Object.freeze(Object.fromEntries(GRID_KEYS.map(key => [key, map[key]])));
    const path = readPath(map.path, grid, scanFields);
    // The embedded pose shares the packet's coordinate convention, not its
    // freshness: a clean-result replay may substitute a dock-derived pose.
    const pose = map.robot ? displayPoint(grid, map.robot[0], map.robot[1]) : null;
    const dock = map.dock ? displayPoint(grid, map.dock[0], map.dock[1]) : null;
    const hd = stockTracking && preferHighDetail ? projectHighDetail(map, grid, scanFields) : null;
    const raster = hd ?? (stockTracking ? projectStockRaster(map.pixels, grid, map.stockRoomIds) : undefined);
    return Object.freeze({mapId: map.id, selector, session, receivedAt, grid: header, restrictions: map.restrictions, orientation: ORIENTATION,
        provenance: "ambiguous", sourceFreshness: "unverified", path, pose, ...(stockTracking ? {raster, dock, hasDockCoordinates: map.dock !== undefined, hasPoseReport: map.hasPoseReport} : {})});
}

// Same session, positive ID and exactly matching wire geometry. Compatibility
// is numerical only; it does not verify physical registration or authorize any
// command. Do not compare rounded Valetudo sizes instead of original headers.
function stockMapMatchesSaved(report, saved) {
    return !!(report && saved?.provenance === "saved-current" && report.session === saved.session &&
        report.mapId > 0 && report.mapId === saved.mapId && report.orientation === ORIENTATION &&
        saved.constructorOptions?.orientation === ORIENTATION && saved.grid &&
        GRID_KEYS.every(key => Number.isFinite(report.grid?.[key]) && report.grid[key] === saved.grid[key]));
}

module.exports = {stockMapReport, stockMapMatchesSaved, stockRoomCollector,
    MAX_STOCK_PATH_POINTS, MAX_STOCK_PATH_SEGMENTS, MAX_STOCK_PATH_FIELDS};
