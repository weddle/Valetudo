"use strict";

const {isDeepStrictEqual} = require("node:util");
const wire = require("./wire.cjs");
const {decodeSavedReplayFrame} = require("./metadata.cjs");
const {createMapTransform} = require("./geometry.cjs");

const WINDOW_MS = 15_000;

// epoch, revision and time are supplied by the disposable replay, not by
// RobotApp. A revision identifies the replay's whole current-plan specimen.
function specimen(sample, mapId) {
    wire.need(wire.exact(sample, ["epoch", "revision", "at", "inventory", "preview"]) &&
        Number.isSafeInteger(sample.epoch) && sample.epoch >= 0 &&
        Number.isSafeInteger(sample.revision) && sample.revision > 0 &&
        Number.isSafeInteger(sample.at) && sample.at >= 0, "Invalid replay specimen");
    const inventory = wire.decodeMapReport(sample.inventory);
    wire.need(inventory.kind === "inventory" && inventory.reportedCurrentId === mapId &&
        inventory.maps.some(entry => entry.id === mapId && entry.addressable), "Wrong current map in replay inventory");
    const {map, projection, raster, contentKey: key, headerRecord, dockRecords, restrictionRecords, areaRecords, roomRecords, roomMatrixRecord, chains, roomNonNameKeys, gridExtrasKey, mapExtrasKey} = decodeSavedReplayFrame(sample.preview, mapId);
    wire.need(projection?.status === "rendered", "Replay preview is not renderable");
    const display = projection.options;
    const {epoch, revision, at} = sample;
    // The exact inflated protobuf is the reviewed content, not its zlib encoding.
    // Ordering of saved-map inventory entries is not an identity change.
    const inventoryKey = JSON.stringify(inventory.maps.sort((a, b) => a.id - b.id));
    return {epoch, revision, at, key, inventoryKey, map, display, raster, headerRecord, dockRecords, restrictionRecords, areaRecords, roomRecords, roomMatrixRecord, chains, roomNonNameKeys, gridExtrasKey, mapExtrasKey};
}

function labels({map, display, raster, roomRecords}) {
    const rendered = new Set(display.layers.filter(layer => layer.type === "segment").map(layer => Number(layer.metaData.segmentId)));
    wire.need(map.rooms.length === rendered.size && map.rooms.every(room => rendered.has(room.id)),
        "Replay needs a rendered segment for each room record");
    return {raster, rooms: new Map(map.rooms.map(({id}, index) => [id, roomRecords[index]]))};
}

function intersects({startX, startY, endX, endY}, x, y, maxX, maxY) {
    let lo = 0, hi = 1;
    for (const [start, delta, cell, max] of [[startX, endX - startX, x, maxX], [startY, endY - startY, y, maxY]]) {
        if (delta === 0) {
            if (start < cell || start > max) return false;
        } else {
            const a = (cell - start) / delta, b = (max - start) / delta;
            lo = Math.max(lo, Math.min(a, b));
            hi = Math.min(hi, Math.max(a, b));
            if (lo > hi) return false;
        }
    }
    return true;
}

// With no result, test whether any candidate interior edge can be reached.
function reachesSharedEdge(map, raster, targets, splitCommand, result = null) {
    const {width, resolution, minX, minY} = map;
    const epsilon = resolution * 1e-5; // accommodate float32 roundoff
    for (let i = 0; i < raster.length; i++) {
        if (!targets.has(raster[i])) continue;
        const col = i % width;
        const x = minX + col * resolution;
        const y = minY + Math.floor(i / width) * resolution;
        const shared = j => targets.has(raster[j]) && (result === null || result[j] !== result[i]);
        if ((col < width - 1 && shared(i + 1) &&
            intersects(splitCommand, x + resolution - epsilon, y + 2 * epsilon,
                x + resolution + epsilon, y + resolution - 2 * epsilon)) ||
            (shared(i + width) &&
                intersects(splitCommand, x + 2 * epsilon, y + resolution - epsilon,
                    x + resolution - 2 * epsilon, y + resolution + epsilon))) return true;
    }
    return false;
}

// This is an offline acceptance criterion, not a claim about stock's
// connectivity rules. Corner-only cell contact does not connect a room.
function splitRoomsConnected(raster, width, edited) {
    const counts = new Map([...edited].map(id => [id, 0]));
    const seeds = new Map();
    for (let i = 0; i < raster.length; i++) {
        const id = raster[i];
        if (!counts.has(id)) continue;
        counts.set(id, counts.get(id) + 1);
        if (!seeds.has(id)) seeds.set(id, i);
    }
    const seen = new Uint8Array(raster.length);
    for (const [id, count] of counts) {
        if (count === 0) return false;
        const seed = seeds.get(id);
        const queue = [seed];
        seen[seed] = 1;
        const visit = i => {
            if (raster[i] === id && !seen[i]) {
                seen[i] = 1;
                queue.push(i);
            }
        };
        for (let head = 0; head < queue.length; head++) {
            const i = queue[head];
            const col = i % width;
            if (col > 0) visit(i - 1);
            if (col < width - 1) visit(i + 1);
            visit(i - width);
            visit(i + width);
        }
        if (queue.length !== count) return false;
    }
    return true;
}

function matchesEdit(before, after, targets, splitCommand, renameCommand) {
    if (!before.headerRecord.equals(after.headerRecord) || before.gridExtrasKey !== after.gridExtrasKey ||
        before.mapExtrasKey !== after.mapExtrasKey) return false;
    // Compare exact records, including fields not decoded by the display path.
    // This says nothing about restrictions omitted from the saved export.
    if (!isDeepStrictEqual(before.restrictionRecords, after.restrictionRecords) ||
        !isDeepStrictEqual(before.areaRecords, after.areaRecords) ||
        !isDeepStrictEqual(before.dockRecords, after.dockRecords)) return false;
    const a = labels(before), b = labels(after);
    if (renameCommand) {
        const {room_id: id, room_name: name} = renameCommand;
        return a.raster.equals(b.raster) && a.rooms.size === b.rooms.size &&
            isDeepStrictEqual(before.chains, after.chains) &&
            isDeepStrictEqual(before.roomMatrixRecord, after.roomMatrixRecord) &&
            // A reorder may change the interpretation of the opaque matrix axes.
            (!before.roomMatrixRecord || before.map.rooms.every((room, i) => room.id === after.map.rooms[i]?.id)) &&
            after.map.rooms.some(room => room.id === id && room.name === name) &&
            before.roomNonNameKeys.get(id) === after.roomNonNameKeys.get(id) &&
            [...a.rooms].every(([roomId, raw]) => roomId === id || b.rooms.get(roomId)?.equals(raw));
    }
    const unaffected = new Set([...a.rooms.keys()].filter(id => !targets.has(id)));
    for (const id of unaffected) {
        if (!b.rooms.has(id) || !b.rooms.get(id).equals(a.rooms.get(id)) ||
            !isDeepStrictEqual(before.chains.get(id), after.chains.get(id))) return false;
    }
    const edited = new Set([...b.rooms.keys()].filter(id => !unaffected.has(id)));
    if (edited.size !== (splitCommand ? 2 : 1)) return false;
    // Do not assume the stock allocator preserves/reuses any input ID. The
    // expected union must match in the native grid, including protection
    // of unrendered cells outside that union and against aliasing new IDs.
    for (let i = 0; i < a.raster.length; i++) {
        if (targets.has(a.raster[i]) ? !edited.has(b.raster[i]) : a.raster[i] !== b.raster[i] || edited.has(b.raster[i])) return false;
    }
    if (!splitCommand) return true;
    // Disposable replay only: the cut must reach the interior of an edge
    // shared by the new labels. Touching a grid vertex alone is ambiguous.
    // This does not model the stock planner's split tolerances.
    return reachesSharedEdge(before.map, a.raster, targets, splitCommand, b.raster) &&
        splitRoomsConnected(b.raster, before.map.width, edited);
}

// Stock evidence: RobotApp 0x1de06c / 0x1de700 -> 0x1117 -> Everest
// 0x2cf (arrangement handler at 0x34569c). The 0x1118 result is not
// topology readback. See planning/robot-capability-matrix.md and
// research/architecture/native-map-formats.md (Room edits and map titles).
// Stock inventory and specified-map preview are not an atomic current-plan
// read or a compare-and-swap. Neither proves attribution or durability.
// Standalone non-dispatchable harness: no transport, route, or injectable
// send callback. Commands are trace data and display is an offline UI model.
function createRoomEditReplay(review, edit, requestId) {
    const split = edit?.operation === "splitRoom";
    const rename = edit?.operation === "renameRoom";
    wire.need((split && wire.exact(edit, ["operation", "mapId", "roomId", "start", "end", "confirm"]) ||
        rename && wire.exact(edit, ["operation", "mapId", "roomId", "name", "confirm"]) ||
        edit?.operation === "mergeRooms" && wire.exact(edit, ["operation", "mapId", "a", "b", "confirm"])) &&
        edit.confirm === true, "Expected confirmed merge, split or rename edit");
    const {mapId} = edit;
    const command = split ? wire.splitRoom(mapId, edit.roomId, edit.start, edit.end, requestId) :
        rename ? wire.renameRoom(mapId, edit.roomId, edit.name, requestId) :
            wire.mergeRooms(mapId, edit.a, edit.b, requestId);
    const before = specimen(review, mapId);
    const targets = new Set("roomsId" in command ? command.roomsId : [edit.roomId]);
    if (rename) wire.need(before.map.rooms.some(room => room.id === edit.roomId &&
        typeof room.name === "string" && room.name !== edit.name), "Missing or unchanged reviewed room name");
    const {rooms} = labels(before);
    wire.need([...targets].every(id => rooms.has(id)), "Target room missing in reviewed map");
    if ("startX" in command) {
        // Replay preserves the target cell union and requires two nonempty
        // result segments. A one-cell room cannot satisfy that contract.
        const segment = before.display.layers.find(layer => layer.type === "segment" &&
            Number(layer.metaData.segmentId) === command.roomId);
        wire.need(segment.dimensions.pixelCount >= 2, "Reviewed room has fewer than two raster cells");
        const {startX, startY, endX, endY} = command;
        const {minX, maxX, minY, maxY} = before.map;
        wire.need([startX, endX].every(x => x >= minX && x <= maxX) && [startY, endY].every(y => y >= minY && y <= maxY),
            "Split endpoints outside native map bounds");
        wire.need(reachesSharedEdge(before.map, before.raster, targets, command),
            "Split does not reach an interior edge between reviewed room cells");
    }
    let status = "reviewed", submittedAt, readAt, display = before.display;
    let revision = before.revision;
    // Renderer-owned snapshots must not mutate the reviewed projection or a
    // later readback. Keep that state private even if the caller edits layers.
    const snapshot = () => Object.freeze({status, dispatchable: false, source: "disposable-replay", mapId, revision,
        display: display === null ? null : structuredClone(display)});
    return Object.freeze({
        snapshot,
        // Loss of the replay epoch or expiry is not cancellation of the
        // native edit. Retire the display and never accept its late reply.
        interrupt() {
            if (status === "reviewed") status = "rejected";
            else if (status === "awaiting-readback" || status === "reading") status = "indeterminate";
            else if (status === "topology-observed-in-replay" || status === "rename-observed-in-replay") status = "retired";
            display = null;
            return snapshot();
        },
        submit(current, at) {
            wire.need(status === "reviewed", "Replay attempt already consumed");
            // Any attempted submission consumes the review, even on rejection.
            status = "rejected";
            display = null;
            const fresh = specimen(current, mapId);
            wire.need(Number.isSafeInteger(at) && before.at <= fresh.at && fresh.at <= at && at - before.at < WINDOW_MS &&
                fresh.epoch === before.epoch && fresh.revision === before.revision && fresh.key === before.key &&
                fresh.inventoryKey === before.inventoryKey,
            "Stale replay current-plan review");
            submittedAt = at;
            status = "awaiting-readback";
            return {dispatchable: false, command: structuredClone(command)};
        },
        requestReadback(at) {
            wire.need(status === "awaiting-readback", "Replay readback not available");
            if (!Number.isSafeInteger(at) || at < submittedAt || at - submittedAt >= WINDOW_MS) {
                status = "indeterminate";
                throw new TypeError("Replay readback window expired or nonmonotonic");
            }
            readAt = at;
            status = "reading";
            return {dispatchable: false, commands: [wire.getSavedMaps(), wire.inspectSavedMap(mapId)]};
        },
        finishReadback(sample, at) {
            wire.need(status === "reading", "Explicit replay readback must be requested first");
            status = "indeterminate";
            if (sample == null || !Number.isSafeInteger(at) || at <= readAt || at - submittedAt >= WINDOW_MS) return snapshot();
            try {
                const after = specimen(sample, mapId);
                if (after.epoch === before.epoch && after.revision > before.revision && after.at > readAt &&
                    after.inventoryKey === before.inventoryKey &&
                    after.at <= at && matchesEdit(before, after, targets, split ? command : null, rename ? command : null)) {
                    display = after.display;
                    revision = after.revision;
                    status = rename ? "rename-observed-in-replay" : "topology-observed-in-replay";
                }
            } catch (err) {
                if (!(err instanceof TypeError)) throw err;
            }
            return snapshot();
        },
    });
}

// Accept the pinned Valetudo PUT body for offline replay only. The normal
// route does not carry the reviewed map, generation or explicit confirmation.
function createValetudoRoomEditReplay(review, mapId, body, requestId, confirmed) {
    wire.need(confirmed === true, "Expected explicit replay confirmation");
    const segment = value => {
        wire.need(typeof value === "string" && /^[1-9][0-9]{0,2}$/.test(value), "Invalid Valetudo segment ID");
        return Number(value);
    };
    if (body?.action === "join_segments" && wire.exact(body, ["action", "segment_a_id", "segment_b_id"])) {
        return createRoomEditReplay(review, {operation: "mergeRooms", mapId, a: segment(body.segment_a_id),
            b: segment(body.segment_b_id), confirm: true}, requestId);
    }
    if (body?.action === "rename_segment" && wire.exact(body, ["action", "segment_id", "name"])) {
        return createRoomEditReplay(review, {operation: "renameRoom", mapId, roomId: segment(body.segment_id),
            name: body.name, confirm: true}, requestId);
    }
    wire.need(body?.action === "split_segment" && wire.exact(body, ["action", "segment_id", "pA", "pB"]) &&
        [body.pA, body.pB].every(p => wire.exact(p, ["x", "y"])), "Invalid Valetudo split body");
    const before = specimen(review, mapId);
    const transform = createMapTransform(before.map, {flipY: true}); // saved preview orientation
    return createRoomEditReplay(review, {operation: "splitRoom", mapId, roomId: segment(body.segment_id),
        start: transform.toNative(body.pA), end: transform.toNative(body.pB), confirm: true}, requestId);
}

module.exports = {createRoomEditReplay, createValetudoRoomEditReplay};
