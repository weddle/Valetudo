"use strict";

const {decodeUtf8} = require("../../lib/StrictUtf8");
const {isDisplayRoomLabel} = require("./room-label.cjs");
// Offline specimen codec. Does not build a native frame or send anything.
const {createHash}=require("node:crypto");
const MAX=65536;
const schemas={
    plan:{1:[0,"mapId"],2:[0,"planId"],3:[2,"mapName","string"],4:[2,"planName","string"],5:[2,"rooms","room",255],6:[2,"walls","walls"]},
    room:{1:[0,"id"],2:[0,"nameLength"],3:[2,"name","string"],4:[0,"cleanStatus"],5:[2,"point","point"]},
    walls:{1:[0,"mapId"],2:[0,"planId"],3:[0,"count"],4:[2,"entries","wall",20]},
    wall:{1:[0,"id"],2:[0,"type"],3:[0,"count"],4:[2,"points","point",10]},
    point:{1:[5,"x"],2:[5,"y"]},
};
const need=(ok,message)=>{if(!ok) throw new TypeError(message);};
const digest=body=>createHash("sha256").update(body).digest("hex");
function parse(body) {
    need(Buffer.isBuffer(body) && body.length>0 && body.length<=MAX,"Invalid plan body size");
    let budget=8192;
    function decode(bytes,schema) {
        const result={}, slices=[];
        let i=0;
        function uint() {
            let value=0n;
            for(let n=0;n<10 && i<bytes.length;n++) {
                const b=bytes[i++];
                need(n<9 || b<2,"Varint overflow");
                value|=BigInt(b&127)<<BigInt(n*7);
                if(b<128) return value;
            }
            throw new TypeError("Truncated plan varint");
        }
        while(i<bytes.length) {
            need(--budget>=0,"Plan field budget");
            const start=i, key=uint(), type=Number(key&7n), f=Number(key>>3n);
            const tagEnd=i;
            need(key>=8n && key<=0xffffffffn,"Invalid plan tag");
            const rule=schemas[schema][f];
            if(rule) need(rule[0]===type,"Unexpected wire type");
            let value;
            if(type===0) {
                value=uint();
                if(rule) {need(value<=0xffffffffn,"Plan scalar overflow"); value=Number(value);}
            } else {
                const len=type===2?Number(uint()):type===5?4:type===1?8:-1;
                need(len>=0 && len<=bytes.length-i,"Invalid plan length/wire");
                value=bytes.subarray(i,i+len);
                i+=len;
            }
            const node={f,raw:bytes.subarray(start,i),tag:bytes.subarray(start,tagEnd)};
            slices.push(node);
            if(!rule) continue;
            const [,prop,child,max]=rule;
            if(max) {
                result[prop]??=[];
                need(result[prop].length<max,"Repeated plan field budget");
            } else need(!Object.hasOwn(result,prop),"Duplicate singular plan field");
            if(child==="string") {
                need(value.length<=1024,"Plan name budget");
                value=decodeUtf8(value, {ignoreBOM: true});
            } else if(child) {
                node.child=decode(value,child);
                value=node.child.result;
            } else if(type===5) {
                value=value.readFloatLE();
                need(Number.isFinite(value),"Nonfinite plan point");
            }
            if(max) result[prop].push(value);
            else result[prop]=value;
        }
        return {slices,result};
    }
    return decode(body,"plan");
}
function varint(value) {
    const bytes=[];
    do {const b=value&127;value>>>=7;bytes.push(b|(value?128:0));} while(value);
    return Buffer.from(bytes);
}
const rewrap=(node,data)=>Buffer.concat([node.tag,varint(data.length),data]);
const word=value=>Number.isInteger(value) && value>=0 && value<=0xffffffff;
const byteId=value=>Number.isInteger(value) && value>=1 && value<=255;
const finitePoint=p=>p && Number.isFinite(p.x) && Number.isFinite(p.y);

function decodePlan(body) {
    return {plan:parse(body).result,digest:digest(body)};
}
function roundTripPlan(body) {
    return Buffer.concat(parse(body).slices.map(node=>node.raw));
}
function validateCompleteNamedPlan(plan) {
    need(word(plan.mapId) && plan.mapId>0 && word(plan.planId) && plan.planId>0,"Expected nonzero native map and named plan IDs");
    need(typeof plan.planName==="string" && Array.isArray(plan.rooms) && plan.rooms.length>0,"Missing complete named plan");
    need(new Set(plan.rooms.map(r=>r.id)).size===plan.rooms.length,"Repeated native room ID");
    for(const r of plan.rooms) {
        need(byteId(r.id) && typeof r.name==="string" && r.nameLength===Buffer.byteLength(r.name) && r.nameLength<=255 &&
            !r.name.includes("\0") && word(r.cleanStatus) && r.cleanStatus<=255 && (!r.point||finitePoint(r.point)),"Invalid native room record");
    }
    if(plan.walls) {
        const w=plan.walls, entries=w.entries??[];
        need(w.mapId===plan.mapId && w.planId===plan.planId && w.count===entries.length,"Restriction collection is not bound to the same plan");
        need(new Set(entries.map(e=>e.id)).size===entries.length,"Repeated restriction ID");
        // An explicitly empty record is opaque collateral, not permission to
        // interpret it as a line or drop it from the specimen.
        for(const e of entries) need(word(e.id) && word(e.type) && e.count===(e.points??[]).length &&
            (e.points??[]).every(finitePoint),"Invalid restriction entry");
    }
}

// Preconditions are caller assertions from an independently collected *complete*
// plan specimen, not a status report or a RobotMap. No verified stock getter for
// such a specimen or writer producer exists on the adapter socket.
/** @typedef {{expectedDigest?: string, mapId?: number, planId?: number}} PlanVersion */
/** @typedef {{shape: "segment"|"rectangle", restrictionId: number, points: {x: number, y: number}[]}} RestrictionEdit */
/**
 * @param {Buffer} body
 * @param {PlanVersion & {roomId?: number, expectedName?: string, name?: string}} change
 */
function patchRoomName(body,{expectedDigest,mapId,planId,roomId,expectedName,name}={}) {
    const tree=parse(body), plan=tree.result;
    need(expectedDigest===digest(body),"Plan changed since read");
    validateCompleteNamedPlan(plan);
    need(plan.mapId===mapId && plan.planId===planId && byteId(roomId),"Plan or room identity mismatch");
    const nameBytes=typeof name==="string" && name.length<=128 && isDisplayRoomLabel(name) ? Buffer.from(name) : null;
    need(nameBytes && nameBytes.length>0 && nameBytes.length<=128 && decodeUtf8(nameBytes, {ignoreBOM: true})===name,"Invalid proposed room name");
    const r=tree.slices.find(n=>n.f===5 && n.child.result.id===roomId);
    need(r && r.child.result.name===expectedName && name!==expectedName,"Room absent, changed, or already named");
    if (nameBytes.length===r.child.result.nameLength) {
        // Neither the explicit length nor either protobuf envelope needs to
        // change. Preserve their original encodings and patch only the name.
        const field=r.child.slices.find(n=>n.f===3);
        const result=Buffer.from(body);
        nameBytes.copy(result,field.raw.byteOffset-body.byteOffset+field.raw.length-nameBytes.length);
        return result;
    }
    // The lengths change, but the original field tags need not be regenerated.
    const changed=Buffer.concat(r.child.slices.map(n=>n.f===2?Buffer.concat([n.tag,varint(nameBytes.length)]):n.f===3?rewrap(n,nameBytes):n.raw));
    const next=Buffer.concat(tree.slices.map(n=>n===r?rewrap(n,changed):n.raw));
    validateCompleteNamedPlan(parse(next).result);
    return next;
}
// Disposable replay only: a matching name is not sufficient if anything
// else in the reviewed plan changed. This is not proof of a native apply.
function verifyRoomNameReplay(before, edit, readback) {
    const expected=patchRoomName(before,edit);
    return Buffer.isBuffer(readback) && expected.equals(readback) ? "exact-specimen-match" : "indeterminate";
}
// Offline only: rewrite the coordinates of an existing four-point rectangle.
// The specimen's native type and traversal are preserved; this assigns no
// meaning to that type and does not imply lossless firmware application.
/**
 * @param {Buffer} body
 * @param {PlanVersion & {restrictionId?: number, points?: RestrictionEdit["points"]}} change
 */
function patchRestrictionPoints(body,{expectedDigest,mapId,planId,restrictionId,points}={},count,check) {
    const tree=parse(body), plan=tree.result;
    need(expectedDigest===digest(body),"Plan changed since read");
    validateCompleteNamedPlan(plan);
    need(plan.mapId===mapId && plan.planId===planId && word(restrictionId),"Plan or restriction identity mismatch");
    const walls=tree.slices.find(n=>n.f===6);
    const wall=walls?.child.slices.find(n=>n.f===4 && n.child.result.id===restrictionId);
    need(wall?.child.result.count===count,"Unexpected restriction point count");
    const next=check(wall.child.result.points,points);
    // Coordinates are fixed32 and the parser's raw slices share the input
    // buffer. Patch only the four-byte payloads, retaining even nonminimal
    // tag and length encodings inside and around the edited record.
    const result=Buffer.from(body);
    let index=0;
    for(const node of wall.child.slices) {
        if(node.f!==4) continue;
        const point=next[index++];
        for(const leaf of node.child.slices) {
            if(leaf.f!==1 && leaf.f!==2) continue;
            const value=leaf.f===1?point.x:point.y;
            const payload=leaf.raw.length-4;
            // Numerical equality includes signed zero; keep the original bits.
            if(leaf.raw.readFloatLE(payload)===value) continue;
            const offset=leaf.raw.byteOffset-body.byteOffset+payload;
            result.writeFloatLE(value,offset);
        }
    }
    validateCompleteNamedPlan(parse(result).result);
    return result;
}
function patchRestrictionRectangle(body,edit) {
    const {rectanglePoints}=require("./geometry.cjs");
    return patchRestrictionPoints(body,edit,4,(original,points)=>{
        const before=rectanglePoints(original), next=rectanglePoints(points);
        const direction=p=>[Math.sign(p[1].x-p[0].x), Math.sign(p[1].y-p[0].y),
            Math.sign(p[2].x-p[1].x), Math.sign(p[2].y-p[1].y)].join();
        need(direction(before)===direction(next),"Rectangle traversal changed");
        return next;
    });
}
// Only rewrites an existing two-point record in a disposable specimen.
// The native type remains opaque; this is not a virtual-wall writer.
function patchRestrictionSegment(body,edit) {
    const {numberPoint,equalPoint}=require("./wire.cjs");
    return patchRestrictionPoints(body,edit,2,(original,points)=>{
        need(Array.isArray(points) && points.length===2,"Expected two restriction endpoints");
        const next=Array.from(points,numberPoint);
        need(!equalPoint(...original) && !equalPoint(...next),"Degenerate restriction segment");
        return next;
    });
}
// For disposable replay only. An unchanged export or a partially matching
// rectangle is not evidence of the expected complete plan specimen.
function verifyRestrictionRectangleReplay(before, edit, readback) {
    return verifyRestrictionReplay(patchRestrictionRectangle,before,edit,readback);
}
function verifyRestrictionSegmentReplay(before,edit,readback) {
    return verifyRestrictionReplay(patchRestrictionSegment,before,edit,readback);
}
function verifyRestrictionReplay(patch,before,edit,readback) {
    const expected=patch(before,edit);
    if (!Buffer.isBuffer(readback) || expected.equals(before) || !expected.equals(readback)) {
        return "indeterminate";
    }
    return "exact-specimen-match";
}
// A Valetudo restriction edit can affect more than one record. Replay those
// edits against one reviewed plan without dispatch or partially publishing it.
/**
 * @param {Buffer} body
 * @param {PlanVersion & {edits?: RestrictionEdit[]}} change
 */
function patchRestrictionBatch(body,{expectedDigest,mapId,planId,edits}={}) {
    const plan=decodePlan(body);
    need(plan.digest===expectedDigest,"Plan changed since read");
    need(Array.isArray(edits) && edits.length>0 && edits.length<=20,"Invalid restriction edit count");
    const seen=new Set();
    let result=body;
    for (const {shape,restrictionId,points} of edits) {
        need(!seen.has(restrictionId),"Repeated restriction edit");
        seen.add(restrictionId);
        const patch=shape==="rectangle" ? patchRestrictionRectangle : shape==="segment" ? patchRestrictionSegment : null;
        need(patch,"Unknown replay restriction shape");
        const next=patch(result,{expectedDigest:digest(result),mapId,planId,restrictionId,points});
        // This is a list of changes, not a replacement list containing untouched records.
        need(!next.equals(result),"Restriction batch contains an unchanged record");
        result=next;
    }
    return result;
}
function verifyRestrictionBatchReplay(before,edit,readback) {
    return verifyRestrictionReplay(patchRestrictionBatch,before,edit,readback);
}
// Offline removal from one exact named-plan specimen. Keep the collection
// wrapper, including when the resulting list is empty. Opaque entries may
// be retained but are not eligible for removal by this geometry operation.
/**
 * @param {Buffer} body
 * @param {PlanVersion & {restrictionIds?: number[]}} change
 */
function patchRestrictionRemoval(body,{expectedDigest,mapId,planId,restrictionIds}={}) {
    const tree=parse(body), plan=tree.result;
    need(expectedDigest===digest(body),"Plan changed since read");
    validateCompleteNamedPlan(plan);
    need(plan.mapId===mapId && plan.planId===planId,"Plan identity mismatch");
    need(Array.isArray(restrictionIds) && restrictionIds.length>0 && restrictionIds.length<=20,"Invalid restriction removal count");
    const ids=new Set(restrictionIds);
    need(ids.size===restrictionIds.length && [...ids].every(word),"Invalid or repeated restriction removal ID");
    const walls=tree.slices.find(n=>n.f===6);
    const targets=walls?.child.slices.filter(n=>n.f===4 && ids.has(n.child.result.id)) ?? [];
    const {equalPoint}=require("./wire.cjs");
    const {rectanglePoints}=require("./geometry.cjs");
    need(targets.length===ids.size && targets.every(({child:{result:{count,points}}})=>{
        if(count===2) return !equalPoint(...points);
        if(count!==4) return false;
        try { rectanglePoints(points); return true; }
        catch(error) { if(error instanceof TypeError) return false; throw error; }
    }),"Restriction absent or opaque");
    const removed=new Set(targets);
    const count=walls.child.result.count-removed.size;
    const changed=Buffer.concat(walls.child.slices.filter(n=>!removed.has(n))
        .map(n=>n.f===3?Buffer.concat([n.tag,varint(count)]):n.raw));
    const result=Buffer.concat(tree.slices.map(n=>n===walls?rewrap(n,changed):n.raw));
    validateCompleteNamedPlan(parse(result).result);
    return result;
}
function verifyRestrictionRemovalReplay(before,edit,readback) {
    return verifyRestrictionReplay(patchRestrictionRemoval,before,edit,readback);
}
// Coordinate edits and removals can share a single reviewed specimen. The
// intermediate specimen stays local, and a record cannot be edited and removed.
/**
 * @param {Buffer} body
 * @param {PlanVersion & {edits?: RestrictionEdit[], restrictionIds?: number[]}} change
 */
function patchRestrictionDelta(body,{expectedDigest,mapId,planId,edits=[],restrictionIds=[]}={}) {
    need(Array.isArray(edits) && Array.isArray(restrictionIds) && edits.length+restrictionIds.length>0 &&
        edits.length+restrictionIds.length<=20,"Invalid restriction delta count");
    const removals=new Set(restrictionIds);
    need(!edits.some(edit=>removals.has(edit?.restrictionId)),"Restriction cannot be changed and removed");
    const changed=edits.length ? patchRestrictionBatch(body,{expectedDigest,mapId,planId,edits}) : body;
    return restrictionIds.length ? patchRestrictionRemoval(changed,{
        expectedDigest:edits.length ? digest(changed) : expectedDigest,mapId,planId,restrictionIds
    }) : changed;
}
function verifyRestrictionDeltaReplay(before,edit,readback) {
    return verifyRestrictionReplay(patchRestrictionDelta,before,edit,readback);
}
module.exports={patchRestrictionDelta,verifyRestrictionDeltaReplay,patchRestrictionRemoval,verifyRestrictionRemovalReplay,decodePlan,roundTripPlan,patchRoomName,verifyRoomNameReplay,patchRestrictionRectangle,verifyRestrictionRectangleReplay,patchRestrictionSegment,verifyRestrictionSegmentReplay,patchRestrictionBatch,verifyRestrictionBatchReplay};
