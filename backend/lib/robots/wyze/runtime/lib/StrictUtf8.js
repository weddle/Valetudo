"use strict";

const {Buffer, isUtf8} = require("node:buffer");

// Node 22's buffer.isUtf8 uses native simdutf, independently of ICU. This is
// deliberately a whole-message Uint8Array decoder, not a streaming decoder.
function decodeUtf8(input, {ignoreBOM = false} = {}) {
    if (!(input instanceof Uint8Array)) {
        throw new TypeError("Expected UTF-8 bytes");
    }
    // Snapshot exactly the view before validation and decoding (also for SAB).
    const bytes = Buffer.from(input);
    if (!isUtf8(bytes)) {
        throw Object.assign(new TypeError("The encoded data was not valid for encoding utf-8"),
            {code: "ERR_ENCODING_INVALID_ENCODED_DATA"});
    }
    const text = bytes.toString("utf8");
    // TextDecoder's ignoreBOM:true means PRESERVE it. Default strips only the
    // first leading BOM, never embedded or subsequent BOMs.
    return !ignoreBOM && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

module.exports = {decodeUtf8: decodeUtf8};
