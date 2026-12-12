"use strict";
const {randomUUID}=require("node:crypto");
const wire=require("./wire.cjs");
const metadata=require("./metadata.cjs");
const {createMapTransform,rectanglePoints}=require("./geometry.cjs");

// Construct a new reducer on every connected epoch. Caller supplies monotonic
// times, and ignores callbacks belonging to a disconnected peer.
class MapObservations {
    #epoch;
    #seq=0;
    #connected=true;
    #lastTime=0;
    #inventory=null;
    #pending=null;
    #preview=null;
    #passive=null;
    #savedCurrent=null;
    #savedCurrentDisplay=null;
    #previewRequest=null;
    #intent=null;
    #usedRenameRevision=0;
    #usedSelectionRevision=0;
    #waitingNoticeSpent=false;
    constructor(epoch) {
        wire.need(Number.isSafeInteger(epoch) && epoch>=0,"Invalid epoch");
        this.#epoch=epoch;
    }
    #time(now) {
        wire.need(Number.isFinite(now) && now>=this.#lastTime,"Nonmonotonic observation time");
        this.#lastTime=now;
    }
    begin(operation,params,now,timeout=15_000) {
        wire.need(this.#connected,"Map observation epoch disconnected");
        this.#time(now);
        this.#expire(now);
        wire.need(!["awaiting-observation","submitted"].includes(this.#intent?.status),"Map mutation already in flight");
        wire.need(Number.isFinite(timeout) && timeout>0 && timeout<=60_000 && Number.isFinite(now+timeout),"Invalid map timeout");
        const plan=prepareMapOperation(operation,params,this.snapshot(now));
        wire.need(plan.nativeWrite,"Only native writes have a mutation intent");
        const rename=operation==="renameSavedMap";
        if (rename) {
            wire.need(params.inventoryRevision>this.#usedRenameRevision,"Saved-map rename revision already used");
            this.#usedRenameRevision=params.inventoryRevision;
        }
        if (operation==="selectSavedMap") {
            wire.need(this.#inventory.sequence>this.#usedSelectionRevision,"Saved-map selection inventory already used");
            this.#usedSelectionRevision=this.#inventory.sequence;
        }
        if (operation==="decideWaitingMap") {
            wire.need(!this.#waitingNoticeSpent,"Pending-map notice already used");
            this.#waitingNoticeSpent=true;
        }
        const requestId=rename ? plan.requestId : plan.command.uuid;
        this.#intent={operation,params:structuredClone(params),status:"awaiting-observation",
            epoch:this.#epoch,requestId,after:this.#seq,deadline:now+timeout};
        return plan;
    }
    markSubmitted(requestId,now) {
        this.#time(now);
        this.#expire(now);
        if (this.#intent?.requestId===requestId && this.#intent.status==="awaiting-observation") {
            this.#intent.status="submitted";
            this.#intent.after=this.#seq;
        }
    }
    markSendUncertain(requestId,now) {
        this.#time(now);
        this.#expire(now);
        if (this.#intent?.requestId===requestId && ["awaiting-observation","submitted"].includes(this.#intent.status)) {
            this.#intent.status="indeterminate";
        }
    }
    expectCurrentPreview(mapId, now, deadline) {
        this.expectPreview(mapId, now, deadline, false);
    }
    expectPreview(mapId, now, deadline, browse) {
        this.#time(now);
        this.#previewRequest = browse || this.#inventory?.reportedCurrentId === mapId ? {mapId, deadline, browse} : null;
    }
    retireCurrentPreview() {
        this.#savedCurrent=this.#savedCurrentDisplay=null;
        if (!this.#previewRequest?.browse) this.#previewRequest=null;
    }
    disconnect() {
        this.#connected=false;
        this.#inventory=this.#pending=this.#preview=this.#passive=this.#savedCurrent=this.#savedCurrentDisplay=this.#previewRequest=null;
        this.#seq++;
        if (this.#intent && ["awaiting-observation","submitted"].includes(this.#intent.status)) this.#intent.status="indeterminate";
    }
    #expire(now) {
        if (this.#previewRequest && now >= this.#previewRequest.deadline) this.#previewRequest = null;
        if (this.#intent && now>=this.#intent.deadline && ["awaiting-observation","submitted"].includes(this.#intent.status)) {
            this.#intent.status="indeterminate";
        }
    }
    ingest(frame,epoch,now,inflated) {
        if (!this.#connected || epoch!==this.#epoch) return {kind:"ignored",reason:"different-epoch"};
        this.#time(now);
        this.#expire(now);
        let report=wire.decodeMapReport(frame);
        if (report.kind==="ignored") report=metadata.classifyMapFrame(frame,this.#previewRequest?.mapId,inflated);
        if (report.kind==="invalid" || report.kind==="ignored") return report;
        const {projection,...observation}=report;
        const sample={...observation,receivedAt:now,sequence:++this.#seq};
        const previousDisplay=this.#savedCurrentDisplay;
        let browseResult;
        switch (report.kind) {
            case "inventory":
                this.#inventory=sample;
                if (this.#previewRequest && !(this.#previewRequest.browse ?
                    sample.maps.some(map => map.addressable && map.id === this.#previewRequest.mapId) :
                    sample.reportedCurrentId === this.#previewRequest.mapId)) this.#previewRequest=null;
                if (!sample.emptyUnverified && this.#preview && !this.hasSavedMap(this.#preview.map.id)) {
                    this.#preview=null;
                }
                // Stock also emits [] after a parse failure. Do not erase an
                // already displayed saved snapshot on that ambiguous signal.
                // Pending reads above are still invalidated and cannot revive.
                if (!sample.emptyUnverified && sample.reportedCurrentId !== this.#savedCurrent?.map.id) {
                    this.#savedCurrent=this.#savedCurrentDisplay=null;
                }
                break;
            case "pending":
                // Repeated non-clear notices cannot distinguish a new map
                // from a replay of the same unresolved waiting episode.
                if (sample.state==="clear") this.#waitingNoticeSpent=false;
                this.#pending=sample;
                break;
            case "geometry":
                if (report.provenance==="saved-preview") {
                    // A delayed export must not repopulate a withdrawn map.
                    if (!this.#inventory || this.#inventory.emptyUnverified || this.hasSavedMap(report.map.id)) {
                        this.#preview=sample;
                    }
                    const request=this.#previewRequest;
                    if (report.map.id !== request?.mapId) break;
                    this.#previewRequest=null;
                    if (request.browse) {
                        // Only the waiting caller receives these runs. Never cache another display raster.
                        browseResult={status:"header-matched",session:this.#epoch,mapId:report.map.id,selector:frame.selector,
                            source:"stock-saved-map",correlation:"header-id-match-only",sourceFreshness:"unverified",
                            projectionStatus:projection.status, map:projection.options ?? null};
                    }
                    if (!request.browse && report.map.id === this.#inventory?.reportedCurrentId) {
                        this.#savedCurrent={...sample, provenance:"saved-current", correlation:"header-id-match-only",
                            sourceFreshness:"unverified", projectionStatus:projection.status};
                        this.#savedCurrentDisplay=projection.options ? Object.freeze({
                            session:this.#epoch, receivedAt:now, sequence:sample.sequence, mapId:report.map.id,
                            provenance:"saved-current", correlation:"header-id-match-only", selector:frame.selector,
                            constructorOptions:projection.options, restrictions:report.map.restrictions,
                            grid: Object.freeze({width:report.map.width, height:report.map.height, resolution:report.map.resolution,
                                minX:report.map.minX, minY:report.map.minY, maxX:report.map.maxX, maxY:report.map.maxY}),
                        }) : null;
                    }
                } else this.#passive=sample;
        }
        const intent=this.#intent;
        if (intent?.operation==="renameSavedMap" && ["awaiting-observation","submitted"].includes(intent.status) &&
            report.kind==="inventory" && !report.emptyUnverified &&
            (!wire.requestMapId(report.reportedCurrentId) || report.reportedCurrentId===intent.params.mapId ||
                !report.maps.some(m=>m.id===intent.params.mapId && m.addressable))) {
            // The offline model covers an observed non-current target only.
            // Relisting or switching back must not revive the old intent.
            intent.status="indeterminate";
        }
        // An inventory report is a projection, not attribution or durable success.
        if (intent?.status==="submitted" && sample.sequence>intent.after && report.kind==="inventory" && !report.emptyUnverified) {
            if (intent.operation==="selectSavedMap" && report.reportedCurrentId===intent.params.mapId) {
                intent.status="reported-effect";
            } else if (intent.operation==="renameSavedMap" &&
                report.maps.some(m=>m.id===intent.params.mapId && m.name===intent.params.name)) {
                intent.status="name-reported";
                intent.readback={mapId:intent.params.mapId,name:intent.params.name,inventoryRevision:sample.sequence,
                    source:"saved-map-inventory",correlation:"unverified",durability:"unverified"};
            }
        }
        return {kind:report.kind, displayChanged:previousDisplay!==this.#savedCurrentDisplay,
            ...(browseResult ? {browseResult} : {})};
    }
    savedCurrentDisplay() { return this.#savedCurrentDisplay; }
    reportedCurrentMapId() { return this.#inventory?.reportedCurrentId; }
    hasSavedMap(mapId) { return this.#inventory?.maps.some(map => map.addressable && map.id === mapId) === true; }
    snapshot(now) {
        this.#time(now);
        this.#expire(now);
        const age=record=>record && {...record,age:now-record.receivedAt};
        return structuredClone({epoch:this.#epoch,connected:this.#connected,inventory:age(this.#inventory),pending:age(this.#pending),
            preview:age(this.#preview),savedCurrent:age(this.#savedCurrent),passive:age(this.#passive),intent:this.#intent});
    }
}

// Controller must own connection, native-write policy, exclusivity, before-send
// state validation, and UUID. No default transport and no route-to-cmd passthrough.
function prepareMapOperation(operation, params={}, state={}, requestId=randomUUID()) {
    const {exact,need}=wire;
    let command, nativeWrite=false;
    const inventory=state.inventory;
    const saved=mapId => {
        need(inventory && inventory.age<=15_000 && inventory.age>=0 &&
            inventory.maps.some(m=>m.id===mapId && m.addressable),"No current saved-map inventory entry");
    };
    const waiting=()=>{
        need(state.pending && state.pending.age<=15_000 && state.pending.age>=0 && state.pending.state!=="clear", "Pending map not observed in this epoch");
    };
    switch(operation) {
        case "getSavedMaps":
            need(exact(params,[]),"Unexpected list params");
            command=wire.getSavedMaps(); break;
        case "inspectSavedMap":
            need(exact(params,["mapId"]),"Expected mapId"); saved(params.mapId);
            command=wire.inspectSavedMap(params.mapId); break;
        case "selectSavedMap":
            need(exact(params,["mapId"]),"Expected mapId"); saved(params.mapId);
            need(inventory.reportedCurrentId!==params.mapId,"Map already reported selected");
            nativeWrite=true; command=wire.selectSavedMap(params.mapId,requestId); break;
        case "renameSavedMap":
            // Model-only. A local inventory sequence cannot guard the native
            // waiting-map flag or make the current-plan branch unreachable.
            need(exact(params,["mapId","name","session","inventoryRevision","confirm"]) && params.confirm===true,
                "Expected explicitly confirmed saved-map rename");
            need(state.connected===true && Number.isSafeInteger(params.session) && params.session===state.epoch,
                "Saved-map rename session changed");
            saved(params.mapId);
            need(Number.isSafeInteger(params.inventoryRevision) && params.inventoryRevision>0 &&
                params.inventoryRevision===inventory.sequence,"Saved-map inventory revision changed");
            need(wire.requestMapId(inventory.reportedCurrentId) && inventory.reportedCurrentId!==params.mapId,
                "Target must not be the reported current map");
            need(!inventory.maps.some(m=>m.id===params.mapId && m.name===params.name),"Name already reported");
            return {command:wire.renameSavedMap(params.mapId,params.name),requestId,nativeWrite:true,
                dispatchable:false,outcome:"offline-only"};
        case "decideWaitingMap":
            need(exact(params,["action"]),"Expected waiting-map action"); waiting();
            need(params.action!=="save" || state.pending.state==="save","Ambiguous pending notice: explicit saved-map target required for replacement");
            nativeWrite=true; command=wire.decideWaitingMap(params.action,requestId); break;
        case "replaceWaitingMap":
            need(exact(params,["mapId"]),"Expected replacement mapId"); waiting(); saved(params.mapId);
            // Value 1 collapses waiting types 12 and 13; their E branches differ.
            throw new Error("Waiting-map replacement is unavailable without native waiting subtype");
        case "mergeRooms": case "splitRoom": case "setRestrictions":
            throw new Error("No independently attributed editable map generation on this socket");
        case "renameRoom":
            // Stock set_room_name can write the selected plan regardless of the
            // requested map ID; that same ID can affect a separate booking.
            throw new Error("Room rename requires verified active-plan identity and stock writer ownership");
        default: throw new TypeError("Unsupported map operation");
    }
    return {command,nativeWrite,...(nativeWrite ? {dispatchable:false} : {}),outcome:"submission-only"};
}

// Interface for a controller-owned, typed API extension. Passive snapshots are
// not converted to native upstream capabilities with stronger guarantees.
/** @param {{submit?: Function, readSnapshot?: Function}} options */
function createMapManagement({submit,readSnapshot}={}) {
    wire.need(typeof submit==="function" && typeof readSnapshot==="function","Expected typed submit and snapshot access");
    return Object.freeze({
        getSnapshot:()=>readSnapshot(),
        refreshSavedMaps:()=>submit("getSavedMaps",{}),
        inspectSavedMap:mapId=>submit("inspectSavedMap",{mapId}),
        selectSavedMap:mapId=>submit("selectSavedMap",{mapId}),
        decideWaitingMap:action=>submit("decideWaitingMap",{action})
    });
}

module.exports={...wire,...metadata,createMapTransform,rectanglePoints,MapObservations,prepareMapOperation,createMapManagement};
