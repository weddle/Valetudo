"use strict";
const {inflateMap} = require("./lib/InflateMap");

// Full RobotMap only. No socket, transport, or hardware control.
function fields(bytes) {
    let offset = 0;
    function varint() {
        let result = 0n;
        for (let i = 0; i < 10 && offset < bytes.length; i++) {
            const byte = bytes[offset++];
            if (i === 9 && byte > 1) break;
            result |= BigInt(byte & 127) << BigInt(7 * i);
            if (byte < 128) return result;
        }
        throw Error("Invalid varint");
    }
    const result = new Map();
    while (offset < bytes.length) {
        const tag = Number(varint());
        const field = Math.floor(tag / 8), wire = tag % 8;
        if (field < 1 || field > 0x1fffffff) throw Error("Invalid tag");
        let value;
        if (wire === 0) value = varint();
        else {
            const length = wire === 2 ? Number(varint()) : wire === 5 ? 4 : wire === 1 ? 8 : -1;
            if (length < 0 || length > bytes.length - offset) throw Error("Invalid field length or wire type");
            value = bytes.subarray(offset, offset += length);
        }
        const entries = result.get(field) ?? [];
        entries.push({wire, value});
        result.set(field, entries);
    }
    return result;
}
function get(message, field, wire, optional = false) {
    const entries = message.get(field);
    if (!entries && optional) return undefined;
    if (entries?.length !== 1 || entries[0].wire !== wire) throw Error("Unexpected field " + field);
    return entries[0].value;
}
function number(message, field, wire) {
    const value = get(message, field, wire);
    const n = wire === 5 ? value.readFloatLE() : Number(value);
    if (!Number.isFinite(n) || (wire === 0 && n > 0xffffffff)) throw Error("Invalid scalar");
    return n;
}
function validateRaster(width, height, pixels) {
    if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1 ||
        !(pixels instanceof Uint8Array) || pixels.length > 1_000_000 || width * height !== pixels.length) {
        throw Error("Invalid raster geometry");
    }
}
function decodeFullMap(compressed) {
    const message = fields(inflateMap(compressed, 4 * 1024 * 1024));
    const header = fields(get(message, 3, 2));
    const [id, width, height, minX, minY, maxX, maxY, resolution] = Array.from({length: 8}, (_, i) => number(header, i + 1, i < 3 ? 0 : 5));
    const pixels = get(fields(get(message, 4, 2)), 1, 2);
    validateRaster(width, height, pixels);
    if (resolution <= 0) throw Error("Invalid raster geometry");
    const pose = (field, first) => {
        const input = get(message, field, 2, true);
        if (!input) return undefined;
        const data = fields(input);
        return [0, 1, 2].map(i => number(data, first + i, 5));
    };
    return {id, width, height, minX, minY, maxX, maxY, resolution, pixels, dock: pose(7, 1), robot: pose(8, 3),
        roomChains: (message.get(14) ?? []).map(({wire, value}) => {
            if (wire !== 2) throw Error("Invalid room chain");
            const chain = fields(value);
            return {id: number(chain, 1, 0), count: (chain.get(2) ?? []).length};
        })};
}

// Constructor options for pinned Valetudo MapLayer/PointMapEntity/ValetudoMap.
// Synthetic convention: X increases with columns; callers choose whether to reverse Y.
// Neither choice has been aligned against stock rendering.
/**
 * @param {object} map
 * @param {{flipY?: boolean, floor?: Set<number>, wall?: Set<number>}} options
 */
function project(map, {flipY, floor, wall} = {}) {
    if (typeof flipY !== "boolean" || !(floor instanceof Set) || !(wall instanceof Set) || [...floor].some(v => wall.has(v))) throw Error("Specify non-overlapping palette and Y orientation");
    validateRaster(map.width, map.height, map.pixels);
    const cm = map.resolution * 100, pixelSize = Math.round(cm);
    if (!Number.isFinite(map.resolution) || !Number.isSafeInteger(pixelSize) || pixelSize < 1 || Math.abs(cm - pixelSize) > 0.0001) throw Error("Resolution is not an integer number of cm");
    const size = {x: map.width * pixelSize, y: map.height * pixelSize};
    // The synthetic extent comes from the raster and its origin, not the header maxima.
    const endX = map.minX + size.x / 100, endY = map.minY + size.y / 100;
    if (!Number.isSafeInteger(size.x) || !Number.isSafeInteger(size.y) ||
        !Number.isFinite(map.minX) || !Number.isFinite(map.minY) ||
        !Number.isFinite(endX) || !Number.isFinite(endY) || endX <= map.minX || endY <= map.minY) {
        throw Error("Invalid projection geometry");
    }
    const projectCoordinate = (value, origin, end, length) => {
        if (!Number.isFinite(value) || value < origin || value >= end) return undefined;
        // If rounding reaches the exclusive end, keep the point at the last addressable cm.
        return Math.max(0, Math.min(length - 1, Math.round((value - origin) * 100)));
    };
    const layers = [{type:"floor", pixels:[]}, {type:"wall", pixels:[]}];
    const omitted = {};
    for (let y = 0; y < map.height; y++) {
        const rawY = flipY ? map.height - y - 1 : y;
        for (let x = 0; x < map.width; x++) {
            const value = map.pixels[rawY * map.width + x];
            const layer = floor.has(value) ? layers[0] : wall.has(value) ? layers[1] : null;
            if (layer) layer.pixels.push(x, y);
            else omitted[value] = (omitted[value] ?? 0) + 1;
        }
    }
    const entities = [];
    for (const [type, pose] of [["charger_location", map.dock], ["robot_position", map.robot]]) {
        if (!pose) continue;
        const x = projectCoordinate(pose[0], map.minX, endX, size.x);
        const y = projectCoordinate(pose[1], map.minY, endY, size.y);
        if (x === undefined || y === undefined) continue;
        entities.push({type, points:[x, flipY ? size.y - 1 - y : y]});
    }
    return {size, pixelSize, layers:layers.filter(l => l.pixels.length), entities, omitted};
}
module.exports = {decodeFullMap, project};
