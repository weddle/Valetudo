"use strict";

const {decodeUtf8} = require("../../lib/StrictUtf8");
const {isDisplayRoomLabel} = require("./room-label.cjs");
const MAX_REQUEST_MAP_ID = 0x7fffffff;
const MAX_REPORT = 32_768;
const MAX_MAPS = 64;
const MAX_WALLS = 20; // (0x73c - 12) / 0x5c
// R 0x1e3f94 converts inventory uint32 to double; 0x1e4890 parses valueint directly from double.
const requestMapId = n => Number.isInteger(n) && n > 0 && n <= MAX_REQUEST_MAP_ID;
const roomId = n => Number.isInteger(n) && n >= 1 && n <= 255;
const record = o => o !== null && typeof o === "object" && !Array.isArray(o);
const exact = (o, keys) => record(o) && Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o,k));
function need(value, message) {
    if (!value) throw new TypeError(message);
}
function name(value, maximum = 128, allowEmpty = false) {
    return typeof value === "string" && (allowEmpty || value.length > 0) && value.length <= maximum &&
        Buffer.byteLength(value, "utf8") <= maximum && !value.includes("\0") && Buffer.from(value).toString() === value;
}
function uuid(value) {
    need(typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(value), "Invalid request UUID");
    return value;
}
function id(value) {
    need(requestMapId(value), "Unaddressable saved map ID");
    return value;
}
function numberPoint(p) {
    need(exact(p,["x","y"]) && [p.x,p.y].every(v => typeof v === "number" && Number.isFinite(Math.fround(v))), "Invalid native point");
    return {x: Math.fround(p.x) || 0, y: Math.fround(p.y) || 0};
}
const equalPoint = (a,b) => a.x === b.x && a.y === b.y;

// Readers identify specific report schemas, not the selector alone.
/** @param {{selector?: number, payload?: Buffer}} frame */
function decodeMapReport({selector,payload} = {}) {
    if (selector !== 1 && selector !== 2) return {kind:"ignored"};
    if (!Buffer.isBuffer(payload) || !payload.length || payload.length > MAX_REPORT) return {kind:"invalid"};
    let value;
    try { value = JSON.parse(decodeUtf8(payload, {ignoreBOM: true})); } catch { return {kind:"invalid"}; }
    if (selector === 1 && record(value) && Object.hasOwn(value,"map_id_list")) {
        if (!exact(value,["map_id_list"]) || !Array.isArray(value.map_id_list) || value.map_id_list.length > MAX_MAPS) {
            return {kind:"invalid"};
        }
        const maps = [], seen = new Set();
        let reportedCurrentId = null;
        for (const entry of value.map_id_list) {
            if (!exact(entry,["mapid","mapName","curMap"]) || !Number.isInteger(entry.mapid) ||
                entry.mapid < -0x80000000 || entry.mapid > 0xffffffff || seen.has(entry.mapid) ||
                !name(entry.mapName, 512, true) || (entry.curMap !== 0 && entry.curMap !== 1)) return {kind:"invalid"};
            seen.add(entry.mapid);
            if (entry.curMap) {
                if (reportedCurrentId !== null) return {kind:"invalid"};
                reportedCurrentId = entry.mapid;
            }
            maps.push({id:entry.mapid, name:entry.mapName, addressable:requestMapId(entry.mapid)});
        }
        // The R serializer yields [] even on native protobuf parse failure. Do not certify absence.
        return {kind:"inventory", maps, reportedCurrentId, emptyUnverified:maps.length === 0};
    }
    if (selector === 2 && value?.type === "notice_save_map") {
        if (!exact(value,["type","value"])) return {kind:"invalid"};
        const state = ({3:"clear", 11:"save", 1:"replace-or-save"})[value.value];
        return state && typeof value.value === "number" ? {kind:"pending",state} : {kind:"invalid"};
    }
    return {kind:"ignored"};
}

const getSavedMaps = () => ({cmd:"get_all_map_id"});
const inspectSavedMap = map => ({cmd:"get_specify_map", map_id:id(map)});
const selectSavedMap = (map, requestId) => ({cmd:"set_current_map_id",map_id:id(map),uuid:uuid(requestId)});
const deleteSavedMap = (map, requestId) => ({cmd:"delete_map",map_id:id(map),uuid:uuid(requestId)});
// R 0x1df304 reads the full signed valueint and never consumes a UUID.
// Offline codec only: the native handler also clears a waiting-map latch.
function renameSavedMap(map, proposed) {
    need(name(proposed) && proposed.trim().length > 0 && !/[\x00-\x1f\x7f-\x9f]/u.test(proposed), "Invalid saved map name");
    return {cmd:"set_map_name",map_id:id(map),map_name:proposed};
}
// R 0x1df4e4: two valueint fields, a UTF-8 name, and optional uuid.
// Offline trace only: request map_id does not bind the native writer.
function renameRoom(map, room, proposed, requestId) {
    need(roomId(room), "Invalid native room ID");
    need(name(proposed) && isDisplayRoomLabel(proposed), "Invalid room name");
    return {cmd:"set_room_name",map_id:id(map),room_id:room,room_name:proposed,
        ...(requestId === undefined ? {} : {uuid:uuid(requestId)})};
}
function mergeRooms(map, a, b, requestId) {
    need(roomId(a) && roomId(b) && a !== b,"Expected two distinct, nonzero native byte room IDs");
    return {cmd:"mergeRooms",mapId:id(map),roomsId:[a,b],uuid:uuid(requestId)};
}
function splitRoom(map, room, a, b, requestId) {
    need(roomId(room),"Invalid native room ID");
    const start = numberPoint(a), end = numberPoint(b);
    need(!equalPoint(start,end),"Degenerate split line after float32 conversion");
    return {cmd:"splitRooms",mapId:id(map),roomId:room,startX:start.x,startY:start.y,endX:end.x,endY:end.y,uuid:uuid(requestId)};
}
function decideWaitingMap(action, requestId) {
    // Discard uses 0, not 2: the latter additionally queues 0x1106.
    need(action === "save" || action === "discard", "Invalid waiting map action");
    return {cmd:"save_map",is_save:action === "save" ? 1 : 0,uuid:uuid(requestId)};
}
// R 0x1e09f4 → 0x1a9c14 preserves the full map_id valueint. Offline codec only.
function replaceWaitingMap(map, requestId) {
    return {cmd:"replace_map",map_id:id(map),is_replace:1,uuid:uuid(requestId)};
}

// E has a separate zero-entry branch that runs the current-plan vector
// assignment. This codec is deliberately NOT a typed operation: the socket
// has no independently attributed active generation to authorize a clear.
function clearRestrictions(requestId) {
    return {cmd:"set_virwall",VirwallCount:0,virwallList:[],uuid:uuid(requestId)};
}

module.exports = {clearRestrictions, decodeMapReport, getSavedMaps, inspectSavedMap, selectSavedMap, deleteSavedMap, renameSavedMap, renameRoom, mergeRooms, splitRoom,
    decideWaitingMap, replaceWaitingMap, requestMapId, roomId, record, exact, need, numberPoint, equalPoint, MAX_WALLS};
