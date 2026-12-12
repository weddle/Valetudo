"use strict";

const { EventEmitter } = require("node:events");
const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { buildPreferenceRead, buildPreferenceWrite, reducePreference } = require("../features/cleaning");
const { buildMaintenanceCommand, createMaintenanceReports, operations } = require("../features/maintenance/index.cjs");
const { MapObservations, prepareMapOperation, exact, requestMapId } = require("../features/maps/index.cjs");
const { renameRoom: buildRenameRoom, mergeRooms: buildMergeRooms, splitRoom: buildSplitRoom, decideWaitingMap: buildDecideWaitingMap, selectSavedMap: buildSelectSavedMap, deleteSavedMap: buildDeleteSavedMap } = require("../features/maps/wire.cjs");
const { validBoundary } = require("../features/maps/geometry.cjs");
const { savedGrid, worldToDisplay } = require("../features/maps/saved-grid-projection.cjs");
const { stockMapMatchesSaved } = require("../features/maps/stock-map-stream.cjs");
const { CURRENT_POSITION_COMMAND } = require("../features/maps/current-position.cjs");
const { NativeScheduleBridge, buildNativeScheduleCommand, isNativeScheduleCommand } = require("../features/native-scheduling/index.cjs");
const { MAX_COMPRESSED_MAP_BYTES } = require("./ObservationStore");

const OpenRobot = require("./OpenRobotStatus");
const Timer = require("./OpenRobotTimer");
const Navigation = require("./OpenRobotNavigation");
const Targets = require("./OpenRobotTargets");
const tripOperations = ["openRobotTargets", "openRobotGoTo", "openRobotResumeGoTo", "openRobotSpot", "openRobotResumeSpot"];

const APP_ALIVE = Object.freeze({ cmd: "app_alive" });
const GET_STATUS = Object.freeze({ cmd: "get_status" });
const MAP_PREVIEW_INTERVAL_MS = 3000; // Limit overlapping uncorrelated native classification latches.
const POSITION_READ_INTERVAL_MS = 3000; // Local admission only; not a reply window or poll cadence.
const POSITION_DISPLAY_LEASE_MS = 10_000;
const HEARTBEAT_LIMIT_MS = 180_000; // Pinned RobotApp app-alive latch expiry.
const vacuum = (value) => Object.freeze({ cmd: "set_mode", type: 0, value: value, vacuum_mop_mode: 0 });
const CONTROL = Object.freeze({
    start: vacuum(1),
    pause: vacuum(2),
    resume: vacuum(1),
    stop: vacuum(0),
    home: Object.freeze({ cmd: "set_mode", type: 3, value: 1 }),
});

function failure(code, message) {
    return Object.assign(new Error(message), { code: code });
}

function deferred() {
    let resolve;
    /** @type {(reason: Error) => void} */
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res; reject = rej;
    });
    return { promise: promise, resolve: resolve, reject: reject };
}

/**
 * Owns one injected RobotAppTransport and ObservationStore. The transport
 * must emit disconnect after each attempted session closes. Do not drive
 * the transport separately. Connection events describe local I/O only.
 */
class RuntimeController extends EventEmitter {
    #transport;
    #store;
    #enableControls;
    #heartbeatIntervalMs;
    #session = null;
    #allowNativeWrites;
    #readTimeoutMs;
    #stockTracking;
    #maintenance = createMaintenanceReports();
    #maskedMaintenance;
    #suppressCurrent = false;
    #preferences = null;
    #bookings;
    #bookingPolicy;
    #nativeRuntime = false;
    #extendedStatus;
    #confirmedResets = false;

    /**
     * @param {object} options
     * @param {import("./RobotAppTransport").RobotAppTransport} [options.transport]
     * @param {import("./ObservationStore").ObservationStore} [options.store]
     * @param {boolean} [options.enableControls]
     * @param {boolean} [options.allowNativeWrites]
     * @param {boolean} [options.requireNative]
     * @param {number} [options.heartbeatIntervalMs]
     * @param {number} [options.readTimeoutMs]
     * @param {boolean} [options.stockTracking]
     * @param {boolean} [options.allowNativeBookingEdits]
     * @param {boolean} [options.allowNativeBookingReconciliation]
     */
    constructor({ transport, store, enableControls = false, allowNativeWrites = false,
        heartbeatIntervalMs = 60_000, readTimeoutMs = 3000, stockTracking = false, requireNative = false,
        allowNativeBookingEdits = false, allowNativeBookingReconciliation = false } = {}) {
        super();
        if (!["connect", "close", "sendJson", "on", "removeListener"].every(key => typeof transport?.[key] === "function")) {
            throw new TypeError("A RobotApp transport is required");
        }
        if (!["ingestFrame", "resetSession", "snapshot"].every(key => typeof store?.[key] === "function")) {
            throw new TypeError("An observation store is required");
        }
        if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1 || heartbeatIntervalMs >= HEARTBEAT_LIMIT_MS) {
            throw new RangeError("heartbeatIntervalMs must be a positive integer below 180000");
        }
        if (!Number.isInteger(readTimeoutMs) || readTimeoutMs < 1 || readTimeoutMs > 15_000) {
            throw new RangeError("readTimeoutMs must be an integer from 1 to 15000");
        }
        this.#allowNativeWrites = allowNativeWrites === true && enableControls === true;
        this.#readTimeoutMs = readTimeoutMs;
        this.#stockTracking = stockTracking === true;
        this.#nativeRuntime = requireNative === true;
        this.#extendedStatus = requireNative === true;
        this.#transport = transport;
        this.#store = store;
        this.#enableControls = enableControls === true;
        this.#heartbeatIntervalMs = heartbeatIntervalMs;
        this.#bookingPolicy = Object.freeze({
            allowNativeBookingEdits: this.#allowNativeWrites && allowNativeBookingEdits === true,
            allowNativeBookingReconciliation: this.#allowNativeWrites && allowNativeBookingReconciliation === true,
        });
        this.#bookings = new NativeScheduleBridge({...this.#bookingPolicy, submit: binding => this.#submitBookingWire(binding)});
    }

    snapshot() {
        const snapshot = this.#store.snapshot();
        const s = this.#session;
        const {saved, native, report} = this.#trackingDisplay(s, snapshot);
        const displayKey = native?.raster ?? saved;
        const pose = s?.stockPose;
        const source = native ?? (saved && this.#stockTracking && stockMapMatchesSaved(report, saved) &&
            s.stockMapReceivedAt >= (s.savedDisplaySince ?? Infinity) ? report : null);
        // Wall timestamps remain useful for diagnostics, but clock changes
        // must neither extend nor shorten the local display lease.
        const now = performance.now();
        const age = source ? now - s.stockMapReceivedAt : NaN;
        const embedded = age >= 0 && age < POSITION_DISPLAY_LEASE_MS && source.grid !== s?.hiddenEmbeddedGrid ? source.pose : undefined;
        // The timer notifies subscribers, but a delayed timer must not extend GET visibility.
        const poseAge = now - pose?.receivedAt;
        const marker = pose && pose.display === displayKey && poseAge >= 0 && poseAge < POSITION_DISPLAY_LEASE_MS ? pose.points : embedded;
        const trail = source?.path?.segments;
        return {...snapshot, ...(saved ? {savedCurrentDisplay: saved} : {}),
            ...(native ? {nativeDisplay: native} : {}),
            ...(marker ? {reportedPose: marker} : {}), ...(trail ? {reportedTrail: trail} : {})};
    }

    #trackingDisplay(s, snapshot = this.#store.snapshot()) {
        const saved = s?.maps?.savedCurrentDisplay();
        if (!this.#stockTracking || !s) {
            return {saved: saved};
        }
        const id = s.trackingMapId;
        const candidate = snapshot.stockMap;
        const report = candidate?.session === s.epoch && candidate.grid !== s.invalidatedStockGrid &&
            (id === undefined || candidate.mapId === 0 || candidate.mapId === id) ? candidate : null;
        return {saved: id === undefined || saved?.mapId === id ? saved : null,
            native: report?.raster ? report : null, report: report};
    }

    maintenanceSnapshot() {
        const snapshot = this.#maintenance.snapshot();
        if (!this.#suppressCurrent && snapshot.current?.value.durationSeconds !== undefined) {
            const mission = this.openRobotSnapshot()?.mission;
            const kind = {1: "clean", 7: "zones", 25: "rooms"}[snapshot.current.value.mode];
            if (mission && !mission.paused && mission.kind === kind) {
                const value = Object.freeze({...snapshot.current.value,
                    durationSeconds: mission.toolSeconds, areaCm2: mission.cleanedCm2});
                const current = Object.freeze({...snapshot.current, value: value, receivedAt: this.#session.openRobot.receivedAt});
                return Object.freeze({...snapshot, current: current});
            }
        }
        if (!this.#suppressCurrent || !snapshot.current) {
            return snapshot;
        }
        if (this.#maskedMaintenance?.source !== snapshot) {
            this.#maskedMaintenance = {source: snapshot, value: Object.freeze({...snapshot, current: null})};
        }
        return this.#maskedMaintenance.value;
    }

    get mapDetail() {
        return this.#store.preferHighDetail === false ? "5 cm" : "Automatic";
    }

    set mapDetail(value) {
        if (!["Automatic", "5 cm"].includes(value)) {
            throw new TypeError("Unknown map detail setting");
        }
        this.#store.preferHighDetail = value === "Automatic";
    }

    get nativeRuntime() {
        return this.#nativeRuntime;
    }

    openRobotSnapshot() {
        return OpenRobot.current(this.#session, performance.now());
    }

    preferenceSnapshot() {
        return this.#preferences;
    }
    featureAvailability() {
        return {connected: this.#session?.phase === "connected", previewAvailable: this.#store.mapsEnabled === true};
    }
    mapSnapshot() {
        return this.#session?.maps?.snapshot(performance.now()) ?? null;
    }

    activeDisplayGrid(liveOnly = false) {
        const s = this.#session;
        if (!s || s.phase !== "connected") {
            return null;
        }
        const {saved, native} = this.#trackingDisplay(s);
        const display = liveOnly ? native : native ?? saved;
        if (!display?.grid) {
            return null;
        }
        const grid = savedGrid(display.grid);
        if (!grid) {
            return null;
        }
        return {mapId: display.mapId, grid: grid};
    }

    mapCaptureSnapshot() {
        return this.#store.mapCaptureSnapshot?.() ?? null;
    }

    positionSnapshot() {
        return this.#store.positionSnapshot?.() ?? null;
    }

    nativeBookingSnapshot() {
        const {session, revision, report} = this.#bookings.snapshot();
        return Object.freeze({session: session ?? null, revision: revision, report: report ?? null,
            ...this.#bookingPolicy, connected: this.#session?.phase === "connected", replaceAvailable: false});
    }

    async #executeBooking(s, operation, params) {
        const keys = ["session", "revision", "confirmed"];
        if (operation !== "refresh") {
            keys.push("request", "expectPresent");
        }
        if (!exact(params, keys) || typeof params.session !== "string" || params.session.length === 0 ||
            !Number.isSafeInteger(params.revision) || params.revision < 0 || params.confirmed !== true ||
            (operation === "delete" && (!exact(params.request, ["orderId"]) || params.expectPresent !== true)) ||
            (operation === "replace" && (typeof params.expectPresent !== "boolean" ||
                !exact(params.request, ["orderId", "enabled", "days", "hour", "minute", "mapId", "roomIds"])))) {
            throw new TypeError("Expected exact confirmed native appointment request");
        }
        if (operation === "delete") {
            buildNativeScheduleCommand("delete", params.request);
        } // Includes reserved-ID rejection.
        if (!(operation === "refresh" ? this.#bookingPolicy.allowNativeBookingReconciliation : this.#bookingPolicy.allowNativeBookingEdits)) {
            throw failure("ERR_RUNTIME_BOOKING_POLICY", "Native appointment operation is disabled");
        }
        if (!s || s.phase !== "connected") {
            throw failure("ERR_RUNTIME_NOT_CONNECTED", "RobotApp bootstrap has not completed");
        }
        if (s.busy) {
            throw failure("ERR_RUNTIME_BUSY", "RobotApp write already pending");
        }
        const {session, revision, report} = this.#bookings.snapshot();
        if (params.session !== session || params.revision !== revision ||
            (operation !== "refresh" && !report?.orders) ||
            (operation === "delete" && !report.orders.some(row => row.id === params.request.orderId))) {
            throw failure("ERR_RUNTIME_BOOKING_REVISION", "Current native appointment projection required");
        }
        if (operation === "replace") {
            throw failure("ERR_RUNTIME_MAP_UNAVAILABLE", "Verified active map required for appointment replacement");
        }
        return this.#bookings.execute({...params, operation: operation});
    }

    async #submitBookingWire({session, command, mapGeneration}) {
        const s = this.#session;
        if (!s || s.phase !== "connected" || s.bookingSession !== session) {
            throw failure("ERR_RUNTIME_NOT_CONNECTED", "Native appointment session ended");
        }
        if (s.busy) {
            throw failure("ERR_RUNTIME_BUSY", "RobotApp write already pending");
        }
        if (mapGeneration !== undefined || !["get_order", "delete_order"].includes(command.cmd) ||
            !isNativeScheduleCommand(command, this.#bookingPolicy)) {
            throw failure("ERR_RUNTIME_BOOKING_POLICY", "Native appointment wire form is unavailable");
        }
        await this.#write(s, command);
    }

    // Closed typed dispatcher; no callers provide RobotApp wire objects.
    async submit(operation, params) {
        const s = this.#session;
        let message, waitFor, nativeWrite = false;
        switch (operation) {
            case "reconcileNativeBookings": return this.#executeBooking(s, "refresh", params);
            case "deleteNativeBooking": return this.#executeBooking(s, "delete", params);
            case "replaceNativeBooking": return this.#executeBooking(s, "replace", params);
            case "readFan": case "readCarpet": case "readMapMemory":
                if (params !== undefined) {
                    throw new TypeError("Read takes no parameters");
                }
                waitFor = operation === "readFan" ? "fan" : operation === "readCarpet" ? "carpet" : "mapMemory";
                message = buildPreferenceRead(waitFor);
                break;
            case "writeFan": case "writeCarpet":
                nativeWrite = true;
                message = buildPreferenceWrite(operation === "writeFan" ? "fan" : "carpet", params);
                break;
            case "getSavedMaps":
                message = prepareMapOperation(operation, params).command;
                break;
            case "readCurrentPosition":
                if (params !== undefined) {
                    throw new TypeError("Position read takes no parameters");
                }
                message = CURRENT_POSITION_COMMAND;
                break;
            case "browseSavedMap":
                if (!exact(params, ["mapId", "session"]) || !requestMapId(params.mapId) ||
                    !Number.isSafeInteger(params.session) || params.session < 0) {
                    throw new TypeError("Expected mapId and session");
                }
                break;
            case "inspectSavedMap":
                if (!exact(params, ["mapId"]) || !requestMapId(params.mapId)) {
                    throw new TypeError("Expected addressable mapId");
                }
                break;
            case "cleanRooms": {
                nativeWrite = true;
                const ids = params?.roomsId;
                if (!Array.isArray(ids) || ids.length < 1 || ids.length > 50 || new Set(ids).size !== ids.length ||
                    !Array.from(ids).every(id => Number.isInteger(id) && id >= 1 && id <= 255)) {
                    throw new TypeError("Expected 1–50 native room IDs");
                }
                message = {cmd: "set_room_clean", rooms_id: ids, value: 1, vacuum_mop_mode: 0};
                break;
            }
            case "cleanZones": {
                nativeWrite = true;
                const areas = params?.areas;
                if (!Array.isArray(areas) || areas.length < 1 || areas.length > 20 ||
                    !Array.from(areas).every(a => validBoundary(a?.PointList, 4))) {
                    throw new TypeError("Expected 1–20 zone areas");
                }
                message = {cmd: "set_area_clean", areas: areas, type: 6, value: 1, vacuum_mop_mode: 0};
                break;
            }
            case "renameRoom":
                nativeWrite = true;
                message = buildRenameRoom(params?.mapId, params?.roomId, params?.name, randomUUID().replace(/-/g, "").slice(0, 16));
                break;
            case "mergeRooms":
                nativeWrite = true;
                message = buildMergeRooms(params?.mapId, params?.roomA, params?.roomB, randomUUID().replace(/-/g, "").slice(0, 16));
                break;
            case "splitRoom":
                nativeWrite = true;
                message = buildSplitRoom(params?.mapId, params?.roomId, params?.pA, params?.pB, randomUUID().replace(/-/g, "").slice(0, 16));
                break;
            case "setRestrictions": {
                nativeWrite = true;
                const list = params?.virwallList;
                if (!Array.isArray(list) || list.length > 20) {
                    throw new TypeError("Expected 0–20 restrictions");
                }
                for (const wall of list) {
                    const count = wall?.Type === 5 ? 2 : wall?.Type === 6 ? 4 : 0;
                    if (!count || wall.Count !== count || !validBoundary(wall.PointList, count)) {
                        throw new TypeError("Invalid virtual wall or restricted zone");
                    }
                }
                message = {cmd: "set_virwall", VirwallCount: list.length, virwallList: list, uuid: randomUUID().replace(/-/g, "").slice(0, 16)};
                break;
            }
            case "decideWaitingMap":
                nativeWrite = true;
                message = buildDecideWaitingMap(params?.action, randomUUID().replace(/-/g, "").slice(0, 16));
                break;
            case "selectSavedMap":
                nativeWrite = true;
                if (!requestMapId(params?.mapId)) {
                    throw new TypeError("Expected addressable mapId");
                }
                message = buildSelectSavedMap(params.mapId, randomUUID().replace(/-/g, "").slice(0, 16));
                break;
            case "deleteSavedMap":
                nativeWrite = true;
                if (!requestMapId(params?.mapId)) {
                    throw new TypeError("Expected addressable mapId");
                }
                message = buildDeleteSavedMap(params.mapId, randomUUID().replace(/-/g, "").slice(0, 16));
                break;
            case "openRobotAudio": {
                nativeWrite = true;
                if (params !== undefined) {
                    throw new TypeError("Locate takes no parameters");
                }
                const audio = this.openRobotSnapshot()?.audio;
                if (!audio) {
                    throw failure("ERR_RUNTIME_UNAVAILABLE", "Local speaker control unavailable");
                }
                if (s.waiters.has(operation) || audio.result === "pending") {
                    throw failure("ERR_RUNTIME_BUSY", "Speaker already in use");
                }
                message = {cmd: "open_robot_locate", request: {requestId: randomUUID().replace(/-/g, "")}};
                break;
            }
            case "openRobotTargets": {
                nativeWrite = true;
                this.#checkMotion(false);
                const current = this.openRobotSnapshot();
                const grid = this.activeDisplayGrid(true)?.grid;
                if (!current?.targets || !current.timer?.ticket || !current.idle || !grid ||
                    current.floors?.result === "pending") {
                    throw failure("ERR_RUNTIME_UNAVAILABLE", "Targeted cleaning requires an idle robot and a current map");
                }
                const request = {requestId: randomUUID().replace(/-/g, ""), ticket: current.timer.ticket,
                    floorId: current.timer.floorId, bounds: [grid.minX, grid.minY, grid.maxX, grid.maxY],
                    selection: params?.selection, options: params?.options};
                if (!Targets.validRequest(request)) {
                    throw new TypeError("Invalid cleaning selection");
                }
                message = {cmd: "open_robot_targets", request: request};
                break;
            }
            case "openRobotSpot":
            case "openRobotResumeSpot": {
                nativeWrite = true;
                if (params !== undefined) {
                    throw new TypeError("Spot cleaning takes no parameters");
                }
                this.#checkMotion(false);
                const current = this.openRobotSnapshot();
                const resume = operation === "openRobotResumeSpot";
                if (!current?.spot?.mapped || !current.timer?.ticket || current.dock?.contact !== false ||
                    current.floors?.result === "pending" || (resume ?
                    !current.mission?.paused || current.mission.kind !== "spot" || !current.spot.center :
                    !current.idle || current.mission?.kind !== "idle")) {
                    throw failure("ERR_RUNTIME_UNAVAILABLE", "Spot cleaning requires a ready, undocked robot on mapped floor");
                }
                const request = {requestId: randomUUID().replace(/-/g, ""), ticket: current.timer.ticket,
                    floorId: current.timer.floorId, resume: resume};
                if (!Navigation.validSpot(request)) {
                    throw new TypeError("Invalid spot clean request");
                }
                message = {cmd: "open_robot_spot", request: request};
                break;
            }
            case "openRobotGoTo":
            case "openRobotResumeGoTo": {
                nativeWrite = true;
                const current = this.openRobotSnapshot();
                this.#checkMotion(false);
                const resume = operation === "openRobotResumeGoTo";
                const departing = !resume && current?.dock?.contact === true && current.navigation?.dockStart === true;
                if (!current?.navigation || !current.timer?.ticket || (!departing && current.dock?.contact !== false) ||
                    current.floors?.result === "pending") {
                    throw failure("ERR_RUNTIME_UNAVAILABLE", "Go To requires a ready robot, a current floor and confirmed dock status");
                }
                if (resume ? (params !== undefined || !current.mission?.paused || current.mission.kind !== "goto" ||
                    !current.navigation.target) : !current.idle) {
                    throw failure("ERR_RUNTIME_UNAVAILABLE", "Stop the current task before selecting a destination");
                }
                const action = resume ? {kind: "resume", target: current.navigation.target} :
                    Navigation.start(this.activeDisplayGrid(true)?.grid, params, departing);
                const request = {requestId: randomUUID().replace(/-/g, ""), ticket: current.timer.ticket,
                    floorId: current.timer.floorId, action: action};
                if (!Navigation.validRequest(request)) {
                    throw new TypeError("Invalid destination");
                }
                message = {cmd: "open_robot_goto", request: request};
                break;
            }
            case "openRobotTimer": {
                nativeWrite = true;
                const current = this.openRobotSnapshot();
                if (!current?.timer?.ticket || !current.idle || !current.armed || !current.telemetryFresh ||
                    current.localizing || params?.ticket !== current.timer.ticket || params.floorId !== current.timer.floorId) {
                    throw failure("ERR_RUNTIME_UNAVAILABLE", "Idle timer admission expired");
                }
                if (s.waiters.has(operation) || s.waiters.has("openRobotFloor")) {
                    throw failure("ERR_RUNTIME_BUSY", "Timer or floor operation pending");
                }
                const request = {...params, requestId: randomUUID().replace(/-/g, "")};
                if ((request.options && !current.targets) || !Timer.validRequest(request)) {
                    throw new TypeError("Invalid timer request");
                }
                message = {cmd: "open_robot_timer", request: request};
                break;
            }
            case "openRobotFloor": {
                nativeWrite = true;
                const current = this.openRobotSnapshot();
                if (!current?.floors) {
                    throw failure("ERR_RUNTIME_MAP_UNAVAILABLE", "Open Robot map storage unavailable");
                }
                if (s.waiters.has(operation) || current.floors.result === "pending") {
                    throw failure("ERR_RUNTIME_BUSY", "Floor operation already pending");
                }
                if (!params || Object.hasOwn(params, "requestId")) {
                    throw new TypeError("Invalid operation");
                }
                const request = {...params, requestId: randomUUID().replace(/-/g, "")};
                if (!OpenRobot.validRequest(request)) {
                    throw new TypeError("Invalid floor request");
                }
                if (current.recoveryRequired && current.wheelFault === "discontinuity" &&
                    ["new", "restore"].includes(request.action) &&
                    (!current.telemetryFresh || current.hazardActive !== false || current.wheelAckPending !== false)) {
                    throw failure("ERR_RUNTIME_HAZARD", "Set the robot down safely and wait for fresh wheel data.");
                }
                if (request.expectedRevision !== undefined) {
                    const {revisions, slots} = current.floors;
                    const expected = Object.hasOwn(slots, request.slot) ? revisions?.[request.slot] : "empty";
                    if (!revisions || expected !== request.expectedRevision) {
                        throw failure("ERR_RUNTIME_MAP_UNAVAILABLE", "The saved floor has changed");
                    }
                }
                if (request.action === "carpet" && (!current.carpet || !current.idle || current.localizing ||
                    request.floorId !== current.timer?.floorId || request.slot !== current.timer?.slot ||
                    !current.timer.rooms.length || !request.rooms.every(id => current.timer.rooms.includes(id)))) {
                    throw failure("ERR_RUNTIME_MAP_UNAVAILABLE", "Confirm the room layout and select the active saved floor");
                }
                const startup = current.floors.startup;
                if (["pin", "unpin"].includes(request.action) && !startup) {
                    throw failure("ERR_RUNTIME_MAP_UNAVAILABLE", "Startup floor storage unavailable");
                }
                if (request.action === "pin" && (!current.idle || current.localizing || startup.failed ||
                    startup.slot !== null || request.floorId !== current.timer?.floorId || request.slot !== current.timer?.slot)) {
                    throw failure("ERR_RUNTIME_MAP_UNAVAILABLE", "Select the active save and clear any previous startup floor");
                }
                if ((["save", "delete"].includes(request.action) && startup &&
                    (startup.slot === request.slot || (startup.failed && !startup.slot))) ||
                    (request.action === "unpin" && startup.slot && startup.slot !== request.slot)) {
                    throw failure("ERR_RUNTIME_MAP_UNAVAILABLE", "Check the selected startup floor");
                }
                if (["restore", "rename", "delete", "pin"].includes(request.action) &&
                    !Object.hasOwn(current.floors.slots, request.slot)) {
                    throw failure("ERR_RUNTIME_MAP_UNAVAILABLE", "Selected floor is missing");
                }
                message = {cmd: "open_robot_floor", request: request};
                break;
            }
            case "mappingPass":
                nativeWrite = true;
                message = {cmd: "set_mode", type: 7, value: 1};
                break;
            default:
                if (typeof operation !== "string" || !Object.hasOwn(operations, operation)) {
                    throw failure("ERR_RUNTIME_ACTION", "Unsupported typed operation");
                }
                message = buildMaintenanceCommand(operation, params, !!this.openRobotSnapshot()?.settings);
                nativeWrite = operations[operation] === "native-data-write";
                if (operation === "readQuietHours") {
                    waitFor = "quietHours";
                }
                if (operation === "readConsumables") {
                    waitFor = "consumables";
                }
        }
        if (nativeWrite && !this.#allowNativeWrites) {
            throw failure("ERR_RUNTIME_NATIVE_WRITES_DISABLED", "Native data writes are disabled");
        }
        if (!s || s.phase !== "connected") {
            throw failure("ERR_RUNTIME_NOT_CONNECTED", "RobotApp bootstrap has not completed");
        }
        if (["cleanRooms", "cleanZones", "mappingPass"].includes(operation)) {
            this.#checkMotion(false);
            if (["spot", "goto"].includes(this.openRobotSnapshot()?.mission?.kind)) {
                throw failure("ERR_RUNTIME_BUSY", "Stop the current task before starting a new one");
            }
        }
        if ((tripOperations.includes(operation) && (s.waiters.has("openRobotTimer") || s.waiters.has("openRobotFloor"))) ||
            ((tripOperations.includes(operation) || ["openRobotFloor", "openRobotTimer", "mappingPass", "cleanRooms",
                "cleanZones"].includes(operation)) && tripOperations.some(k => s.waiters.has(k)))) {
            throw failure("ERR_RUNTIME_BUSY", "A navigation or floor request is pending");
        }
        if (operation === "resetConsumable" && this.#nativeRuntime) {
            const status = this.openRobotSnapshot();
            if (!status || status.stale || (this.#confirmedResets && !status.maintenance)) {
                throw failure("ERR_RUNTIME_UNAVAILABLE", "Wait for a current consumable report");
            }
            if (status.maintenance) {
                if (status.maintenance.storage === "error") {
                    throw failure("ERR_RUNTIME_STORAGE", "Check the robot storage before resetting a counter");
                }
                if (s.busy || s.waiters.has(operation) || status.maintenance.result === "pending") {
                    throw failure("ERR_RUNTIME_BUSY", "A robot write is pending");
                }
                if (!("resetType" in message)) {
                    throw new TypeError("Expected a supported vacuum consumable");
                }
                const request = {requestId: randomUUID().replace(/-/g, ""), part: message.resetType};
                const ack = await this.#read(s, {cmd: "open_robot_reset", request: request}, operation, 4500);
                if (ack.part !== request.part || !["saved", "memory"].includes(ack.result)) {
                    throw failure("ERR_RUNTIME_STORAGE", "Counter reset could not be confirmed on disk. Check the counter before retrying.");
                }
                return ack;
            }
        }
        if (operation === "openRobotTargets") {
            if (s.busy) {
                throw failure("ERR_RUNTIME_BUSY", "RobotApp write already pending");
            }
            const ack = await this.#read(s, message, operation, 4500);
            if (ack.result !== "started") {
                throw failure("ERR_RUNTIME_NAVIGATION", "Targeted cleaning refused: " + ack.result);
            }
            return ack;
        }
        if (operation === "openRobotSpot" || operation === "openRobotResumeSpot") {
            if (s.busy) {
                throw failure("ERR_RUNTIME_BUSY", "RobotApp write already pending");
            }
            const ack = await this.#read(s, message, operation, 4500);
            if (ack.result !== "started") {
                throw failure("ERR_RUNTIME_NAVIGATION", "Spot cleaning refused: " + ack.result);
            }
            return ack;
        }
        if (operation === "openRobotGoTo" || operation === "openRobotResumeGoTo") {
            if (s.busy) {
                throw failure("ERR_RUNTIME_BUSY", "RobotApp write already pending");
            }
            const ack = await this.#read(s, message, operation, 4500);
            if (ack.result !== "started") {
                throw failure("ERR_RUNTIME_NAVIGATION", ack.result === "route" ?
                    "Choose a reachable point on mapped floor" : "Go To refused: " + ack.result);
            }
            return ack;
        }
        if (operation === "openRobotAudio") {
            if (s.busy) {
                throw failure("ERR_RUNTIME_BUSY", "RobotApp write already pending");
            }
            const ack = await this.#read(s, message, operation, 7000);
            if (!["played", "simulated"].includes(ack.result)) {
                throw failure("ERR_RUNTIME_AUDIO", ack.result === "muted" ?
                    "Speaker muted during quiet hours" : "Robot speaker " + ack.result);
            }
            return ack;
        }
        if (operation === "openRobotTimer") {
            if (s.busy) {
                throw failure("ERR_RUNTIME_BUSY", "RobotApp write already pending");
            }
            return this.#read(s, message, operation);
        }
        if (operation === "openRobotFloor") {
            if (s.busy) {
                throw failure("ERR_RUNTIME_BUSY", "RobotApp write already pending");
            }
            return this.#read(s, message, operation, 12000);
        }
        if (waitFor && s.waiters.has(waitFor)) {
            return s.waiters.get(waitFor).result;
        }
        if (s.busy) {
            throw failure("ERR_RUNTIME_BUSY", "RobotApp write already pending");
        }
        if (operation === "readCurrentPosition") {
            const now = performance.now();
            if (now < s.nextPositionReadAt) {
                throw failure("ERR_RUNTIME_BUSY", "Position read is rate-limited");
            }
            s.nextPositionReadAt = now + POSITION_READ_INTERVAL_MS;
            // No awaited match: an unsolicited or late report has the same shape.
        }
        const browse = operation === "browseSavedMap";
        if (operation === "inspectSavedMap" || browse) {
            if (browse && params.session !== s.epoch) {
                throw failure("ERR_RUNTIME_MAP_UNAVAILABLE", "Saved-map inventory session changed");
            }
            if (performance.now() < s.nextPreviewAt || s.waiters.has("savedMap")) {
                throw failure("ERR_RUNTIME_BUSY", "Saved-map preview window still open");
            }
            if (this.#store.mapsEnabled !== true) {
                throw failure("ERR_RUNTIME_MAP_UNAVAILABLE", "Map previews are disabled");
            }
            try {
                message = prepareMapOperation("inspectSavedMap", {mapId: params.mapId}, this.mapSnapshot()).command;
            } catch (err) {
                throw failure("ERR_RUNTIME_MAP_UNAVAILABLE", err.message);
            }
            const now = performance.now();
            s.nextPreviewAt = now + MAP_PREVIEW_INTERVAL_MS;
            // Set before writing: RobotApp may report before the write callback.
            s.maps.expectPreview(message.map_id, now, s.nextPreviewAt, browse);
            if (browse) {
                return this.#read(s, message, "savedMap", MAP_PREVIEW_INTERVAL_MS);
            }
        }
        if (waitFor) {
            return this.#read(s, message, waitFor);
        }
        await this.#write(s, message);
        this.#assertActive(s);
        const receipt = Object.freeze({status: "sent-unconfirmed", operation: operation});
        if (nativeWrite) {
            this.emit("command", receipt);
            if (operation === "selectSavedMap" || operation === "deleteSavedMap") {
                s.trackingMapId = operation === "selectSavedMap" ? params.mapId : undefined;
                s.stockPreviewRevision = undefined;
                s.stockInventoryRequested = false;
                setTimeout(() => {
                    if (this.#session === s && s.phase === "connected" && !s.busy) {
                        void this.submit("getSavedMaps").catch(() => {});
                    }
                }, 500).unref();
            }
            const followUp = operation === "writeFan" ? "readFan" :
                operation === "writeCarpet" ? "readCarpet" :
                    operation === "resetConsumable" ? "readConsumables" :
                        operation === "writeQuietHours" ? "readQuietHours" : null;
            if (followUp) {
                setTimeout(() => {
                    if (this.#session === s && s.phase === "connected" && !s.busy) {
                        void this.submit(followUp).catch(() => {});
                    }
                }, 400).unref();
            }
        }
        return receipt;
    }

    #read(s, message, kind, timeout = this.#readTimeoutMs) {
        const observation = deferred();
        const written = deferred();
        const cancellation = deferred();
        const waiter = {observation: observation, cancellation: cancellation, requestId: message.request?.requestId, mapId: kind === "savedMap" ? message.map_id : undefined};
        const deadline = kind === "savedMap" ? s.nextPreviewAt : performance.now() + timeout;
        let timer;
        const expire = () => {
            const remaining = deadline - performance.now();
            if (remaining > 0) {
                timer = setTimeout(expire, Math.ceil(remaining));
                return;
            }
            cancellation.reject(failure("ERR_RUNTIME_READ_TIMEOUT", "No new matching RobotApp observation arrived"));
        };
        timer = setTimeout(expire, Math.max(1, Math.ceil(deadline - performance.now())));
        // Even a synchronous response after dispatch can satisfy the waiter;
        // neither it alone nor the write alone is enough to complete the read.
        waiter.result = Promise.race([Promise.all([observation.promise, written.promise]), cancellation.promise]).then(([report]) => {
            this.#assertActive(s);
            if (performance.now() >= deadline) {
                throw failure("ERR_RUNTIME_READ_TIMEOUT", "RobotApp read window expired before completion");
            }
            return report;
        }).finally(() => {
            clearTimeout(timer);
            s.waiters.delete(kind);
        });
        s.waiters.set(kind, waiter);
        this.#write(s, message).then(written.resolve, written.reject);
        return waiter.result;
    }

    connect() {
        if (this.#session) {
            if (this.#session.phase !== "closing") {
                return this.#session.ready.promise;
            }
            return Promise.reject(failure("ERR_RUNTIME_CLOSING", "RobotApp session is closing"));
        }
        this.#store.resetSession();
        const epoch = this.#store.snapshot().session;
        this.#maintenance.resetSession(epoch);
        this.#preferences = reducePreference(null, null, {session: epoch, receivedAt: Date.now(), sequence: 0});
        const s = { phase: "bootstrapping", ready: deferred(), closed: deferred(), busy: false,
            epoch: epoch, maps: new MapObservations(epoch), waiters: new Map(), nextPreviewAt: 0, nextPositionReadAt: 0, preferenceSequence: 0 };
        // Do not allow a browser's stale confirmation to collide after process restart.
        s.bookingSession = randomUUID();
        this.#bookings.startSession(s.bookingSession);
        this.#session = s;
        s.onFrame = (frame) => this.#onFrame(s, frame);
        s.onError = (err) => this.#shutdown(s, err);
        s.onDisconnect = (err) => this.#onDisconnect(s, err);
        this.#transport.on("frame", s.onFrame);
        this.#transport.on("error", s.onError);
        this.#transport.on("disconnect", s.onDisconnect);
        void this.#bootstrap(s);
        return s.ready.promise;
    }

    close() {
        const s = this.#session;
        if (!s) {
            return Promise.resolve();
        }
        this.#shutdown(s);
        return s.closed.promise;
    }

    #checkMotion(returning) {
        const status = this.openRobotSnapshot();
        if (this.#nativeRuntime && (!status?.telemetryFresh || !["serial", "simulated"].includes(status.backend))) {
            throw failure("ERR_RUNTIME_UNAVAILABLE", "Wait for fresh chassis data.");
        }
        if (this.#nativeRuntime && status?.armed !== true) {
            throw failure("ERR_RUNTIME_DISARMED", "Open Robot motors are disarmed.");
        }
        if (this.#nativeRuntime && status?.hazardActive) {
            throw failure("ERR_RUNTIME_HAZARD", "Clear the cliff or wheel drop before starting a task.");
        }
        if (status?.dustbinInstalled === false) {
            throw failure("ERR_RUNTIME_DUSTBIN", "Install the dustbin before starting a task.");
        }
        if (status?.localizing) {
            throw failure("ERR_RUNTIME_MAP_UNAVAILABLE", "Verify the active map before starting a task.");
        }
        if (this.#nativeRuntime && status?.wheelAckPending) {
            throw failure("ERR_RUNTIME_HAZARD", "Wait for the wheel controller to acknowledge the stop.");
        }
        const level = status?.battery?.level;
        if (level === "blocked") {
            throw failure("ERR_RUNTIME_BATTERY", "Battery voltage outside operating range or recovering. Motion is blocked.");
        }
        if (!returning && (level === "reserve" || level === "low")) {
            throw failure("ERR_RUNTIME_BATTERY", "Low battery. Recharge before starting another task.");
        }
    }

    async command(action) {
        if (typeof action !== "string" || !Object.hasOwn(CONTROL, action)) {
            throw failure("ERR_RUNTIME_ACTION", "Unsupported RobotApp action");
        }
        if (!this.#enableControls) {
            throw failure("ERR_RUNTIME_CONTROLS_DISABLED", "RobotApp controls are disabled");
        }
        // Type 0 calls a potential preference writer even for pause and end.
        // Read-back work status cannot prove the private RobotApp mode byte.
        if (action !== "home" && !this.#allowNativeWrites) {
            throw failure("ERR_RUNTIME_NATIVE_WRITES_DISABLED", "Global cleaning controls require native data write opt-in");
        }
        const s = this.#session;
        if (!s || s.phase !== "connected") {
            throw failure("ERR_RUNTIME_NOT_CONNECTED", "RobotApp bootstrap has not completed");
        }
        if (s.busy) {
            if (action !== "pause" && action !== "stop") {
                throw failure("ERR_RUNTIME_BUSY", "RobotApp write already pending");
            }
            // One urgent slot per connection. An end supersedes an unsent pause.
            if (!s.urgent) {
                s.urgent = {...deferred(), action: action};
            }
            if (action === "stop") {
                s.urgent.action = action;
            }
            return s.urgent.promise;
        }
        const {status, session} = this.snapshot();
        const field = status?.fields?.mode;
        const mode = status?.session === session && status?.grade === "cache" && field?.status === "ok" ?
            field.value : undefined;
        if (action === "resume" && ![4, 9, 27, 46].includes(mode)) {
            throw failure("ERR_RUNTIME_NOT_PAUSED", "Resume requires a supported paused mission in this session");
        }
        if (action === "start" && [31, 37].includes(mode)) {
            throw failure("ERR_RUNTIME_ACTION", "End this paused mission before starting a new clean");
        }
        if (action === "start" || action === "resume") {
            const job = this.openRobotSnapshot()?.mission;
            if (tripOperations.some(k => s.waiters.has(k))) {
                throw failure("ERR_RUNTIME_BUSY", "A navigation request is pending");
            }
            if (job?.kind === "spot") {
                if (!job.paused) {
                    throw failure("ERR_RUNTIME_BUSY", "Spot cleaning already running");
                }
                await this.submit("openRobotResumeSpot");
                return Object.freeze({status: "sent-unconfirmed", action: action});
            }
            if (job?.kind === "goto") {
                if (!job.paused) {
                    throw failure("ERR_RUNTIME_BUSY", "Go To already running");
                }
                await this.submit("openRobotResumeGoTo");
                return Object.freeze({status: "sent-unconfirmed", action: action});
            }
        }
        let message = CONTROL[action];
        // The stock pause code is shared by cleaning and return. Only a fresh
        // Open Robot report can distinguish a paused trip to the charger.
        if (mode === 4 && (action === "start" || action === "resume")) {
            const mission = this.openRobotSnapshot()?.mission;
            if (mission?.paused && mission.kind === "return") {
                message = CONTROL.home;
            }
        }
        if (action !== "home" && ([7, 9, 45, 46].includes(mode))) {
            message = {cmd: "set_mode", type: [7, 9].includes(mode) ? 6 : 7, value: message.value};
        }
        if (action !== "pause" && action !== "stop") {
            this.#checkMotion(message === CONTROL.home);
        }
        await this.#write(s, message);
        this.#assertActive(s);
        const receipt = Object.freeze({ status: "sent-unconfirmed", action: action });
        this.emit("command", receipt);
        return receipt;
    }

    #assertActive(s) {
        if (this.#session !== s || s.phase === "closing") {
            throw s.reason ?? failure("ERR_RUNTIME_DISCONNECTED", "RobotApp session ended; outcome unknown");
        }
    }

    async #write(s, message) {
        this.#assertActive(s);
        s.busy = true;
        try {
            await this.#transport.sendJson(message);
            this.#assertActive(s);
        } catch (err) {
            this.#shutdown(s, err);
            throw err;
        } finally {
            s.busy = false;
            const urgent = s.urgent;
            if (urgent && s === this.#session && s.phase === "connected") {
                s.urgent = null;
                this.command(urgent.action).then(urgent.resolve, urgent.reject);
            }
        }
    }

    async #bootstrap(s) {
        try {
            await this.#transport.connect();
            this.#assertActive(s);
            await this.#write(s, APP_ALIVE);
            // Only an explicitly configured native pair asks for a larger report.
            await this.#write(s, this.#extendedStatus ?
                {...GET_STATUS, openRobotStatusBytes: OpenRobot.NATIVE_BYTES} : GET_STATUS);
            this.#assertActive(s);
        } catch (err) {
            this.#shutdown(s, err);
            return;
        }
        s.phase = "connected";
        s.timer = setInterval(() => {
            // Never enqueue a heartbeat behind a control or another heartbeat.
            if (this.#session === s && s.phase === "connected" && !s.busy) {
                void this.#write(s, APP_ALIVE).catch(() => { /* #write invalidated the session. */ });
            }
        }, this.#heartbeatIntervalMs);
        s.timer.unref();
        if (this.#stockTracking) {
            s.positionPoll = setInterval(() => {
                if (this.#session !== s || s.phase !== "connected" || s.busy) {
                    return;
                }
                const {saved, native} = this.#trackingDisplay(s);
                if (!saved && !native) {
                    // Read-only saved fallback. One inventory request and at most one
                    // preview per inventory revision; never select or activate a map.
                    const inventory = this.mapSnapshot()?.inventory;
                    const usableInventory = inventory?.age <= 15_000 && requestMapId(inventory.reportedCurrentId) &&
                        inventory.maps.some(row => row.addressable && row.id === inventory.reportedCurrentId) &&
                        (s.trackingMapId === undefined || inventory.reportedCurrentId === s.trackingMapId);
                    if (!usableInventory && !s.stockInventoryRequested) {
                        s.stockInventoryRequested = true;
                        void this.submit("getSavedMaps").catch(() => {});
                    } else if (performance.now() >= s.nextPreviewAt && !s.waiters.has("savedMap") &&
                        usableInventory && inventory.sequence !== s.stockPreviewRevision) {
                        s.stockPreviewRevision = inventory.sequence;
                        void this.submit("inspectSavedMap", {mapId: inventory.reportedCurrentId}).catch(() => {});
                    }
                    return;
                }
                // The standalone report cannot be registered to a transient ID-0 raster.
                // Keep its embedded tracking passive and resume reads on an identified display.
                if (native?.mapId === 0) {
                    return;
                }
                // Only the traced position getter; never get_current_map or a motion command.
                void this.submit("readCurrentPosition").catch(() => {});
            }, POSITION_READ_INTERVAL_MS);
            s.positionPoll.unref();
        }
        s.ready.resolve();
        this.emit("connection", "connected");
        if (s.phase === "connected") {
            this.emit("observation", this.snapshot());
        }
        void (async () => {
            for (const op of ["readFan", "readCarpet", "readConsumables", "readQuietHours"]) {
                if (this.#session !== s || s.phase !== "connected") {
                    break;
                }
                try {
                    await this.submit(op);
                } catch { /* Best-effort startup telemetry refresh. */ }
            }
        })();
    }

    #onFrame(s, frame) {
        if (this.#session !== s || s.phase === "closing") {
            return;
        }
        if (frame?.selector === OpenRobot.SELECTOR) {
            const report = OpenRobot.decode(frame.payload, this.#extendedStatus);
            // A stale connection must never fall back to generic timer starts.
            if (report?.backend === "serial" || report?.backend === "simulated") {
                this.#nativeRuntime = true;
            }
            if (report?.maintenance) {
                this.#confirmedResets = true;
            }
            const reset = s.waiters.get("resetConsumable");
            if (reset && report?.maintenance?.requestId === reset.requestId && report.maintenance.result !== "pending") {
                reset.observation.resolve(report.maintenance);
            }
            const targets = s.waiters.get("openRobotTargets");
            if (targets && report?.targets?.requestId === targets.requestId) {
                targets.observation.resolve(report.targets);
            }
            const spot = s.waiters.get("openRobotSpot") ?? s.waiters.get("openRobotResumeSpot");
            if (spot && report?.spot?.requestId === spot.requestId) {
                spot.observation.resolve(report.spot);
            }
            const point = s.waiters.get("openRobotGoTo") ?? s.waiters.get("openRobotResumeGoTo");
            if (point && report?.navigation?.requestId === point.requestId) {
                point.observation.resolve(report.navigation);
            }
            const speaker = s.waiters.get("openRobotAudio");
            if (speaker && report?.audio?.requestId === speaker.requestId && report.audio.result !== "pending") {
                speaker.observation.resolve(report.audio);
            }
            const timer = s.waiters.get("openRobotTimer");
            if (timer && report?.timer?.requestId === timer.requestId) {
                timer.observation.resolve(report.timer);
            }
            const waiter = s.waiters.get("openRobotFloor");
            if (waiter && report?.floors?.requestId === waiter.requestId && report.floors.result !== "pending") {
                waiter.observation.resolve(report.floors);
            }
            if (report || s.openRobot) {
                const now = performance.now();
                const key = OpenRobot.observationKey(report);
                const changed = key !== s.openRobot?.key || now >= s.openRobot?.until;
                s.openRobot = {report: report, key: key, receivedAt: Date.now(), until: now + OpenRobot.MAX_AGE_MS};
                clearTimeout(s.reportExpiry);
                if (report && this.#nativeRuntime) {
                    s.reportExpiry = setTimeout(() => {
                        if (this.#session === s && s.phase === "connected") {
                            this.emit("observation", this.snapshot());
                        }
                    }, OpenRobot.MAX_AGE_MS + 1);
                    s.reportExpiry.unref();
                }
                if (s.phase === "connected" && changed) {
                    this.emit("observation", this.snapshot());
                }
            }
            return;
        }
        // Map-capture diagnostics and preview classification share selector-17
        // inflation. The inflated slab exists only for this callback.
        let inflatedPreview = frame?.selector === 17 && this.#store.mapCaptureEnabled ? null : undefined;
        const result = this.#store.ingestFrame(frame, undefined, buffer => {
            inflatedPreview = buffer;
        });
        if (result.kind === "position" || ("reason" in result && result.reason === "position-payload")) {
            if (this.#stockTracking && s.phase === "connected" && result.kind === "position") {
                const report = this.positionSnapshot();
                const {saved, native, report: mapReport} = this.#trackingDisplay(s);
                const display = native ?? saved;
                const key = native?.raster ?? saved;
                const grid = display && savedGrid(display.grid);
                const fields = report?.fields;
                // Position and map reports can arrive independently. A delayed
                // position for another floor must not erase or extend the marker
                // on the floor we are displaying.
                if (display?.mapId > 0 && fields && fields.reportedMapId !== display.mapId) {
                    return;
                }
                const points = grid && display.mapId > 0 && fields?.reportedMapId === display.mapId && fields.validity !== "native-sentinel" &&
                    worldToDisplay(grid, fields.x, fields.y);
                const now = performance.now();
                const old = s.stockPose;
                const oldLeaseExpired = old && now - old.receivedAt >= POSITION_DISPLAY_LEASE_MS;
                const hideEmbedded = !!(grid && display.mapId > 0 && fields?.reportedMapId === display.mapId && !points &&
                    (native || stockMapMatchesSaved(mapReport, saved)) && mapReport.pose &&
                    s.hiddenEmbeddedGrid !== mapReport.grid);
                // A sentinel or out-of-grid report for the displayed floor
                // supersedes the older embedded pose, not the raster.
                if (hideEmbedded) {
                    s.hiddenEmbeddedGrid = mapReport.grid;
                }
                clearTimeout(s.positionExpiry);
                s.stockPose = points ? {display: key, nativeFrame: native && {mapId: native.mapId, grid: native.grid},
                    points: points, receivedAt: now} : null;
                if (points) {
                    s.positionExpiry = setTimeout(() => {
                        s.stockPose = null;
                        if (this.#session === s && s.phase === "connected") {
                            this.emit("observation", this.snapshot());
                        }
                    }, POSITION_DISPLAY_LEASE_MS);
                    s.positionExpiry.unref();
                }
                if (hideEmbedded || (points && oldLeaseExpired) || old?.display !== s.stockPose?.display ||
                    old?.points[0] !== points?.[0] || old?.points[1] !== points?.[1]) {
                    this.emit("observation", this.snapshot());
                }
            }
            return;
        }
        if (frame?.selector === 7) {
            this.#bookings.observe(s.bookingSession, frame);
        }
        const receipt = {session: s.epoch, receivedAt: Date.now()};
        const maintenance = this.#maintenance.ingestFrame(frame, receipt);
        if (result.kind === "status" || maintenance === "current") {
            // A newer status without valid metrics must not leave old task
            // statistics looking current. Non-status JSON cannot mask them.
            this.#suppressCurrent = maintenance !== "current";
            this.#maskedMaintenance = undefined;
        }
        if (maintenance === "quietHours" || maintenance === "consumables") {
            s.waiters.get(maintenance)?.observation.resolve(this.maintenanceSnapshot()[maintenance]);
        }
        let preferenceChanged = false;
        if (frame?.selector === 1) {
            const previous = this.#preferences;
            this.#preferences = reducePreference(previous, frame, {...receipt, sequence: ++s.preferenceSequence});
            for (const kind of ["fan", "carpet", "mapMemory"]) {
                if (previous[kind] !== this.#preferences[kind]) {
                    preferenceChanged = true;
                    s.waiters.get(kind)?.observation.resolve(this.#preferences[kind]);
                }
            }
        }
        let savedDisplayChanged = false;
        if (frame?.selector === 1 || frame?.selector === 2 ||
            // Honor the map memory profile; don't re-inflate 3/4 through a second decoder.
            (this.#store.mapsEnabled === true && frame?.selector === 17 && frame.payload?.length <= MAX_COMPRESSED_MAP_BYTES)) {
            const mapObservation = s.maps.ingest(frame, s.epoch, performance.now(), inflatedPreview);
            savedDisplayChanged = mapObservation.displayChanged;
            const browse = s.waiters.get("savedMap");
            if (mapObservation.kind === "inventory" && browse && !s.maps.hasSavedMap(browse.mapId)) {
                // The raster may already be buffered while the write is pending.
                // Reappearance of the same ID must not revive this transaction.
                browse.cancellation.reject(failure("ERR_RUNTIME_MAP_UNAVAILABLE", "Saved map disappeared during preview"));
            }
            if (mapObservation.browseResult) {
                browse?.observation.resolve(mapObservation.browseResult);
            }
        }
        const reportedMap = result.kind === "status" ? this.#store.snapshot().status?.fields?.current_map_id : null;
        const priorMapId = s.trackingMapId ?? (this.#stockTracking && reportedMap?.status === "ok" ?
            s.maps.reportedCurrentMapId() : undefined);
        const mapChanged = this.#stockTracking && reportedMap?.status === "ok" &&
            priorMapId !== null && priorMapId !== undefined && reportedMap.value !== priorMapId;
        const firstAddressableMap = this.#stockTracking && reportedMap?.status === "ok" &&
            (priorMapId === null || priorMapId === undefined) && requestMapId(reportedMap.value);
        if (reportedMap?.status === "ok") {
            s.trackingMapId = reportedMap.value;
        }
        let keepMatchingStartupRaster = false;
        if (mapChanged) {
            const stock = this.#store.snapshot().stockMap;
            // The first positive status may correct cached startup inventory.
            // Keep a raster already reporting that floor; later floor switches
            // still retire the previous raster even if its ID happens to match.
            keepMatchingStartupRaster = !s.hadAddressableTrackingStatus && stock?.mapId === reportedMap.value && !!stock.raster;
            if (!keepMatchingStartupRaster) {
                s.invalidatedStockGrid = stock?.grid;
            }
            // An A → B → A status transition must not resurrect A's old
            // fallback or allow a still-pending fallback from before the switch.
            s.maps.retireCurrentPreview();
            s.stockPreviewRevision = undefined;
        }
        if (reportedMap?.status === "ok") {
            s.hadAddressableTrackingStatus = true;
        }
        // A startup request without a usable inventory must not consume the
        // first identified floor's one fallback attempt. Repeated status for
        // that same floor still cannot trigger repeated inventory reads.
        if (mapChanged || firstAddressableMap) {
            s.stockInventoryRequested = false;
        }
        if (savedDisplayChanged) {
            s.savedDisplaySince = performance.now();
        }
        // A background saved preview may supply dock metadata. It does not
        // change the native raster frame or renew its standalone pose lease.
        if ((mapChanged && !keepMatchingStartupRaster) || ((mapChanged || savedDisplayChanged) && !s.stockPose?.nativeFrame)) {
            clearTimeout(s.positionExpiry);
            s.stockPose = null;
        }
        const stockPacket = result.stockMapChanged === true;
        if (this.#stockTracking && stockPacket) {
            s.stockMapReceivedAt = performance.now();
            // A newly received raster-bound position (including a no-fix report) supersedes an older standalone
            // report; receipt order still does not prove native sample freshness.
            // On a pose-less redraw carry the existing lease only in the same grid.
            const pose = s.stockPose;
            if (pose) {
                const {native, saved, report} = this.#trackingDisplay(s);
                const supersededOnSaved = !native && pose.display === saved && report?.hasPoseReport &&
                    stockMapMatchesSaved(report, saved) && s.stockMapReceivedAt >= (s.savedDisplaySince ?? Infinity);
                const prior = pose.nativeFrame;
                if (prior && native?.mapId === prior.mapId && !native.hasPoseReport &&
                    Object.keys(prior.grid).every(key => native.grid[key] === prior.grid[key])) {
                    pose.display = native.raster;
                } else if (prior || native || supersededOnSaved) {
                    // Retire superseded markers rather than letting them reappear
                    // when a later raster has no pose or the saved fallback returns.
                    clearTimeout(s.positionExpiry);
                    s.stockPose = null;
                }
            }
            clearTimeout(s.stockMapExpiry);
            s.stockMapExpiry = setTimeout(() => {
                if (this.#session === s && s.phase === "connected") {
                    this.emit("observation", this.snapshot());
                }
            }, POSITION_DISPLAY_LEASE_MS);
            s.stockMapExpiry.unref();
        }
        if (s.phase === "connected" && (result.kind === "status" || result.kind === "map" || preferenceChanged || savedDisplayChanged ||
            (this.#stockTracking && stockPacket))) {
            this.emit("observation", this.snapshot());
        }
    }

    #invalidate(s, reason) {
        if (s.phase === "closing") {
            return false;
        }
        s.phase = "closing";
        s.reason = reason;
        clearInterval(s.timer);
        clearInterval(s.positionPoll);
        clearTimeout(s.stockMapExpiry);
        clearTimeout(s.reportExpiry);
        clearTimeout(s.positionExpiry);
        s.stockPose = null;
        this.#store.resetSession();
        this.#maintenance.resetSession(null);
        this.#bookings.endSession();
        this.#maskedMaintenance = undefined;
        this.#suppressCurrent = false;
        this.#preferences = null;
        s.maps.disconnect();
        s.maps = null;
        for (const waiter of s.waiters.values()) {
            waiter.cancellation.reject(reason ?? failure("ERR_RUNTIME_DISCONNECTED", "RobotApp session ended"));
        }
        s.urgent?.reject(reason ?? failure("ERR_RUNTIME_DISCONNECTED", "RobotApp session ended before stop"));
        s.urgent = null;
        s.ready.reject(reason ?? failure("ERR_RUNTIME_DISCONNECTED", "RobotApp session ended"));
        return true;
    }

    #publishInvalidation(reason) {
        this.emit("observation", this.snapshot());
        if (reason && this.listenerCount("error") > 0) {
            this.emit("error", reason);
        }
    }

    #shutdown(s, reason) {
        if (this.#session !== s || !this.#invalidate(s, reason)) {
            return;
        }
        try {
            this.#publishInvalidation(reason);
        } finally {
            this.#transport.close();
        }
    }

    #onDisconnect(s, reason) {
        if (this.#session !== s) {
            return;
        }
        try {
            if (this.#invalidate(s, reason)) {
                this.#publishInvalidation(reason);
            }
        } finally {
            this.#transport.removeListener("frame", s.onFrame);
            this.#transport.removeListener("error", s.onError);
            this.#transport.removeListener("disconnect", s.onDisconnect);
            this.#session = null;
            s.closed.resolve();
            this.emit("connection", "disconnected", s.reason);
        }
    }
}

module.exports = { RuntimeController: RuntimeController };
