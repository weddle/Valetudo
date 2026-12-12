"use strict";

const {inflateSync} = require("node:zlib");

/**
 * Node returns the engine alongside the output when info is true. The pinned
 * Node declarations describe only the default Buffer return. All map readers
 * need the consumed byte count to reject trailing or concatenated streams.
 * @param {Uint8Array} payload
 * @param {number} maxOutputLength
 * @param {{failureStage?: string}} [attempt]
 * @returns {Buffer}
 */
function inflateMap(payload, maxOutputLength, attempt) {
    const result = /** @type {unknown} */ (inflateSync(payload, {info: true, maxOutputLength: maxOutputLength}));
    const info = /** @type {{buffer: Buffer, engine: {bytesWritten: number}}} */ (result);
    if (!Buffer.isBuffer(info?.buffer) || !Number.isSafeInteger(info.engine?.bytesWritten)) {
        throw new Error("Invalid inflate result");
    }
    if (attempt) {
        attempt.failureStage = "inflate-trailing";
    }
    if (info.engine.bytesWritten !== payload.length) {
        throw new TypeError("Trailing map bytes");
    }
    return info.buffer;
}

module.exports = {inflateMap: inflateMap};
