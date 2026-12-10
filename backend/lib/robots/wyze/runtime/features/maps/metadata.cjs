"use strict";

const {decodeUtf8} = require("../../lib/StrictUtf8");
const {inflateSync} = require("node:zlib");
const {createHash} = require("node:crypto");
const {need, MAX_WALLS} = require("./wire.cjs");
const {projectSavedCurrent} = require("./saved-current-display.cjs");
const {isSavedPreview, MAX_SAVED_PREVIEW_CELLS, MAX_MAP_DIMENSION,
    MAX_COMPRESSED_MAP_BYTES, MAX_INFLATED_MAP_BYTES} = require("./saved-preview-profile.cjs");

function decodeMap(payload, selector, projectSavedMapId, inflated, replay = false) {
    const previewChannel = selector === 17;
    need(Buffer.isBuffer(payload) && payload.length > 0 &&
        payload.length <= (previewChannel ? MAX_COMPRESSED_MAP_BYTES : 5 * 1024 * 1024), "Map input budget");
    let buffer=inflated;
    if (buffer === undefined) {
        const result=inflateSync(payload,{maxOutputLength:previewChannel ? MAX_INFLATED_MAP_BYTES : 4*1024*1024,info:true});
        need(result.engine.bytesWritten === payload.length,"Trailing map bytes");
        buffer=result.buffer;
    }
    need(Buffer.isBuffer(buffer),"Invalid inflated map");
    let budget = 100_000;
    // Only retain requested fields. Rule values are [wire type, maximum occurrences].
    function scan(bytes, rules, visit) {
        let i = 0;
        function varint() {
            let v = 0n;
            for (let k=0; k<10 && i<bytes.length; k++) {
                const n = bytes[i++];
                need(k !== 9 || n < 2,"Varint overflow");
                v |= BigInt(n & 127) << BigInt(k*7);
                if (n < 128) return v;
            }
            throw new TypeError("Truncated varint");
        }
        const out = Object.create(null);
        while (i < bytes.length) {
            need(--budget >= 0,"Map field budget");
            const start = i;
            const tag = varint();
            need(tag >= 8n && tag <= 0xffffffffn,"Invalid protobuf tag");
            const field = Number(tag >> 3n), type = Number(tag & 7n);
            const rule = rules[field];
            let value;
            if (type === 0) {
                value = varint();
                if (rule) { need(value <= 0xffffffffn,"Scalar overflow"); value = Number(value); }
            } else {
                const length = type === 2 ? Number(varint()) : type === 5 ? 4 : type === 1 ? 8 : -1;
                need(length >= 0 && length <= bytes.length-i,"Invalid protobuf length or wire");
                if (rule) value = type === 5 ? bytes.readFloatLE(i) : bytes.subarray(i,i+length);
                i += length;
            }
            if (rule) {
                const values = out[field] ??= [];
                need(type === rule[0] && values.length < rule[1] && (type !== 5 || Number.isFinite(value)),"Invalid map field");
                values.push(value);
            }
            if (visit) visit(field, bytes.subarray(start, i));
        }
        return out;
    }
    const v=[0,1], f=[5,1], b=[2,1];
    const mapExtras = replay ? createHash("sha256") : null;
    const top = scan(buffer,{1:v,3:b,4:b,7:[2,2],9:[2,MAX_WALLS],12:[2,255], ...(replay ? {10:[2,255],13:b,14:[2,255]} : {})},
        mapExtras ? (field, bytes) => {
            // Compare unrelated and unknown fields byte-for-byte in replay.
            // Known dynamic pose fields (6/8) and topology (12–14) may vary;
            // other known fields not hashed here have their own comparison.
            if (![1, 3, 4, 6, 7, 8, 9, 10, 12, 13, 14].includes(field)) mapExtras.update(bytes);
        } : undefined);
    need(top[3] && top[4],"Not a full RobotMap");
    const h=scan(top[3][0],{1:v,2:v,3:v,4:f,5:f,6:f,7:f,8:f});
    const [id,width,height,minX,minY,maxX,maxY,resolution] = Array.from({length:8},(_,i)=>h[i+1]?.[0]);
    // In disposable edit replay, field 1 may change but its siblings must not.
    const gridExtras = replay ? createHash("sha256") : null;
    const raster=scan(top[4][0],{1:b}, gridExtras ? (field, bytes) => {
        if (field !== 1) gridExtras.update(bytes);
    } : undefined)[1]?.[0];
    const type=top[1]?.[0]??null;
    const savedPreview=isSavedPreview(selector,type);
    need(Object.keys(h).length === 8 && width>0 && height>0 &&
        width*height <= (savedPreview ? MAX_SAVED_PREVIEW_CELLS : 1_000_000) &&
        (!savedPreview || (width <= MAX_MAP_DIMENSION && height <= MAX_MAP_DIMENSION)) &&
        raster?.length === width*height && resolution>0 && minX<maxX && minY<maxY,"Invalid full map geometry");
    const roomNonNameKeys = new Map();
    const rooms=(top[12]??[]).map(bytes=>{
        // Full RobotMap's RoomDataInfo is not the editing codec's DeviceRoomInfo.
        // Everest RoomDataInfo::SerializeWithCachedSizes (0x29eeb8): ID 1,
        // string 2, uint32 3..7 and singular message fields 8/9.
        const nonName = replay ? createHash("sha256") : null;
        const attrs=scan(bytes,{1:v,2:b,3:v,4:v,5:v,6:v,7:v,8:b,9:b}, nonName ? (field, raw)=>{
            if (field!==2) nonName.update(raw);
        } : undefined);
        if (nonName) roomNonNameKeys.set(attrs[1]?.[0],nonName.digest("hex"));
        need(attrs[1],"Invalid room metadata");
        const rawName=attrs[2]?.[0];
        let name=null;
        // A damaged optional label does not invalidate a structurally valid
        // room or its geometry. Replay still compares the original records.
        if (rawName && rawName.length<=512) {
            try { name=decodeUtf8(rawName, {ignoreBOM: true}); } catch { /* Keep the ID without a label. */ }
        }
        return {id:attrs[1][0],name};
    });
    const decodeRestrictions=()=>(top[9]??[]).map(bytes=>{
        const r=scan(bytes,{1:v,2:v,3:v,4:[2,10]});
        const points=(r[4]??[]).map(raw=>{
            const p=scan(raw,{1:f,2:f});
            need(p[1] && p[2],"Missing native point axes");
            return {x:p[1][0],y:p[2][0]};
        });
        return {id:r[3]?.[0]??null,status:r[1]?.[0]??null,type:r[2]?.[0]??null,points};
    });
    let restrictions;
    try { restrictions=decodeRestrictions(); } catch (error) {
        // Optional restriction metadata never grants obstacle or edit authority.
        // Keep usable geometry, but do not present partial data as a full list.
        if (replay || budget<0 || !(error instanceof TypeError)) throw error;
        restrictions=null;
    }
    need(new Set(rooms.map(r=>r.id)).size===rooms.length,"Duplicate native room ID");
    // The optional full-map relation wrapper is field 13. Stock exports
    // room-count squared bytes (including its zero-filled fallback). Check
    // only the shape in disposable replay; neither order nor provenance is known.
    if (replay && top[13]) {
        const matrix = scan(top[13][0],{1:b})[1]?.[0];
        need(matrix?.length === rooms.length ** 2,"Invalid replay room matrix dimensions");
    }
    // Field 14 is the optional room-chain list. Keep exact bytes by room
    // identity in disposable replay; the native coordinate frame is unverified.
    const chains = new Map();
    if (replay && top[14]) {
        const roomIds = new Set(rooms.map(room => room.id));
        for (const record of top[14]) {
            const attrs = scan(record,{1:v,2:[2,100_000]});
            const id = attrs[1]?.[0];
            need(roomIds.has(id) && !chains.has(id),"Invalid replay room chain identity");
            chains.set(id, record);
        }
    }
    // Digest binds identity + exact header geometry + raster, not arrival, pose or proof of live provenance.
    const geometryKey=createHash("sha256").update(top[3][0]).update(raster).digest("hex");
    const map = {id,width,height,minX,minY,maxX,maxY,resolution,type,geometryKey,rooms,restrictions};
    const readDock = () => {
        if (top[7]?.length !== 1) return null;
        try {
            // Saved scheme charge pose in field 7. Malformed optional subfields
            // do not invalidate the raster.
            const dock = scan(top[7][0],{1:f,2:f});
            return dock[1] && dock[2] ? [dock[1][0], dock[2][0]] : null;
        } catch { return null; }
    };
    const projection = savedPreview && id === projectSavedMapId ? projectSavedCurrent(map, raster, readDock) : undefined;
    return {map, projection, raster, dockRecords: top[7] ?? [], restrictionRecords: top[9] ?? [], roomRecords: top[12] ?? [],
        ...(replay ? {contentKey: createHash("sha256").update(buffer).digest("hex"),
            headerRecord: top[3][0], roomMatrixRecord: top[13]?.[0] ?? null, chains, roomNonNameKeys, areaRecords: top[10] ?? [], gridExtrasKey: gridExtras.digest("hex"), mapExtrasKey: mapExtras.digest("hex")} : {})};
}

function decodeMapMetadata(payload, selector) { return decodeMap(payload, selector).map; }

// Selector 17 is an R latch label. Type 3 + 17 permits passive, explicitly
// uncorrelated saved preview; selector 3/4/13 doesn't authorize a live edit.
function classifyMapFrame({selector,payload} = {}, projectSavedMapId, inflated) {
    if (![3,4,13,17].includes(selector)) return {kind:"ignored"};
    try {
        const {map,projection}=decodeMap(payload,selector,projectSavedMapId,inflated);
        return {kind:"geometry",provenance:isSavedPreview(selector,map.type) ? "saved-preview" : "unknown",map,
            ...(projection ? {projection} : {})};
    } catch { return {kind:"invalid"}; }
}

// Disposable room replay needs to compare unrendered cell classes as well as displayed rooms.
function decodeSavedReplayFrame({selector,payload} = {}, mapId) {
    need(selector === 17, "Wrong saved preview profile or map in replay");
    let decoded;
    try { decoded = decodeMap(payload, selector, mapId, undefined, true); } catch { throw new TypeError("Invalid saved preview in replay"); }
    need(isSavedPreview(selector, decoded.map.type) && decoded.map.id === mapId, "Wrong saved preview profile or map in replay");
    return decoded;
}

module.exports={decodeMapMetadata,classifyMapFrame,decodeSavedReplayFrame};
