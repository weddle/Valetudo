"use strict";

// Display policy, not a firmware or Valetudo limit: three numbers per run,
// no expanded coordinate pairs. The saved decoder bounds cells and metadata.
const MAX_SAVED_DISPLAY_RUNS = 16 * 1024;
const {ORIENTATION, savedGrid, worldToDisplay} = require("./saved-grid-projection.cjs");
const {isDisplayRoomLabel} = require("./room-label.cjs");

function projectSavedCurrent(map, raster, readDock) {
    const grid = savedGrid(map);
    if (!grid) return {status: "unsupported-grid"};
    const {width, height, pixelSize} = grid;
    const {rooms} = map;
    const size = Object.freeze({x: grid.widthCm, y: grid.heightCm});
    const createLayer = (type, metaData) => ({type, metaData, compressedPixels: [], count: 0, sumX: 0, sumY: 0,
        minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity});
    const byByte = Array(256).fill(null);
    const floor = createLayer("floor", {});
    byByte[1] = floor;
    // Saved worker 0x24f7f4 runs binaryGridMap + insertArea, but not path
    // coverage. Fill writes literal area IDs. Use only the traced room domain
    // and confirm each ID in the same frame. 0/255 and all other/unmatched
    // classes are omitted, not advertised as Valetudo "walls" or room IDs.
    // The shared fill writes only the low byte. If another declared ID
    // aliases a recognized room, keep the silhouette but omit the label.
    const aliases = new Set(rooms.filter(({id}) => id > 255).map(({id}) => id & 255));
    for (const {id, name} of rooms) {
        if (id >= 10 && id <= 59) {
            byByte[id] = aliases.has(id) ? floor : createLayer("segment", {segmentId: String(id), ...(isDisplayRoomLabel(name) ? {name} : {})});
        }
    }
    let runs = 0;
    for (let y = 0; y < height; y++) {
        const start = (height - 1 - y) * width;
        for (let x = 0; x < width;) {
            const byte = raster[start + x];
            const layer = byByte[byte];
            const x0 = x++;
            while (x < width && byByte[raster[start + x]] === layer) x++;
            if (!layer) continue;
            if (++runs > MAX_SAVED_DISPLAY_RUNS) return {status: "run-budget"};
            const last = x - 1, count = x - x0;
            layer.compressedPixels.push(x0, y, count);
            layer.count += count;
            layer.sumX += (x0 + last) * count / 2;
            layer.sumY += y * count;
            layer.minX = Math.min(layer.minX, x0);
            layer.maxX = Math.max(layer.maxX, last);
            layer.minY = Math.min(layer.minY, y);
            layer.maxY = Math.max(layer.maxY, y);
        }
    }
    if (!runs) return {status: "no-recognized-cells"};
    const axis = (min, max, sum, count) => Object.freeze({min, max, mid: Math.round((min + max) / 2), avg: Math.round(sum / count)});
    const layers = [...new Set(byByte)].filter(layer => layer?.count).map(l => Object.freeze({type: l.type,
        metaData: Object.freeze(l.metaData), compressedPixels: Object.freeze(l.compressedPixels),
        dimensions: Object.freeze({pixelCount: l.count, x: axis(l.minX, l.maxX, l.sumX, l.count),
            y: axis(l.minY, l.maxY, l.sumY, l.count)})}));
    const entities = [];
    // World point -> continuous grid coordinate -> cm. Floor within the
    // native cell first, then reflect its cm address exactly as the raster
    // reflects rows. No assumed center shift, heading, or physical north.
    const dock = readDock();
    if (dock && !(Math.abs(dock[0] - 1100) <= 1 && Math.abs(dock[1] - 1100) <= 1)) {
        const points = worldToDisplay(grid, dock[0], dock[1]);
        if (points) entities.push(Object.freeze({type: "charger_location", points}));
    }
    // Never attach field 8, a passive pose, path, chains, or restrictions.
    return {status: "rendered", options: Object.freeze({size, pixelSize,
        orientation: ORIENTATION, layers: Object.freeze(layers), entities: Object.freeze(entities)})};
}

module.exports = {projectSavedCurrent, MAX_SAVED_DISPLAY_RUNS};
