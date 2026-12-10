"use strict";
const fs = require("node:fs");
const {O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_NOATIME} = fs.constants;
const MAX_BYTES = 4096;
const STOCK_VERSION_FILE = "/etc/sysconf/sysVersion.ini";
const validStockVersion = value => typeof value === "string" && /^[0-9]{1,4}(?:\.[0-9]{1,4}){2,3}$/.test(value);

function readStockVersion(filename = STOCK_VERSION_FILE) {
    if (!O_NOFOLLOW || !O_NONBLOCK || !O_NOATIME) return undefined;
    let fd;
    try {
        fd = fs.openSync(filename, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOATIME);
        const before = fs.fstatSync(fd, {bigint: true});
        if (!before.isFile() || before.size < 1n || before.size > BigInt(MAX_BYTES)) return undefined;
        const buffer = Buffer.alloc(MAX_BYTES + 1);
        let count = 0;
        while (count < buffer.length) {
            const length = fs.readSync(fd, buffer, count, buffer.length - count, count);
            if (!length) break;
            count += length;
        }
        const after = fs.fstatSync(fd, {bigint: true});
        if (BigInt(count) !== before.size || after.size !== before.size ||
            after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return undefined;
        const bytes = buffer.subarray(0, count);
        if (bytes.some(byte => byte > 126 || (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13))) return undefined;
        let inVersionSection = false;
        let seenSection = false;
        let version;
        for (const raw of bytes.toString("ascii").split(/\r?\n/)) {
            const line = raw.trim();
            if (!line || line.startsWith("#") || line.startsWith(";")) continue;
            if (line.startsWith("[")) {
                inVersionSection = /^\[sysversion_Config\]$/i.test(line);
                if (inVersionSection && seenSection) return undefined;
                if (inVersionSection) seenSection = true;
            } else if (inVersionSection) {
                const match = /^sysVersion[ \t]*=[ \t]*(.*)$/i.exec(line);
                if (!match) continue;
                if (version !== undefined || !validStockVersion(match[1])) return undefined;
                version = match[1];
            }
        }
        return version;
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* no result to recover */ } }
    }
}

module.exports = {readStockVersion, validStockVersion};
