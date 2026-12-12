/* eslint max-classes-per-file: ["error", 16] -- Private capability adapters share the Wyze controller and are exported as one robot. */
const fs = require("node:fs");
const {validOptions} = require("./runtime/lib/OpenRobotTargets");
const {OpenRobotTimer} = require("./runtime/lib/OpenRobotTimer");
const {spawn} = require("node:child_process");
const ValetudoRobot = require("../../core/ValetudoRobot");
const Logger = require("../../Logger");
const {map: {ValetudoMap, MapLayer}} = require("../../entities");
const PathMapEntity = require("../../entities/map/entities/PathMapEntity");
const PointMapEntity = require("../../entities/map/entities/PointMapEntity");
const LineMapEntity = require("../../entities/map/entities/LineMapEntity");
const PolygonMapEntity = require("../../entities/map/entities/PolygonMapEntity");
const NativeState = require("./WyzeOpenRobotState");
const {AttachmentStateAttribute, BatteryStateAttribute, StatusStateAttribute, PresetSelectionStateAttribute} = require("../../entities/state/attributes");
const FanSpeedControlCapability = require("../../core/capabilities/FanSpeedControlCapability");
const CarpetModeControlCapability = require("../../core/capabilities/CarpetModeControlCapability");
const CombinedVirtualRestrictionsCapability = require("../../core/capabilities/CombinedVirtualRestrictionsCapability");
const ConsumableMonitoringCapability = require("../../core/capabilities/ConsumableMonitoringCapability");
const CurrentStatisticsCapability = require("../../core/capabilities/CurrentStatisticsCapability");
const DoNotDisturbCapability = require("../../core/capabilities/DoNotDisturbCapability");
const GoToLocationCapability = require("../../core/capabilities/GoToLocationCapability");
const LocateCapability = require("../../core/capabilities/LocateCapability");
const SpeakerTestCapability = require("../../core/capabilities/SpeakerTestCapability");
const MapSegmentationCapability = require("../../core/capabilities/MapSegmentationCapability");
const ZoneCleaningCapability = require("../../core/capabilities/ZoneCleaningCapability");
const MapSegmentRenameCapability = require("../../core/capabilities/MapSegmentRenameCapability");
const MapSegmentEditCapability = require("../../core/capabilities/MapSegmentEditCapability");
const PendingMapChangeHandlingCapability = require("../../core/capabilities/PendingMapChangeHandlingCapability");
const MapResetCapability = require("../../core/capabilities/MapResetCapability");
const MappingPassCapability = require("../../core/capabilities/MappingPassCapability");
const QuirksCapability = require("../../core/capabilities/QuirksCapability");
const Quirk = require("../../core/Quirk");
const LinuxWifiScanCapability = require("../common/linuxCapabilities/LinuxWifiScanCapability");
const WyzeWifiConfigurationCapability = require("./WyzeWifiConfigurationCapability");
const ValetudoConsumable = require("../../entities/core/ValetudoConsumable");
const ValetudoRestrictedZone = require("../../entities/core/ValetudoRestrictedZone");
const ValetudoSelectionPreset = require("../../entities/core/ValetudoSelectionPreset");
const ValetudoDataPoint = require("../../entities/core/ValetudoDataPoint");
const ValetudoDNDConfiguration = require("../../entities/core/ValetudoDNDConfiguration");
const {createMaintenanceCapabilities} = require("./runtime/features/maintenance/index.cjs");
const {stockMapMatchesSaved} = require("./runtime/features/maps/stock-map-stream.cjs");
const {createMapTransform} = require("./runtime/features/maps/geometry.cjs");
const {validStockVersion} = require("./runtime/features/device-info/stock-version.cjs");
const {mountWyzeExtensionRoutes} = require("./WyzeExtensionRoutes");
const WyzeTotalStatisticsCapability = require("./WyzeTotalStatisticsCapability");
const WyzeMapSnapshotCapability = require("./WyzeMapSnapshotCapability");
const WyzeBasicControlCapability = require("./WyzeBasicControlCapability");

const {VALUE} = StatusStateAttribute;
// Mapped from RobotApp 0x3db4c / 0x41704 mode classes:
// Idle: 0, 14, 29, 35, 40 | Paused: 4, 9, 27, 31, 37, 46 | Returning: 5, 12, 13, 26, 32, 38
// Active cleaning (global/area/room/spot): 1, 7, 10, 11, 25, 30, 33, 36, 45, 47, 48
const MODES = Object.freeze({
    0: VALUE.IDLE, 14: VALUE.IDLE, 29: VALUE.IDLE, 35: VALUE.IDLE, 40: VALUE.IDLE,
    4: VALUE.PAUSED, 9: VALUE.PAUSED, 27: VALUE.PAUSED, 31: VALUE.PAUSED, 37: VALUE.PAUSED, 46: VALUE.PAUSED,
    5: VALUE.RETURNING, 12: VALUE.RETURNING, 13: VALUE.RETURNING, 26: VALUE.RETURNING, 32: VALUE.RETURNING, 38: VALUE.RETURNING,
    1: VALUE.CLEANING, 7: VALUE.CLEANING, 10: VALUE.CLEANING, 11: VALUE.CLEANING,
    25: VALUE.CLEANING, 30: VALUE.CLEANING, 33: VALUE.CLEANING, 36: VALUE.CLEANING,
    45: VALUE.CLEANING, 47: VALUE.CLEANING, 48: VALUE.CLEANING,
});
const fieldValue = field => field?.status === "ok" ? field.value : undefined;
const observationMeta = obs => ({
    session: obs.session,
    receivedAt: obs.receivedAt,
    provenance: "ambiguous",
    sourceFreshness: "unverified"
});

class WyzeFanSpeed extends FanSpeedControlCapability {
    constructor(robot, submit) {
        super({robot: robot, presets: ["low", "medium", "high"].map(name => new ValetudoSelectionPreset({name: name, value: name}))});
        this.submit = submit;
    }
    async selectPreset(preset) {
        await this.submit("writeFan", preset);
    }
}

class WyzeCarpetMode extends CarpetModeControlCapability {
    constructor(robot, submit, readPreferences) {
        super({robot: robot}); this.submit = submit; this.readPreferences = readPreferences;
    }
    async isEnabled() {
        const report = this.readPreferences()?.carpet;
        if (typeof report?.value !== "boolean") {
            try {
                const fresh = await this.submit("readCarpet");
                if (typeof fresh?.value === "boolean") {
                    return fresh.value;
                }
            } catch { /* Fall back to false if robot hasn't answered yet. */ }
            return false;
        }
        return report.value;
    }
    async enable() {
        await this.submit("writeCarpet", true);
    }
    async disable() {
        await this.submit("writeCarpet", false);
    }
}

const CONSUMABLE_DEFS = [
    {part: "main_brush", type: ValetudoConsumable.TYPE.BRUSH, subType: ValetudoConsumable.SUB_TYPE.MAIN, maxMinutes: 300 * 60},
    {part: "side_brush", type: ValetudoConsumable.TYPE.BRUSH, subType: ValetudoConsumable.SUB_TYPE.SIDE_RIGHT, maxMinutes: 200 * 60},
    {part: "filter", type: ValetudoConsumable.TYPE.FILTER, subType: ValetudoConsumable.SUB_TYPE.MAIN, maxMinutes: 150 * 60},
];

const CONSUMABLES_INI = "/mnt/UDISK/config/device_comsumables.ini";
function readConsumablesIniMinutes() {
    try {
        const text = fs.readFileSync(CONSUMABLES_INI, "utf8");
        const out = {};
        for (const line of text.split(/\r?\n/)) {
            const m = /^\s*(main_brush|side_brush|filter)_time\s*=\s*(\d+)\s*$/.exec(line);
            if (m) {
                out[m[1]] = Number(m[2]);
            }
        }
        return Object.keys(out).length ? out : null;
    } catch {
        return null;
    }
}

class WyzeConsumableMonitoring extends ConsumableMonitoringCapability {
    constructor(robot, submit, readMaintenance, readOpenRobot) {
        super({robot: robot});
        this.submit = submit;
        this.readMaintenance = readMaintenance;
        this.readOpenRobot = readOpenRobot;
    }
    getProperties() {
        return {
            availableConsumables: CONSUMABLE_DEFS.map(d => ({
                type: d.type, subType: d.subType, unit: ValetudoConsumable.UNITS.MINUTES, maxValue: d.maxMinutes
            }))
        };
    }
    async getConsumables() {
        const openRobot = this.readOpenRobot();
        if (openRobot?.stale) {
            return [];
        }
        const iniMinutes = openRobot?.usageMinutes ?? readConsumablesIniMinutes();
        if (iniMinutes) {
            return CONSUMABLE_DEFS.map(d => {
                const usedMinutes = Math.max(0, Number(iniMinutes[d.part] ?? 0));
                const remaining = Math.max(0, Math.round(d.maxMinutes - usedMinutes));
                return new ValetudoConsumable({
                    type: d.type, subType: d.subType,
                    remaining: {value: remaining, unit: ValetudoConsumable.UNITS.MINUTES}
                });
            });
        }
        let obs = this.readMaintenance()?.consumables?.value;
        if (!obs) {
            try {
                await this.submit("readConsumables");
            } catch { /* Best-effort read. */ }
            obs = this.readMaintenance()?.consumables?.value;
        }
        if (!obs) {
            return [];
        }
        return CONSUMABLE_DEFS.map(d => {
            const usedMinutes = Math.max(0, Number(obs[d.part] ?? 0) * 60);
            const remaining = Math.max(0, Math.round(d.maxMinutes - usedMinutes));
            return new ValetudoConsumable({
                type: d.type, subType: d.subType,
                remaining: {value: remaining, unit: ValetudoConsumable.UNITS.MINUTES}
            });
        });
    }
    async resetConsumable(type, subType) {
        const match = CONSUMABLE_DEFS.find(d => d.type === type && d.subType === subType);
        if (!match) {
            throw new Error("Unsupported consumable");
        }
        await this.submit("resetConsumable", {part: match.part});
    }
}

const LOCATE_PLAYER = "/bin/tinyplayer";
const LOCATE_CUE = "/usr/share/audio/english/31sound_I_am_here.mp3";
let lastLocateAt = 0;
function playLocateCue() {
    const now = Date.now();
    if (now - lastLocateAt < 2500) {
        return Promise.resolve();
    }
    lastLocateAt = now;
    if (!fs.existsSync(LOCATE_PLAYER) || !fs.existsSync(LOCATE_CUE)) {
        return Promise.reject(new Error("Audio player or cue file not found on device"));
    }
    return new Promise((resolve, reject) => {
        const child = spawn(LOCATE_PLAYER, [LOCATE_CUE], {stdio: "ignore", cwd: "/"});
        child.once("error", reject);
        child.once("spawn", () => resolve());
        setTimeout(() => {
            try {
                child.kill("SIGKILL");
            } catch {
                // The playback process can exit before the timeout.
            }
        }, 5000).unref();
    });
}

class WyzeLocate extends LocateCapability {
    constructor(robot, play) {
        super({robot: robot});
        this.play = play;
    }

    async locate() {
        await this.play();
    }
}

class WyzeSpeakerTest extends SpeakerTestCapability {
    constructor(robot, play) {
        super({robot: robot});
        this.play = play;
    }

    async playTestSound() {
        await this.play();
    }
}

function nativeRoomId(segment) {
    const id = segment?.id;
    if ((typeof id !== "string" && typeof id !== "number") ||
        !/^[1-9][0-9]{0,2}$/u.test(String(id)) || Number(id) > 255) {
        throw new TypeError("Invalid Wyze segment ID");
    }
    return Number(id);
}

class WyzeMapSegmentation extends MapSegmentationCapability {
    constructor(robot, submit, targets) {
        super({robot: robot});
        this.submit = submit;
        this.targets = targets;
    }
    getProperties() {
        const support = this.targets();
        return {iterationCount: {min: 1, max: support?.maxPasses ?? 1}, customOrderSupport: !!support};
    }
    async executeSegmentAction(segments, options) {
        const support = this.targets();
        const passes = {iterations: options?.iterations ?? 1, customOrder: options?.customOrder ?? false};
        if (!validOptions(passes, true, support?.maxPasses ?? 1) || (passes.customOrder && !support)) {
            throw new TypeError("Unsupported Wyze room order or pass count");
        }
        const roomsId = Array.from(segments, nativeRoomId);
        if (support) {
            await this.submit("openRobotTargets", {options: passes, selection: {kind: "rooms", ids: roomsId}});
            return;
        }
        await this.submit("cleanRooms", {roomsId: roomsId});
    }
}

class WyzeGoTo extends GoToLocationCapability {
    constructor(robot, submit) {
        super({robot: robot});
        this.submit = submit;
    }

    async goTo(location) {
        await this.submit("openRobotGoTo", location?.coordinates);
    }
}

class WyzeZoneCleaning extends ZoneCleaningCapability {
    constructor(robot, submit, getGrid, targets) {
        super({robot: robot});
        this.submit = submit;
        this.getGrid = getGrid;
        this.targets = targets;
    }
    getProperties() {
        return {zoneCount: {min: 1, max: 20}, iterationCount: {min: 1, max: this.targets()?.maxPasses ?? 1}};
    }
    async start(options) {
        const info = this.getGrid();
        if (!info?.grid) {
            throw new Error("No active map grid available for zone cleaning");
        }
        const transform = createMapTransform(info.grid, {flipY: true});
        const support = this.targets();
        const passes = {iterations: options?.iterations ?? 1, customOrder: false};
        if (!validOptions(passes, false, support?.maxPasses ?? 1)) {
            throw new TypeError("Unsupported Wyze zone pass count");
        }
        const zones = Array.isArray(options) ? options : options?.zones ?? [];
        const lists = zones.map(zone => ["pA", "pB", "pC", "pD"].map(k => transform.toNative(zone.points[k])));
        if (support) {
            const areas = lists.map(pts => pts.map(p => [p.x, p.y]));
            await this.submit("openRobotTargets", {options: passes, selection: {kind: "zones", areas: areas}});
            return;
        }
        const areas = lists.map(pts => ({PointList: pts.map(p => ({PointX: p.x, PointY: p.y}))}));
        await this.submit("cleanZones", {areas: areas});
    }
}

class WyzeMapSegmentRename extends MapSegmentRenameCapability {
    constructor(robot, submit, getGrid) {
        super({robot: robot}); this.submit = submit; this.getGrid = getGrid;
    }
    async renameSegment(segment, name) {
        const info = this.getGrid();
        const roomId = nativeRoomId(segment);
        if (!info?.mapId || !Number.isInteger(roomId)) {
            throw new Error("Active map and valid segment ID required");
        }
        await this.submit("renameRoom", {mapId: info.mapId, roomId: roomId, name: name});
    }
}

class WyzeMapSegmentEdit extends MapSegmentEditCapability {
    constructor(robot, submit, getGrid) {
        super({robot: robot}); this.submit = submit; this.getGrid = getGrid;
    }
    async joinSegments(segmentA, segmentB) {
        const info = this.getGrid();
        const roomA = nativeRoomId(segmentA);
        const roomB = nativeRoomId(segmentB);
        if (!info?.mapId || !Number.isInteger(roomA) || !Number.isInteger(roomB)) {
            throw new Error("Active map and valid segment IDs required");
        }
        await this.submit("mergeRooms", {mapId: info.mapId, roomA: roomA, roomB: roomB});
    }
    async splitSegment(segment, pA, pB) {
        const info = this.getGrid();
        const roomId = nativeRoomId(segment);
        if (!info?.mapId || !info?.grid || !Number.isInteger(roomId)) {
            throw new Error("Active map and valid segment ID required");
        }
        const transform = createMapTransform(info.grid, {flipY: true});
        await this.submit("splitRoom", {mapId: info.mapId, roomId: roomId, pA: transform.toNative(pA), pB: transform.toNative(pB)});
    }
}

class WyzeCombinedVirtualRestrictions extends CombinedVirtualRestrictionsCapability {
    constructor(robot, submit, getGrid) {
        super({robot: robot, supportedRestrictedZoneTypes: [ValetudoRestrictedZone.TYPE.REGULAR]});
        this.submit = submit;
        this.getGrid = getGrid;
    }
    async setVirtualRestrictions(virtualRestrictions) {
        const info = this.getGrid();
        if (!info?.grid) {
            throw new Error("No active map grid available for restrictions");
        }
        const transform = createMapTransform(info.grid, {flipY: true});
        const {restrictedZones: zones, virtualWalls: lines} = virtualRestrictions;
        if (!Array.isArray(lines) || !Array.isArray(zones)) {
            throw new TypeError("Expected a complete restrictions update");
        }
        const virwallList = zones.map((zone, idx) => {
            const pts = ["pA", "pB", "pC", "pD"].map(k => transform.toNative(zone.points[k]));
            return {ID: idx + 1, Type: 6, Count: 4, PointList: pts.map(p => ({PointX: p.x, PointY: p.y}))};
        });
        for (const line of lines) {
            const pts = [line.points.pA, line.points.pB].map(p => transform.toNative(p));
            virwallList.push({ID: virwallList.length + 1, Type: 5, Count: 2,
                PointList: pts.map(p => ({PointX: p.x, PointY: p.y}))});
        }
        await this.submit("setRestrictions", {virwallList: virwallList});
    }
}

class WyzeMappingPass extends MappingPassCapability {
    constructor(robot, submit) {
        super({robot: robot}); this.submit = submit;
    }
    async startMapping() {
        await this.submit("mappingPass");
    }
}

class WyzeMapReset extends MapResetCapability {
    constructor(robot, submit, readMaps, readOpenRobot) {
        super({robot: robot});
        this.submit = submit;
        this.readMaps = readMaps;
        this.readOpenRobot = readOpenRobot;
    }
    async reset() {
        const openRobot = this.readOpenRobot();
        if (openRobot) {
            if (!openRobot.floors) {
                throw new Error("Open Robot floor service unavailable");
            }
            const result = await this.submit("openRobotFloor", {action: "new", slot: 1});
            if (result.result !== "ok") {
                throw new Error("The working map could not be reset");
            }
            this.robot.clearValetudoMap();
            return;
        }
        const mapId = this.readMaps()?.inventory?.reportedCurrentId;
        if (!Number.isInteger(mapId) || mapId <= 0) {
            throw new Error("No active saved map to reset");
        }
        await this.submit("deleteSavedMap", {mapId: mapId});
        this.robot.clearValetudoMap();
    }
}

class WyzePendingMapChangeHandling extends PendingMapChangeHandlingCapability {
    constructor(robot, submit, readMaps) {
        super({robot: robot}); this.submit = submit; this.readMaps = readMaps;
    }
    async hasPendingChange() {
        const pending = this.readMaps()?.pending?.state;
        return pending === "save" || pending === "replace-or-save";
    }
    async acceptChange() {
        await this.submit("decideWaitingMap", {action: "save"});
        this.markEventsAsProcessed();
    }
    async rejectChange() {
        await this.submit("decideWaitingMap", {action: "discard"});
        this.markEventsAsProcessed();
    }
}

class WyzeActiveMapQuirk extends Quirk {
    constructor(submit, readMaps) {
        super({
            id: "active_saved_map",
            title: "Active Saved Map",
            description: "Switch between saved floor maps stored on the robot.",
            options: ["none"],
            getter: async () => {
                const inv = readMaps()?.inventory;
                const maps = (inv?.maps ?? []).filter(m => m.addressable);
                if (!maps.length) {
                    return "none";
                }
                const current = maps.find(m => m.id === inv.reportedCurrentId) ?? maps[0];
                return `${current.name || "Map"} (${current.id})`;
            },
            setter: async value => {
                const match = /\((\d+)\)$/.exec(String(value));
                if (!match) {
                    throw new Error("Invalid saved map selection");
                }
                const mapId = Number(match[1]);
                const maps = (readMaps()?.inventory?.maps ?? []).filter(m => m.addressable);
                if (!maps.some(m => m.id === mapId)) {
                    throw new Error("Selected map ID is not in saved map inventory");
                }
                await submit("selectSavedMap", {mapId: mapId});
            }
        });
        this.#submit = submit;
        this.#readMaps = readMaps;
    }
    #submit;
    #readMaps;
    async serialize() {
        let inv = this.#readMaps()?.inventory;
        if (!inv?.maps?.length) {
            try {
                await this.#submit("getSavedMaps");
                await new Promise(r => setTimeout(r, 500));
            } catch { /* best-effort inventory refresh */ }
            inv = this.#readMaps()?.inventory;
        }
        const maps = (inv?.maps ?? []).filter(m => m.addressable);
        this.options = maps.length ? maps.map(m => `${m.name || "Map"} (${m.id})`) : ["none"];
        return super.serialize();
    }
}

class WyzeValetudoRobot extends ValetudoRobot {
    #controller;
    #timerPolicy;
    #localRuntime;
    #receivedNative = false;
    #started = false;
    #closed = false;
    #reconnectTimer = null;
    #mapOptions;
    #mapObservationKey;
    #statusKey;
    #fanReport;
    #allowNativeWrites;
    #enableControls;
    #bookingPolicy;
    #mapCapture;
    #firmwareVersion;
    #submit = async (operation, params) => {
        if (!this.#started || this.#closed) {
            throw Object.assign(new Error("Wyze runtime unavailable"), {code: "ERR_RUNTIME_NOT_CONNECTED"});
        }
        return this.#controller.submit(operation, params);
    };
    #unknownMap = new ValetudoMap({size: {x: 1, y: 1}, pixelSize: 1, layers: [], entities: [],
        metaData: {wyzeObservation: {grade: "unknown", sourceFreshness: "unverified"}}});
    #observationListener = observation => this.parseAndUpdateState(observation);
    #errorListener = () => Logger.warn("Wyze controller reported a transport error");

    constructor({config, valetudoEventStore, controller, enableControls = false, allowNativeWrites = false, quietHours = false,
        wifiPersist = false, allowNativeBookingEdits = false, allowNativeBookingReconciliation = false, mapCapture = false, commissionControls = false, firmwareVersion}) {
        if (!["connect", "close", "snapshot", "on", "off", "command", "submit", "maintenanceSnapshot", "preferenceSnapshot", "mapSnapshot", "nativeBookingSnapshot", "featureAvailability"].every(method =>
            typeof controller?.[method] === "function") || (mapCapture === true && typeof controller.positionSnapshot !== "function")) {
            throw new TypeError("WyzeValetudoRobot requires an injected runtime controller");
        }
        super({config: config, valetudoEventStore: valetudoEventStore});
        this.#controller = controller;
        this.#localRuntime = NativeState.configured(config);
        this.#timerPolicy = new OpenRobotTimer(() => controller.openRobotSnapshot?.(), this.#submit);
        this.#mapCapture = mapCapture === true;
        this.#firmwareVersion = validStockVersion(firmwareVersion) ? firmwareVersion : undefined;
        this.#enableControls = enableControls === true;
        this.#allowNativeWrites = this.#enableControls && allowNativeWrites === true;
        this.#bookingPolicy = Object.freeze({allowNativeBookingEdits: this.#allowNativeWrites && allowNativeBookingEdits === true,
            allowNativeBookingReconciliation: this.#allowNativeWrites && allowNativeBookingReconciliation === true});
        const maintenance = createMaintenanceCapabilities({robot: this, submit: this.#submit,
            localQuietHours: () => !!this.#controller.openRobotSnapshot?.()?.settings,
            readSnapshot: () => this.#controller.maintenanceSnapshot(), quietHours: quietHours, allowNativeWrites: this.#allowNativeWrites,
            upstream: {CurrentStatisticsCapability: CurrentStatisticsCapability, ValetudoDataPoint: ValetudoDataPoint, DoNotDisturbCapability: DoNotDisturbCapability, ValetudoDNDConfiguration: ValetudoDNDConfiguration}});
        maintenance.forEach(capability => this.registerCapability(capability));
        if (this.#localRuntime) {
            this.registerCapability(new WyzeTotalStatisticsCapability(this, () => this.#controller.openRobotSnapshot?.()));
        }
        if (this.#allowNativeWrites) {
            const getGrid = () => this.#controller.activeDisplayGrid?.() ?? null;
            this.registerCapability(new WyzeFanSpeed(this, this.#submit));
            this.registerCapability(new WyzeCarpetMode(this, this.#submit, () => this.#controller.preferenceSnapshot()));
            this.registerCapability(new WyzeConsumableMonitoring(this, this.#submit, () => this.#controller.maintenanceSnapshot(),
                () => this.#controller.openRobotSnapshot?.()));
            const play = () => this.#localRuntime || this.#controller.nativeRuntime ?
                this.#submit("openRobotAudio", undefined) : playLocateCue();
            this.registerCapability(new WyzeLocate(this, play));
            this.registerCapability(new WyzeSpeakerTest(this, play));
            const targets = () => this.#localRuntime ? this.#controller.openRobotSnapshot?.()?.targets : null;
            this.registerCapability(new WyzeMapSegmentation(this, this.#submit, targets));
            if (this.#localRuntime) {
                this.registerCapability(new WyzeGoTo(this, this.#submit));
                this.registerCapability(new WyzeMapSnapshotCapability(this,
                    () => this.#controller.openRobotSnapshot?.(), this.#submit));
            }
            this.registerCapability(new WyzeZoneCleaning(this, this.#submit, getGrid, targets));
            this.registerCapability(new WyzeMapSegmentRename(this, this.#submit, getGrid));
            this.registerCapability(new WyzeMapSegmentEdit(this, this.#submit, getGrid));
            this.registerCapability(new WyzeCombinedVirtualRestrictions(this, this.#submit, getGrid));
            this.registerCapability(new WyzePendingMapChangeHandling(this, this.#submit, () => this.#controller.mapSnapshot()));
            this.registerCapability(new WyzeMapReset(this, this.#submit, () => this.#controller.mapSnapshot(),
                () => this.#controller.openRobotSnapshot?.()));
            this.registerCapability(new WyzeMappingPass(this, this.#submit));
            this.registerCapability(new QuirksCapability({
                robot: this,
                quirks: [
                    new WyzeActiveMapQuirk(this.#submit, () => this.#controller.mapSnapshot()),
                    new Quirk({
                        id: "wyze_map_detail",
                        title: "Live map detail",
                        description: "Automatic uses 2.5 cm Open Robot detail when available. The 5 cm base layer uses less memory. Applies on the next live map for this session.",
                        options: ["Automatic", "5 cm"],
                        getter: async () => this.#controller.mapDetail,
                        setter: async value => {
                            this.#controller.mapDetail = value;
                        }
                    })
                ]
            }));
            // A workstation running the native simulator must not configure its own radio.
            if (!this.#localRuntime || config.get("embedded") === true) {
                this.registerCapability(new LinuxWifiScanCapability({robot: this, networkInterface: "wlan0"}));
                this.registerCapability(new WyzeWifiConfigurationCapability({robot: this, networkInterface: "wlan0", testRollback: !wifiPersist, testRollbackSeconds: 90}));
            }
        }
        // Upstream DEFAULT_MAP contains illustrative geometry; it is not this robot's map.
        this.state.map = this.#unknownMap;
        this.parseAndUpdateState();
        // Pinned BasicControl has no partial/dock-only contract (including MQTT).
        // Keep the independent dock operation available via the typed extension.
        if (this.#allowNativeWrites || commissionControls === true) {
            this.registerCapability(new WyzeBasicControlCapability({robot: this, submit: async action => {
                if (!this.#started || this.#closed) {
                    throw new Error("Wyze runtime unavailable");
                }
                return this.#controller.command(action);
            }}));
        }
    }

    getTimerPolicy(timer) {
        return this.#localRuntime || this.#controller.nativeRuntime || timer?.metaData?.openRobot ?
            this.#timerPolicy : null;
    }

    getModelDetails() {
        // Valetudo asks for this in its base constructor, before private field initialization.
        const details = super.getModelDetails();
        if (NativeState.configured(this.config)) {
            details.supportedAttachments = [AttachmentStateAttribute.TYPE.DUSTBIN];
            details.omitUnknownAttachments = true;
        }
        return details;
    }

    getManufacturer() {
        return "Wyze";
    }
    getModelName() {
        return "WVCR200S";
    }
    getProperties() {
        return this.#firmwareVersion === undefined ? {} : {firmwareVersion: this.#firmwareVersion};
    }

    /**
     * @param {import("express").Application} app
     * @param {object} options
     * @param {(req: object) => boolean} [options.pendingHistoryAvailable]
     * @param {(req: object) => boolean} [options.speakerDiagnosticAvailable]
     */
    initModelSpecificWebserverRoutes(app, {pendingHistoryAvailable, speakerDiagnosticAvailable} = {}) {
        const spot = this.#localRuntime && this.#allowNativeWrites;
        app.get("/api/v2/robot/wyze/open-robot", (_req, res) => {
            const report = this.#controller.openRobotSnapshot?.();
            res.set("Cache-Control", "no-store").json(report?.spot && !spot ? {...report, spot: undefined} : report ?? null);
        });
        mountWyzeExtensionRoutes(app, {submit: async (operation, params) => {
            const allowed = operation === "reconcileNativeBookings" ? this.#bookingPolicy.allowNativeBookingReconciliation :
                ["deleteNativeBooking", "replaceNativeBooking"].includes(operation) ? this.#bookingPolicy.allowNativeBookingEdits : true;
            if (!allowed) {
                throw Object.assign(new Error("Native appointment operation is disabled"), {code: "ERR_RUNTIME_BOOKING_POLICY"});
            }
            return this.#submit(operation, params);
        }, allowNativeWrites: this.#allowNativeWrites, spot: spot, pendingHistoryAvailable: pendingHistoryAvailable, speakerDiagnosticAvailable: speakerDiagnosticAvailable,
        positionSnapshot: this.#mapCapture ? () => this.#controller.positionSnapshot() : undefined,
        nativeAppointments: () => {
            const snapshot = this.#controller.nativeBookingSnapshot();
            return {...snapshot,
                allowNativeBookingEdits: this.#bookingPolicy.allowNativeBookingEdits && snapshot.allowNativeBookingEdits,
                allowNativeBookingReconciliation: this.#bookingPolicy.allowNativeBookingReconciliation && snapshot.allowNativeBookingReconciliation};
        },
        dock: this.#enableControls ? async () => {
            if (!this.#started || this.#closed) {
                throw Object.assign(new Error("Wyze runtime unavailable"),
                    {code: "ERR_RUNTIME_NOT_CONNECTED"});
            }
            return this.#controller.command("home");
        } : undefined,
        snapshot: () => {
            const {session, history, consumables, quietHours} = this.#controller.maintenanceSnapshot();
            return {session: session, history: history, consumables: consumables, quietHours: quietHours, allowNativeWrites: this.#allowNativeWrites,
                dockEnabled: this.#enableControls, ...this.#controller.featureAvailability(),
                preferences: this.#controller.preferenceSnapshot(), maps: this.#controller.mapSnapshot()};
        }});
    }

    // No active map polling or timer. App-liveness/wire policy belongs to the controller.
    pollMap() {}

    clearValetudoMap() {
        this.#mapOptions = undefined;
        this.#mapObservationKey = undefined;
        this.state.map = this.#unknownMap;
        this.emitMapUpdated();
    }

    #scheduleReconnect() {
        if (this.#closed || this.#reconnectTimer) {
            return;
        }
        this.#reconnectTimer = setTimeout(async () => {
            this.#reconnectTimer = null;
            if (this.#closed) {
                return;
            }
            try {
                await this.#controller.connect();
            } catch {
                Logger.warn("Wyze controller reconnect failed; retrying in 5s");
                this.#scheduleReconnect();
            }
        }, 5000);
        this.#reconnectTimer.unref();
    }

    #connectionListener = phase => {
        if (phase === "disconnected" && !this.#closed) {
            this.#scheduleReconnect();
        }
    };

    async startup() {
        if (this.#started || this.#closed) {
            return;
        }
        this.#started = true;
        this.#controller.on("observation", this.#observationListener);
        this.#controller.on("error", this.#errorListener);
        this.#controller.on("connection", this.#connectionListener);
        this.parseAndUpdateState(this.#controller.snapshot());
        // Defer connect past synchronous WebServer/OpenAPI initialization so connectTimeoutMs isn't consumed by event-loop startup.
        setImmediate(async () => {
            if (this.#closed) {
                return;
            }
            try {
                await this.#controller.connect();
            } catch {
                this.parseAndUpdateState();
                Logger.warn("Wyze controller initial connect failed; retrying in 5s");
                this.#scheduleReconnect();
            }
        });
    }

    async shutdown() {
        if (this.#closed) {
            return;
        }
        this.#closed = true;
        clearTimeout(this.#reconnectTimer);
        this.#reconnectTimer = null;
        try {
            await this.#controller.close();
        } finally {
            this.#controller.off("observation", this.#observationListener);
            this.#controller.off("error", this.#errorListener);
            this.#controller.off("connection", this.#connectionListener);
            this.parseAndUpdateState();
            await super.shutdown();
        }
    }

    /** @param {Partial<ReturnType<import("./runtime/lib/RuntimeController").RuntimeController["snapshot"]>>} observation */
    parseAndUpdateState({session, status, map, savedCurrentDisplay, nativeDisplay, reportedPose, reportedTrail} = {}) {
        const fields = status?.session === session && status?.grade === "cache" ? status.fields : undefined;
        const mode = fieldValue(fields?.mode);
        const battery = fieldValue(fields?.battary);
        const charge = fieldValue(fields?.chargeState);
        const faultRaw = fields?.fault_code?.raw;
        // Constructor-zero cache provides no evidence of idle or a 0% battery. Likewise an
        // isolated zero mode has insufficient context to establish ordinary idle.
        const coldOrUnseeded = mode === 0 && !(battery > 0 || charge === 1 || fieldValue(fields?.current_map_id));
        const rawMode = mode ?? fields?.mode?.raw;
        let value = coldOrUnseeded ? undefined : (MODES[rawMode] ?? (typeof rawMode === "number" && rawMode > 0 ? VALUE.CLEANING : undefined));
        const report = this.#localRuntime ? this.#controller.openRobotSnapshot?.() : undefined;
        const current = ["serial", "simulated"].includes(report?.backend) && !report.stale;
        if (current) {
            this.#receivedNative = true;
        }
        const fresh = current && report.telemetryFresh;
        const installed = fresh ? report.dustbinInstalled : undefined;
        if (value === VALUE.IDLE && charge === 1) {
            value = VALUE.DOCKED;
        }
        const stateMeta = fields ? {
            ...observationMeta(status), grade: "cache", faultCode: faultRaw,
            reportedCharge: charge, batteryFull: "unknown"
        } : {session: session, grade: "unknown", sourceFreshness: "unverified"};
        const task = this.#localRuntime ?
            (this.#receivedNative && !this.#closed ? NativeState.project(report) : null) :
            (value === undefined ? null : {value: value, flag: StatusStateAttribute.FLAG.NONE});
        const showBattery = !coldOrUnseeded && battery !== undefined && (!this.#localRuntime || fresh);
        const charging = charge === 1 && (!this.#localRuntime || report?.dock?.contact === true);
        const statusKey = this.#localRuntime ?
            JSON.stringify([session, task, installed, showBattery ? battery : null, charging]) :
            JSON.stringify([stateMeta, value, battery, coldOrUnseeded]);
        const stateChanged = this.#statusKey !== statusKey;
        if (stateChanged) {
            this.#statusKey = statusKey;
            this.state.metaData.wyzeObservation = stateMeta;
            this.#setAttribute(StatusStateAttribute, task ?
                new StatusStateAttribute({...task, metaData: this.#localRuntime ? {session: session, source: "openRobot"} : {...stateMeta}}) : null);
            this.#setAttribute(BatteryStateAttribute, showBattery ?
                new BatteryStateAttribute({level: battery, metaData: {...stateMeta},
                    flag: charging ? BatteryStateAttribute.FLAG.CHARGING : BatteryStateAttribute.FLAG.NONE}) : null);
            if (this.#localRuntime) {
                this.#setAttribute(AttachmentStateAttribute, typeof installed === "boolean" ?
                    new AttachmentStateAttribute({type: AttachmentStateAttribute.TYPE.DUSTBIN, attached: installed}) : null);
            }
        }

        // Keep saved geometry separate from stock-reported display telemetry.
        // The latter never establishes navigation authority or raster freshness.
        const native = nativeDisplay?.session === session && nativeDisplay?.raster;
        const saved = !native && savedCurrentDisplay?.session === session && savedCurrentDisplay?.provenance === "saved-current";
        const observedMap = native ? nativeDisplay : saved ? savedCurrentDisplay :
            map && map.session === session && map.provenance === "ambiguous" ? map : undefined;
        const incoming = native || observedMap?.constructorOptions;
        const dock = native && nativeDisplay.dock ? [{type: "charger_location", points: nativeDisplay.dock,
            metaData: {wyzeSource: "robot-reported", sourceFreshness: "unverified"}}] : native && !nativeDisplay.hasDockCoordinates && stockMapMatchesSaved(nativeDisplay, savedCurrentDisplay) ?
            savedCurrentDisplay.constructorOptions.entities : [];
        const pose = saved || native ? reportedPose : undefined;
        const trail = saved || native ? reportedTrail : undefined;
        const runtime = native && this.#localRuntime ? this.#controller.openRobotSnapshot?.() : undefined;
        const navigation = runtime?.navigation;
        let target;
        if (navigation?.target) {
            try {
                const p = createMapTransform(nativeDisplay.grid, {flipY: true}).toDisplay({
                    x: navigation.target[0], y: navigation.target[1]
                });
                target = [p.x, p.y];
            } catch {
                // Never clamp an off-grid marker to the edge of another map.
            }
        }
        const mapMetadata = incoming ? {...observationMeta(observedMap),
            ...(runtime?.footprint ? {footprint: runtime.footprint} : {}),
            ...(saved ? {grade: "saved-snapshot", provenance: "saved-current", correlation: observedMap.correlation,
                sequence: observedMap.sequence, orientation: incoming.orientation, physicalOrientation: "unverified"} :
                {grade: "passive", identity: observedMap.identity, coverage: native ? incoming.coverage : undefined}), mapId: observedMap.mapId,
            selector: observedMap.selector,
            ...(pose ? {position: "robot-reported"} : {}),
            ...(trail ? {path: "robot-reported"} : {})} : undefined;
        const mapKey = incoming ? JSON.stringify([mapMetadata, pose, trail, dock, target, observedMap.restrictions]) : undefined;
        const mapChanged = this.#mapOptions !== incoming || this.#mapObservationKey !== mapKey;
        if (mapChanged) {
            this.#mapOptions = incoming;
            this.#mapObservationKey = mapKey;
            if (incoming) {
                // Never treat a map as live or assume that receipt proves generation time.
                /** @type {ConstructorParameters<typeof PointMapEntity>[0]["metaData"] & {wyzeSource: string, sourceFreshness: string}} */
                const reported = {wyzeSource: "robot-reported", sourceFreshness: "unverified"};
                this.state.map = new ValetudoMap({size: {...incoming.size}, pixelSize: incoming.pixelSize,
                    layers: incoming.layers.map(layer => saved || native ?
                        // Pinned MapLayer only has a dense constructor. Supply its
                        // standard serialized shape from validated runs/stats,
                        // avoiding decompression just to recompress it again.
                        Object.assign(Object.create(MapLayer.prototype), {__class: "MapLayer", ...layer,
                            pixels: [], metaData: {...layer.metaData}}) :
                        new MapLayer({...layer, metaData: {...layer.metaData}})),
                    entities: [...(incoming.entities ?? dock).map(entity => new PointMapEntity({...entity,
                        points: [...entity.points], metaData: {...entity.metaData}})),
                    ...this.#restrictionEntities(observedMap),
                    ...(target ? [new PointMapEntity({type: PointMapEntity.TYPE.GO_TO_TARGET, points: target,
                        metaData: reported})] : []),
                    ...(pose ? [new PointMapEntity({type: "robot_position", points: [...pose],
                        metaData: reported})] : []),
                    ...(trail ?? []).map(points => new PathMapEntity({type: "path", points: [...points],
                        metaData: {...reported}}))],
                    metaData: {wyzeObservation: mapMetadata}});
            } else {
                this.state.map = this.#unknownMap;
            }
        }
        const preferences = this.#controller.preferenceSnapshot();
        const fan = session !== undefined && session !== null && preferences?.session === session ? preferences.fan : null;
        const fanChanged = (this.#fanReport ?? null) !== fan;
        if (fanChanged) {
            this.#fanReport = fan;
            const type = PresetSelectionStateAttribute.TYPE.FAN_SPEED;
            if (fan?.value) {
                this.state.upsertFirstMatchingAttribute(new PresetSelectionStateAttribute({type: type, value: fan.value,
                    metaData: {wyzeObservation: {session: session, receivedAt: fan.receivedAt, grade: fan.grade,
                        sourceFreshness: fan.sourceFreshness, outcome: fan.outcome}}}));
            } else {
                this.state.removeMatchingAttributes({attributeClass: PresetSelectionStateAttribute.name, type: type});
            }
        }
        if (stateChanged || fanChanged) {
            this.emitStateAttributesUpdated();
        }
        if (mapChanged) {
            this.emitMapUpdated();
        }
    }

    #restrictionEntities(observedMap) {
        const list = observedMap?.restrictions;
        if (!observedMap?.grid || !Array.isArray(list) || !list.length) {
            return [];
        }
        let transform;
        try {
            transform = createMapTransform(observedMap.grid, {flipY: true});
        } catch {
            return [];
        }
        const out = [];
        for (const r of list) {
            if (!Array.isArray(r?.points) || ![2, 4].includes(r.points.length)) {
                continue;
            }
            const coords = [];
            try {
                for (const p of r.points) {
                    const dp = transform.toDisplay(p);
                    coords.push(dp.x, dp.y);
                }
            } catch {
                continue;
            }
            if (coords.length === 4) {
                out.push(new LineMapEntity({type: LineMapEntity.TYPE.VIRTUAL_WALL, points: coords}));
            } else if (coords.length === 8) {
                out.push(new PolygonMapEntity({type: PolygonMapEntity.TYPE.NO_GO_AREA, points: coords}));
            }
        }
        return out;
    }

    #setAttribute(ctor, attribute) {
        if (attribute) {
            this.state.upsertFirstMatchingAttribute(attribute);
        } else {
            this.state.removeMatchingAttributes({attributeClass: ctor.name});
        }
    }
}

module.exports = WyzeValetudoRobot;
