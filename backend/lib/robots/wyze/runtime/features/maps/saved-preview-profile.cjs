"use strict";

// Local admission policy, not a firmware maximum. The saved exporter emits
// a complete byte-per-cell grid; an observed stock export uses 800 × 800.
// This larger cell budget is never used for passive projection.
const MAX_SAVED_PREVIEW_CELLS = 800 * 800;
const MAX_MAP_DIMENSION = 1024;
const MAX_COMPRESSED_MAP_BYTES = 512 * 1024;
const MAX_INFLATED_MAP_BYTES = 1024 * 1024;
const isSavedPreview = (selector, type) => selector === 17 && type === 3;

module.exports = {isSavedPreview, MAX_SAVED_PREVIEW_CELLS, MAX_MAP_DIMENSION,
    MAX_COMPRESSED_MAP_BYTES, MAX_INFLATED_MAP_BYTES};
