"use strict";

const Navigation = require("./OpenRobotNavigation");
const Targets = require("./OpenRobotTargets");
const Timer = require("./OpenRobotTimer");
const {decodeUtf8} = require("./StrictUtf8");
const SELECTOR = 0x4f520001;
const NATIVE_BYTES = 8192;
const MAX_AGE_MS = 2500; // Five default Everest report intervals.

function pose(value) {
    return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
}

function validName(name) {
    return typeof name === "string" && name.trim().length > 0 && Buffer.byteLength(name) <= 128 &&
        Buffer.from(name).toString() === name && [...name].every(c => {
        const code = c.codePointAt(0);
        return code >= 32 && (code < 127 || code > 159);
    });
}

function validRequestId(value) {
    return typeof value === "string" && /^[a-f0-9]{32}$/u.test(value);
}

function validReset(request) {
    return validRequestId(request?.requestId) && [1, 2, 3].includes(request.part) && Object.keys(request).length === 2;
}

function maintenanceStatus(r) {
    const value = r.maintenance;
    const memory = r.usageStorage === "memory";
    if (!value || !(memory ? value.storage === "memory" : ["saved", "pending", "error"].includes(value.storage))) {
        return null;
    }
    if (value.result === "idle" ? value.requestId !== null || value.part !== null :
        !validRequestId(value.requestId) || ![1, 2, 3].includes(value.part) ||
        !(memory ? value.result === "memory" : ["saved", "pending", "error", "unavailable"].includes(value.result))) {
        return null;
    }
    return Object.freeze({storage: value.storage, requestId: value.requestId, part: value.part, result: value.result});
}

function validLocate(request) {
    return validRequestId(request?.requestId) && Object.keys(request).length === 1;
}

function audioStatus(value, backend) {
    if (value?.result === "idle" && value.requestId === null) {
        return Object.freeze({requestId: null, result: "idle"});
    }
    if (validRequestId(value?.requestId) &&
        ["pending", "busy", "muted", "unavailable", "failed", backend === "serial" ? "played" : "simulated"].includes(value.result)) {
        return Object.freeze({requestId: value.requestId, result: value.result});
    }
}

function validRequest(request) {
    if (!request || typeof request !== "object" || Array.isArray(request) ||
        !validRequestId(request.requestId) ||
        !Number.isInteger(request.slot) || request.slot < 1 || request.slot > 5 ||
        !["save", "restore", "rename", "delete", "new", "pin", "unpin", "carpet"].includes(request.action)) {
        return false;
    }
    if (request.action === "carpet") {
        return Object.keys(request).length === 5 && validRequestId(request.floorId) && Targets.validRooms(request.rooms);
    }
    if (request.action === "pin") {
        return Object.keys(request).length === 4 && validRequestId(request.floorId);
    }
    const named = ["save", "rename"].includes(request.action);
    const guarded = Object.hasOwn(request, "expectedRevision");
    if (guarded && (!["save", "rename", "restore", "delete"].includes(request.action) ||
        !(validRequestId(request.expectedRevision) || request.action === "save" && request.expectedRevision === "empty"))) {
        return false;
    }
    return Object.keys(request).length === (named ? 4 : 3) + Number(guarded) && (!named || validName(request.name));
}

function mapSpace(value, slots) {
    if (!Number.isInteger(value?.maxArchiveBytes) || value.maxArchiveBytes < 12 || value.maxArchiveBytes > 16 * 1024 * 1024 ||
        !(value.availableBytes === null || Number.isSafeInteger(value.availableBytes) && value.availableBytes >= 0) ||
        !value.sizes || typeof value.sizes !== "object" || Array.isArray(value.sizes) ||
        Object.keys(value.sizes).length !== Object.keys(slots).length ||
        !Object.entries(value.sizes).every(([slot, bytes]) => Object.hasOwn(slots, slot) && Number.isInteger(bytes) &&
            bytes >= 12 && bytes <= value.maxArchiveBytes) ||
        !Array.isArray(value.unreadable) || value.unreadable.length > 5 ||
        new Set(value.unreadable).size !== value.unreadable.length ||
        !value.unreadable.every(id => Number.isInteger(id) && id >= 1 && id <= 5 && !Object.hasOwn(slots, id))) {
        return null;
    }
    return Object.freeze({
        availableBytes: value.availableBytes,
        maxArchiveBytes: value.maxArchiveBytes,
        sizes: Object.freeze(value.sizes),
        unreadable: Object.freeze(value.unreadable)
    });
}

function catalog(floors, native) {
    if (!floors?.slots || typeof floors.slots !== "object" || Array.isArray(floors.slots) ||
        !Object.entries(floors.slots).every(([id, name]) => /^[1-5]$/u.test(id) && validName(name)) ||
        !["idle", "ok", "busy", "storage", "invalid", "unavailable", "pending"].includes(floors.result) ||
        !(floors.result === "idle" ? floors.requestId === null : validRequestId(floors.requestId))) {
        return null;
    }
    const revisions = native && floors.revisions && typeof floors.revisions === "object" && !Array.isArray(floors.revisions) &&
        Object.entries(floors.revisions).every(([slot, id]) => Object.hasOwn(floors.slots, slot) && validRequestId(id));
    const dockSlots = revisions && Array.isArray(floors.dockSlots) && floors.dockSlots.length <= 5 &&
        new Set(floors.dockSlots).size === floors.dockSlots.length &&
        floors.dockSlots.every(slot => Number.isInteger(slot) && Object.hasOwn(floors.revisions, slot));
    const space = native && mapSpace(floors.space, floors.slots);
    const choice = floors.startup;
    const startup = native && choice && typeof choice.failed === "boolean" &&
        (choice.slot === null || (Number.isInteger(choice.slot) && choice.slot >= 1 && choice.slot <= 5));
    return Object.freeze({
        ...(space ? {space: space} : {}),
        ...(startup ? {startup: Object.freeze({slot: choice.slot, failed: choice.failed})} : {}),
        ...(revisions ? {revisions: Object.freeze(floors.revisions)} : {}),
        ...(dockSlots ? {dockSlots: Object.freeze(floors.dockSlots)} : {}),
        slots: Object.freeze(floors.slots),
        requestId: floors.requestId,
        result: floors.result
    });
}

function localization(r, dock) {
    const v = r.localization;
    if (typeof v?.dockObserved !== "boolean" || v.required !== 3 || !Number.isInteger(v.matched) ||
        v.matched < 0 || v.matched >= v.required || ![null, "waiting", "saved", "dock"].includes(v.seed) ||
        (v.seed !== null) !== (r.localizing === true && !r.recoveryRequired) ||
        ((v.seed === "waiting" || v.seed === null) && v.matched !== 0) ||
        (v.seed === "dock" && (!v.dockObserved || !dock?.contact)) ||
        (v.seed === "saved" && (!dock || (dock.contact && v.dockObserved)))) {
        return null;
    }
    return Object.freeze({dockObserved: v.dockObserved, seed: v.seed, matched: v.matched, required: v.required});
}

function mission(value) {
    if (!["idle", "clean", "rooms", "zones", "explore", "return", "goto", "spot"].includes(value?.kind) ||
        typeof value.paused !== "boolean" || (value.kind === "idle" && value.paused) ||
        !["cleanedCm2", "toolSeconds", "waypointsDone", "waypointsTotal"].every(key =>
            Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 0xffffffff) ||
        value.waypointsDone > value.waypointsTotal) {
        return null;
    }
    return Object.freeze({
        kind: value.kind,
        paused: value.paused,
        cleanedCm2: value.cleanedCm2,
        toolSeconds: value.toolSeconds,
        waypointsDone: value.waypointsDone,
        waypointsTotal: value.waypointsTotal
    });
}

function exploration(value) {
    if (!["depart", "observe", "travel", "search"].includes(value?.stage) ||
        !["visited", "skipped", "floorCm2"].every(k =>
            Number.isSafeInteger(value[k]) && value[k] >= 0 && value[k] <= 0xffffffff) ||
        value.visited + value.skipped > 64) {
        return null;
    }
    return Object.freeze({
        stage: value.stage, visited: value.visited, skipped: value.skipped, floorCm2: value.floorCm2
    });
}

function statistics(value) {
    const valid = n => Number.isSafeInteger(n) && n >= 0;
    if (!["memory", "saved", "pending", "error", "unreadable"].includes(value?.storage) ||
        !valid(value.count) || value.count > 0xffffffff || !valid(value.toolMs) || !valid(value.areaCm2) ||
        !Array.isArray(value.recent) || value.recent.length > Math.min(value.count, 5)) {
        return null;
    }
    let time = value.toolMs;
    let area = value.areaCm2;
    const recent = [];
    for (const run of value.recent) {
        if (!["clean", "zones", "rooms"].includes(run?.kind) ||
            !["covered", "return", "stopped", "battery", "interrupted"].includes(run.outcome) ||
            !(run.started === null || (Number.isSafeInteger(run.started) &&
                run.started >= 1577836800 && run.started <= 253402300799)) ||
            !valid(run.toolMs) || run.toolMs === 0 || run.toolMs > time ||
            !valid(run.areaCm2) || run.areaCm2 > 0xffffffff || run.areaCm2 > area) {
            return null;
        }
        time -= run.toolMs;
        area -= run.areaCm2;
        recent.push(Object.freeze({
            kind: run.kind, outcome: run.outcome, started: run.started,
            toolMs: run.toolMs, areaCm2: run.areaCm2
        }));
    }
    if (value.count === recent.length && (time || area)) {
        return null;
    }
    return Object.freeze({
        count: value.count, toolMs: value.toolMs, areaCm2: value.areaCm2,
        storage: value.storage, recent: Object.freeze(recent)
    });
}

function docking(value) {
    if (!["idle", "depart", "blocked", "transit", "align", "approach", "backout", "docked", "failed"].includes(value?.stage) ||
        typeof value.contact !== "boolean" || !Number.isInteger(value.retries) ||
        value.retries < 0 || value.retries > 255) {
        return null;
    }
    return Object.freeze({stage: value.stage, contact: value.contact, retries: value.retries});
}

function power(value) {
    if (!["normal", "low", "reserve", "blocked"].includes(value?.level) ||
        !Number.isInteger(value.decivolts) || value.decivolts < 0 || value.decivolts > 255) {
        return null;
    }
    return Object.freeze({level: value.level, volts: value.decivolts / 10});
}

function preferences(value, fanLevel) {
    if (!["memory", "saved", "pending", "error"].includes(value?.storage) ||
        ![0, 1, 2].includes(fanLevel) || ![0, 1, 2].includes(value.fan) ||
        typeof value.quietActive !== "boolean" || typeof value.quietEnabled !== "boolean" ||
        (value.quietActive && !value.quietEnabled) ||
        (value.localMinute !== null && (!Number.isInteger(value.localMinute) ||
            value.localMinute < 0 || value.localMinute >= 1440))) {
        return null;
    }

    const presets = ["high", "medium", "low"];
    return Object.freeze({
        storage: value.storage,
        fan: presets[value.fan],
        controllerFan: presets[fanLevel],
        quietEnabled: value.quietEnabled,
        quietActive: value.quietActive,
        localMinute: value.localMinute
    });
}

function runtimeTiming(value) {
    const counter = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
    if (!counter(value?.replaced)) {
        return null;
    }
    const result = {replaced: value.replaced};
    const names = ["scanLock", "controlWait", "controlInterval"];
    if (value.matchTime !== undefined || value.scanAge !== undefined || value.matchExpired !== undefined) {
        if (!counter(value.matchExpired) || value.matchExpired > (value.matchTime?.n ?? 0) ||
            value.matchTime?.n !== value.scanAge?.n) {
            return null;
        }
        names.push("matchTime", "scanAge");
        result.matchExpired = value.matchExpired;
    }
    for (const name of names) {
        const metric = value[name];
        if (metric === null) {
            result[name] = null;
        } else if (counter(metric?.n) && metric.n > 0 && counter(metric.p95Us) &&
            counter(metric.maxUs) && metric.p95Us <= metric.maxUs) {
            result[name] = Object.freeze({n: metric.n, p95Us: metric.p95Us, maxUs: metric.maxUs});
        } else {
            return null;
        }
    }
    return Object.freeze(result);
}

function contactHistory(value) {
    const valid = (list, length) => Array.isArray(list) && list.length === length &&
        list.every(item => item === null || (Number.isInteger(item?.count) && item.count > 0 &&
            item.count <= 0xffffffff && Number.isSafeInteger(item.ageMs) && item.ageMs >= 0));
    if (!valid(value?.bumper, 2) || !valid(value?.drop, 2) || !valid(value?.cliff, 4)) {
        return null;
    }
    const copy = items => Object.freeze(items.map(entry => entry &&
        Object.freeze({count: entry.count, ageMs: entry.ageMs})));
    return Object.freeze({bumper: copy(value.bumper), drop: copy(value.drop), cliff: copy(value.cliff)});
}

function chassisInputs(value) {
    const vector = (a, n, valid) => Array.isArray(a) && a.length === n && a.every(valid);
    const flag = v => typeof v === "boolean";

    if (!value || !vector(value.bumper, 2, flag) || !vector(value.drop, 2, flag) ||
        !vector(value.cliff, 4, flag) ||
        !vector(value.ticks, 2, v => Number.isInteger(v) && v >= -2147483648 && v <= 2147483647) ||
        !vector(value.keysMs, 3, v => Number.isInteger(v) && v >= 0 && v <= 655350 && v % 10 === 0) ||
        !vector(value.dockBytes, 3, v => Number.isInteger(v) && v >= 0 && v <= 255)) {
        return null;
    }

    const f = value.feedback;
    const axis = n => Number.isFinite(n) && Math.abs(n) <= 328;
    const feedback = f && vector(f.velocity, 2, Number.isFinite) &&
        vector(f.orientationDeg, 3, axis) && (f.gyroDps === null || vector(f.gyroDps, 3, axis)) &&
        vector(f.toolBytes, 2, v => Number.isInteger(v) && v >= 0 && v <= 255);
    return Object.freeze({
        ...(feedback ? {feedback: Object.freeze({
            velocity: Object.freeze(f.velocity), orientationDeg: Object.freeze(f.orientationDeg),
            gyroDps: f.gyroDps && Object.freeze(f.gyroDps), toolBytes: Object.freeze(f.toolBytes)
        })} : {}),
        bumper: Object.freeze(value.bumper), drop: Object.freeze(value.drop),
        cliff: Object.freeze(value.cliff), ticks: Object.freeze(value.ticks),
        keysMs: Object.freeze(value.keysMs), dockBytes: Object.freeze(value.dockBytes)
    });
}

function decode(payload, extended = false) {
    if (!Buffer.isBuffer(payload) || payload.length > (extended === true ? NATIVE_BYTES : 4096)) {
        return null;
    }
    let r;
    try {
        r = JSON.parse(decodeUtf8(payload));
    } catch {
        return null;
    }
    if (r?.version !== 1 ||
        (payload.length > 4096 && !["serial", "simulated"].includes(r.backend)) ||
        (r.backend !== undefined && !["compatibility", "simulated", "serial"].includes(r.backend)) ||
        !["armed", "telemetryFresh", "frontFresh", "cliffOrDrop", "bumper", "motionFault"].every(k => typeof r[k] === "boolean") ||
        !Number.isSafeInteger(r.scans) || r.scans < 0 ||
        !pose(r.odom) || !pose(r.pose) ||
        !(r.frontFresh ? Number.isFinite(r.frontRangeM) && r.frontRangeM > 0 && r.frontRangeM <= 8 : r.frontRangeM === null) ||
        !["stock", "enhanced-2cm", "native-2.5cm"].includes(r.mapExport) ||
        !["memory", "directory"].includes(r.usageStorage) ||
        !["main_brush", "side_brush", "filter"].every(k => Number.isInteger(r.usageMinutes?.[k]) &&
            r.usageMinutes[k] >= 0 && r.usageMinutes[k] <= 0xffffffff)) {
        return null;
    }

    const {main_brush, side_brush, filter} = r.usageMinutes;
    const native = ["serial", "simulated"].includes(r.backend);
    const diameter = r.footprint?.diameterCm;
    const swath = r.footprint?.swathCm;
    const footprint = native && Number.isFinite(diameter) && diameter > 0 && diameter <= 100 &&
        Number.isFinite(swath) && swath > 0 && swath <= diameter &&
        Object.freeze({diameterCm: diameter, swathCm: swath});
    const floors = catalog(r.floors, native);
    const job = mission(r.mission);
    const mapping = native && r.idle === false && job?.kind === "explore" && exploration(r.exploration);
    const totals = native && statistics(r.statistics);
    const dock = r.telemetryFresh && docking(r.dock);
    const position = native && floors && localization(r, dock);
    const battery = r.telemetryFresh && power(r.battery);
    const audio = native && audioStatus(r.audio, r.backend);
    const navigation = native && Navigation.decode(r.navigation);
    const spot = native && Navigation.decodeSpot(r.spot);
    const targets = native && Targets.decode(r.targets);
    const maintenance = native && maintenanceStatus(r);
    const timer = native && Timer.decode(r.timer);
    const carpet = timer && typeof r.carpet?.enabled === "boolean" && Targets.validRooms(r.carpet.rooms) &&
        r.carpet.rooms.every(id => timer.rooms.includes(id)) &&
        (r.carpet.boostRoom === null || (r.carpet.enabled && !timer.fan && r.carpet.rooms.includes(r.carpet.boostRoom)));
    const timing = native && runtimeTiming(r.timing);
    const history = native && contactHistory(r.contactHistory);
    const inputs = native && r.telemetryFresh && chassisInputs(r.inputs);
    const currents = native && r.telemetryFresh && Array.isArray(r.currentsMa) && r.currentsMa.length === 5 &&
        r.currentsMa.every(value => Number.isInteger(value) && value >= 0 && value <= 65535);
    const wheelFault = native && ["left", "right", "both", "discontinuity"].includes(r.wheelFault);
    const routeFault = native && r.motionFault && job?.paused && r.idle === false && (job.kind !== "explore" || mapping) &&
        ["empty", "timeout", "stalled", "targetBlocked", "noPath", "detourBlocked", "frontBlocked",
            "rearBlocked", "restricted"].includes(r.routeFault);
    const settings = preferences(r.settings, r.fanLevel);
    return Object.freeze({
        version: 1,
        ...(dock ? {dock: dock} : {}),
        ...(totals ? {statistics: totals} : {}),
        ...(battery ? {battery: battery} : {}),
        ...(native && r.telemetryFresh && typeof r.hazardActive === "boolean" ?
            {hazardActive: r.hazardActive} : {}),
        ...(native && r.telemetryFresh && typeof r.dustbinInstalled === "boolean" ?
            {dustbinInstalled: r.dustbinInstalled} : {}),
        ...(audio ? {audio: audio} : {}),
        ...(mapping ? {exploration: mapping} : {}),
        ...(navigation ? {navigation: navigation} : {}),
        ...(spot && (job?.kind === "spot") === !!spot.center ? {spot: spot} : {}),
        ...(targets && (!targets.job || (r.idle === false && (job?.kind === "rooms" ||
            (job?.kind === "zones" && !targets.job.ordered)))) ? {targets: targets} : {}),
        ...(timer ? {timer: timer} : {}),
        ...(maintenance ? {maintenance: maintenance} : {}),
        ...(carpet ? {carpet: Object.freeze({enabled: r.carpet.enabled, rooms: Object.freeze(r.carpet.rooms),
            boostRoom: r.carpet.boostRoom})} : {}),
        ...(timing ? {timing: timing} : {}),
        ...(inputs ? {inputs: inputs} : {}),
        ...(history ? {contactHistory: history} : {}),
        ...(currents ? {currentsMa: Object.freeze(r.currentsMa)} : {}),
        ...(wheelFault ? {wheelFault: r.wheelFault} : {}),
        ...(native && r.telemetryFresh && typeof r.wheelAckPending === "boolean" ?
            {wheelAckPending: r.wheelAckPending} : {}),
        ...(position ? {localization: position} : {}),
        ...(routeFault ? {routeFault: r.routeFault} : {}),
        ...(native && r.recoveryRequired === true ? {recoveryRequired: true} : {}),
        ...(wheelFault && r.wheelFault === "discontinuity" && r.liftDetected === true && r.recoveryRequired === true ?
            {liftDetected: true} : {}),
        ...(settings ? {settings: settings} : {}),
        ...(job && r.idle === (job.kind === "idle") ? {mission: job} : {}),
        ...(r.backend ? {backend: r.backend} : {}),
        ...(floors && typeof r.idle === "boolean" && typeof r.localizing === "boolean" ?
            {floors: floors, idle: r.idle, localizing: r.localizing} : {}),
        ...(footprint ? {footprint: footprint} : {}),
        armed: r.armed,
        telemetryFresh: r.telemetryFresh,
        frontFresh: r.frontFresh,
        frontRangeM: r.frontRangeM,
        cliffOrDrop: r.cliffOrDrop,
        bumper: r.bumper,
        motionFault: r.motionFault,
        scans: r.scans,
        ...(native && Number.isSafeInteger(r.scansCompensated) &&
            r.scansCompensated >= 0 && r.scansCompensated <= r.scans ?
            {scansCompensated: r.scansCompensated} : {}),
        odom: Object.freeze(r.odom),
        pose: Object.freeze(r.pose),
        mapExport: r.mapExport,
        usageStorage: r.usageStorage,
        usageMinutes: Object.freeze({main_brush: main_brush, side_brush: side_brush, filter: filter})
    });
}

// Only fields consumed by the standard state and map projections. Ticket
// rotation, odometry, timers and cleaning progress do not change these.
function observationKey(r) {
    return r && JSON.stringify([r.backend, r.footprint, r.telemetryFresh, r.mission?.kind, r.mission?.paused,
        r.dock?.contact, r.dock?.stage, r.dustbinInstalled, r.cliffOrDrop, r.hazardActive, r.battery?.level,
        r.recoveryRequired, r.liftDetected, r.wheelFault, r.routeFault, r.motionFault, r.navigation?.target, !!r.spot?.center]);
}

function current(session, now) {
    if (session?.phase !== "connected" || !session.openRobot) {
        return null;
    }
    if (now >= session.openRobot.until || !session.openRobot.report) {
        return {stale: true};
    }
    return {stale: false, ...session.openRobot.report};
}

module.exports = {NATIVE_BYTES: NATIVE_BYTES, validReset: validReset, observationKey: observationKey, validLocate: validLocate, validRequest: validRequest, SELECTOR: SELECTOR, MAX_AGE_MS: MAX_AGE_MS, decode: decode, current: current};
