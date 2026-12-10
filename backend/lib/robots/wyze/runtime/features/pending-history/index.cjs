"use strict";

const {constants} = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const {parsePendingHistory} = require("../audio/pending-history.cjs");

const STOCK_DIRECTORY = "/mnt/UDISK/config";
const BASENAME = "history_list_config.ini";
const BYTE_LIMIT = 64 * 1024;
const ROUTE = "/api/v2/valetudo/wyze/pending-history/read";
const {O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_NOATIME} = constants;
const fail = code => Object.assign(new Error("Pending stock history snapshot unavailable"), {code});
const unavailable = () => fail("ERR_PENDING_HISTORY_UNAVAILABLE");
const changed = () => fail("ERR_PENDING_HISTORY_CHANGED");
const sameVersion = (a, b) => b.isFile() && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

async function exactRead(handle, length) {
    // The extra byte detects growth even if timestamps have coarse precision.
    const bytes = Buffer.alloc(length + 1);
    let offset = 0;
    while (offset < bytes.length) {
        const {bytesRead} = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
    }
    if (offset !== length) throw changed();
    return bytes.subarray(0, length);
}

function createReader(directory, io) {
    if (!path.isAbsolute(directory) || path.normalize(directory) !== directory) throw new TypeError("Expected a canonical directory");
    const filename = path.join(directory, BASENAME);
    const statOptions = {bigint: true};
    let reading = false;
    return async function readPendingHistory() {
        if (reading) throw fail("ERR_PENDING_HISTORY_BUSY");
        reading = true;
        try {
            if (!O_NOFOLLOW || !O_NONBLOCK || !O_NOATIME || await io.realpath(directory) !== directory) throw unavailable();
            const before = await io.lstat(filename, statOptions);
            if (!before.isFile() || before.size === 0n || before.size > BigInt(BYTE_LIMIT)) throw unavailable();
            const file = await io.open(filename, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOATIME);
            let first;
            try {
                const length = Number(before.size);
                if (!sameVersion(before, await file.stat(statOptions))) throw changed();
                first = await exactRead(file, length);
                if (!first.equals(await exactRead(file, length)) || !sameVersion(before, await file.stat(statOptions)) ||
                    await io.realpath(directory) !== directory || !sameVersion(before, await io.lstat(filename, statOptions))) throw changed();
            } finally {
                await file.close();
            }
            return Object.freeze({...parsePendingHistory(first), consistency: "best-effort-not-atomic"});
        } catch (error) {
            // Never propagate a filesystem exception with its local filename.
            if (["ERR_PENDING_HISTORY_INVALID", "ERR_PENDING_HISTORY_CHANGED", "ERR_PENDING_HISTORY_UNAVAILABLE"].includes(error?.code)) throw error;
            throw unavailable();
        } finally {
            reading = false;
        }
    };
}

const createStockPendingHistoryReader = () => createReader(STOCK_DIRECTORY, fs);

// Mount after launcher Host/Origin checks and bounded JSON parsing. Authorization
// must require currently enabled authentication, not just the usual optional middleware.
function mountPendingHistoryRead(app, {authorize, readPendingHistory}) {
    if (typeof authorize !== "function" || typeof readPendingHistory !== "function") throw new TypeError("Expected private history admission and reader");
    const privateRoute = (req, res, next) => {
        res.set("Cache-Control", "no-store");
        if (req.method !== "POST" || req.originalUrl !== ROUTE) return res.sendStatus(404);
        if (req.get("host") !== "127.0.0.1:" + req.socket.localPort ||
            !["127.0.0.1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) return res.sendStatus(403);
        return authorize(req, res, next);
    };
    app.post(ROUTE, privateRoute, async (req, res, next) => {
        const length = req.get("content-length");
        if (!/^[1-9][0-9]{0,2}$/.test(length ?? "") || req.get("transfer-encoding") !== undefined) return res.sendStatus(400);
        if (Number(length) > 128) return res.sendStatus(413);
        if (!req.is("application/json")) return res.sendStatus(415);
        if (!req.body || Array.isArray(req.body) || typeof req.body !== "object" ||
            Object.keys(req.body).length !== 0) return res.sendStatus(400);
        let snapshot, failureStatus;
        try {
            snapshot = await readPendingHistory();
        } catch (error) {
            failureStatus = ["ERR_PENDING_HISTORY_CHANGED", "ERR_PENDING_HISTORY_BUSY"].includes(error?.code) ? 409 : 503;
        }
        if (res.destroyed) return;
        // Credentials (or runtime admission) may change while the file is read.
        return authorize(req, res, () => {
            try { return failureStatus ? res.sendStatus(failureStatus) : res.json(snapshot); } catch (error) { return next(error); }
        });
    });
}

module.exports = {ROUTE, createStockPendingHistoryReader, mountPendingHistoryRead,
    createFixturePendingHistoryReader: (directory, io = fs) => createReader(directory, io)};
