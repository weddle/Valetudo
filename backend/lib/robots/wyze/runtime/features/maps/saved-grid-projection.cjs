"use strict";

const ORIENTATION = "native-x-right-y-up";
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

function savedGrid(grid) {
    const {width, height, resolution, minX, minY, maxX, maxY} = grid ?? {};
    if (!positiveInteger(width) || !positiveInteger(height) ||
        ![resolution, minX, minY, maxX, maxY].every(Number.isFinite) || maxX <= minX || maxY <= minY) return null;
    const pixelSize = Math.round(resolution * 100);
    const widthCm = width * pixelSize, heightCm = height * pixelSize;
    if (pixelSize < 1 || pixelSize > 100 || Math.abs(resolution * 100 - pixelSize) > 0.0001 ||
        Math.abs(maxX - minX - width * resolution) > resolution / 100 ||
        Math.abs(maxY - minY - height * resolution) > resolution / 100 ||
        !positiveInteger(widthCm) || !positiveInteger(heightCm)) return null;
    return {width, height, resolution, minX, minY, maxX, maxY, pixelSize, widthCm, heightCm};
}

// Check continuous bounds before quantizing; reflect Y only once.
function worldToDisplay(grid, x, y) {
    // The header and cell-derived extent may differ within float tolerance.
    // Points must be inside both; never snap an exterior point to a cell.
    if (!(x >= grid.minX && x < grid.maxX && y >= grid.minY && y < grid.maxY)) return null;
    const u = (x - grid.minX) / grid.resolution, v = (y - grid.minY) / grid.resolution;
    if (!(u >= 0 && u < grid.width && v >= 0 && v < grid.height)) return null;
    const col = Math.floor(u * grid.pixelSize), row = Math.floor(v * grid.pixelSize);
    if (col >= grid.widthCm || row >= grid.heightCm) return null;
    return Object.freeze([col, grid.heightCm - 1 - row]);
}

module.exports = {ORIENTATION, savedGrid, worldToDisplay};
