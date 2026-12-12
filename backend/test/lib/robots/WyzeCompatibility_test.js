"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {setTimeout: delay} = require("node:timers/promises");
const {RuntimeController} = require("../../../lib/robots/wyze/runtime/lib/RuntimeController");
const {ObservationStore} = require("../../../lib/robots/wyze/runtime/lib/ObservationStore");
const Wyze = require("../../../lib/robots/wyze/WyzeValetudoRobot");

async function fixture(t, requireNative = false) {
    const messages = [];
    const transport = Object.assign(new EventEmitter(), {
        connect: async function() {},
        close: function() {
            this.emit("disconnect");
        },
        sendJson: async function(message) {
            messages.push(message);
            if (this.hold) {
                await new Promise(resolve => {
                    this.release = resolve;
                });
            }
        }
    });
    const controller = new RuntimeController({transport: transport, store: new ObservationStore(),
        enableControls: true, allowNativeWrites: true, readTimeoutMs: 10, requireNative: requireNative});
    t.after(() => controller.close());
    await controller.connect();
    await delay(60);
    return {controller: controller, messages: messages, transport: transport};
}

test("configured native controls wait for a fresh report, expire and recover on an unchanged mode", async t => {
    const {controller, transport, messages} = await fixture(t, true);
    const {SELECTOR, MAX_AGE_MS} = require("../../../lib/robots/wyze/runtime/lib/OpenRobotStatus");
    const robot = new Wyze({controller: controller, config: {get: key => key === "robot" ?
        {implementationSpecificConfig: {openRobot: true}} : false},
    valetudoEventStore: new (require("../../../lib/ValetudoEventStore"))({}), enableControls: true, allowNativeWrites: true});
    await robot.startup();
    t.after(() => robot.shutdown());
    const report = {
        version: 1, backend: "simulated", armed: true, telemetryFresh: true, frontFresh: true, frontRangeM: 1,
        cliffOrDrop: false, bumper: false, motionFault: false, scans: 4, odom: [0, 0, 0],
        pose: [0, 0, 0], mapExport: "stock", usageStorage: "memory", idle: true, dustbinInstalled: true,
        usageMinutes: {main_brush: 5, side_brush: 2, filter: 12},
        mission: {kind: "idle", paused: false, toolSeconds: 0, cleanedCm2: 0, waypointsDone: 0, waypointsTotal: 0}
    };
    const send = fields => transport.emit("frame", {selector: SELECTOR, payload: Buffer.from(JSON.stringify({...report, ...fields}))});
    const state = () => robot.state.getFirstMatchingAttribute({attributeClass: "StatusStateAttribute"});
    const bin = () => robot.state.getFirstMatchingAttribute({attributeClass: "AttachmentStateAttribute", attributeType: "dustbin"});
    const unavailable = {code: "ERR_RUNTIME_UNAVAILABLE"};
    const before = messages.length;
    await assert.rejects(controller.command("start"), unavailable);
    await assert.rejects(controller.submit("mappingPass"), unavailable);
    send({backend: "compatibility"});
    await assert.rejects(controller.command("home"), unavailable);
    assert.equal(messages.length, before);
    await controller.command("stop");
    assert.equal(messages.at(-1).value, 0);
    send({});
    assert.equal(state().value, "idle");
    assert.equal(bin().attached, true);
    let emitted = 0;
    controller.on("observation", () => emitted++);
    send({scans: 5, pose: [1, 2, 3]});
    assert.equal(emitted, 0);
    await delay(MAX_AGE_MS + 60);
    assert.equal(state().error.vendorErrorCode, "OPEN_ROBOT_UNAVAILABLE");
    assert.equal(bin(), null);
    await assert.rejects(controller.command("start"), unavailable);
    send({});
    assert.equal(state().value, "idle");
    send({telemetryFresh: false});
    assert.equal(state().error.vendorErrorCode, "OPEN_ROBOT_TELEMETRY");
    assert.equal(bin(), null);
    send({});
    await controller.command("start");
    assert.equal(messages.at(-1).value, 1);
});

test("stop supersedes pending pause behind a map query, without overlapping writes", async t => {
    const {controller, messages, transport} = await fixture(t);
    transport.hold = true;
    const query = controller.submit("getSavedMaps").catch(() => {});
    const before = messages.length;
    const pause = controller.command("pause");
    const stop = controller.command("stop");
    await assert.rejects(controller.command("start"), {code: "ERR_RUNTIME_BUSY"});
    assert.equal(messages.length, before);
    transport.hold = false;
    transport.release();
    assert.equal((await stop).action, "stop");
    assert.equal((await pause).action, "stop");
    assert.deepEqual(messages.slice(before), [{cmd: "set_mode", type: 0, value: 0, vacuum_mop_mode: 0}]);
    await query;
});

test("disconnect cancels the pending stop", async t => {
    const {controller, transport, messages} = await fixture(t);
    transport.hold = true;
    const query = controller.command("home").catch(() => {});
    const stop = controller.command("stop");
    const before = messages.length;
    transport.close();
    await assert.rejects(stop, {code: "ERR_RUNTIME_DISCONNECTED"});
    transport.release();
    await query;
    assert.equal(messages.length, before);
});

test("start and resume select stock area, exploration and room controls", async t => {
    const {controller, transport, messages} = await fixture(t);
    for (const [mode, type] of [[9, 6], [46, 7], [27, 0], [4, 0]]) {
        transport.emit("frame", {selector: 1, payload: Buffer.from(JSON.stringify({mode: mode}))});
        for (const [action, value] of [["start", 1], ["resume", 1], ["pause", 2], ["stop", 0]]) {
            await controller.command(action);
            assert.equal(messages.at(-1).type, type);
            assert.equal(messages.at(-1).value, value);
        }
        assert.equal(controller.snapshot().status.fields.battary.status, "missing");
    }
    transport.emit("frame", {selector: 1, payload: '{"mode":31}'});
    await assert.rejects(controller.command("start"), {code: "ERR_RUNTIME_ACTION"});
    await assert.rejects(controller.submit("setRestrictions", {virwallList: [{Type: 5, Count: 2, PointList: []}]}));
});

test("a virtual wall by itself must never become a clear", async t => {
    const messages = [];
    const grid = {width: 100, height: 100, resolution: 0.05, minX: 0, minY: 0, maxX: 5, maxY: 5};
    const controller = Object.assign(new EventEmitter(), {
        connect: function() {}, close: function() {}, snapshot: function() {
            return {};
        }, command: function() {},
        submit: function(...args) {
            messages.push(args);
        }, maintenanceSnapshot: function() {}, preferenceSnapshot: function() {},
        mapSnapshot: function() {}, nativeBookingSnapshot: function() {}, featureAvailability: function() {},
        activeDisplayGrid: function() {
            return {mapId: 1, grid: grid};
        }
    });
    const robot = new Wyze({controller: controller, config: {get: function() {
        return false;
    }}, valetudoEventStore: {},
    enableControls: true, allowNativeWrites: true});
    t.after(() => robot.shutdown());
    await robot.startup();
    const caps = robot.capabilities.CombinedVirtualRestrictionsCapability;
    const points = {pA: {x: 10, y: 20}, pB: {x: 50, y: 20}};
    await caps.setVirtualRestrictions({restrictedZones: [], virtualWalls: [{points: points}]});
    const [operation, {virwallList}] = messages.at(-1);
    assert.equal(operation, "setRestrictions");
    assert.equal(virwallList.length, 1);
    assert.equal(virwallList[0].Type, 5);
    assert.equal(virwallList[0].PointList.length, 2);
    const wall = virwallList[0].PointList.map(p => ({x: p.PointX, y: p.PointY}));
    robot.parseAndUpdateState({session: 1, nativeDisplay: {
        grid: grid, session: 1, mapId: 1, restrictions: [{points: wall}],
        raster: {size: {x: 500, y: 500}, pixelSize: 5, layers: []}
    }});
    const line = robot.state.map.entities.find(entity => entity.type === "virtual_wall");
    assert.deepEqual(line.points, [10, 20, 50, 20]);
    await assert.rejects(caps.setVirtualRestrictions({}));
    await assert.rejects(caps.setVirtualRestrictions({virtualWalls: []}));
    const rooms = robot.capabilities.MapSegmentationCapability;
    for (const id of ["12junk", "1.5", "01", [10], 256]) {
        await assert.rejects(rooms.executeSegmentAction([{id: id}]), TypeError);
        await assert.rejects(robot.capabilities.MapSegmentRenameCapability.renameSegment({id: id}, "Den"), TypeError);
    }
    await assert.rejects(rooms.executeSegmentAction([{id: "10"}], {iterations: 2}), TypeError);
});

test("a stock RobotMap can carry both a line and a polygon in the live display", () => {
    const {deflateSync} = require("node:zlib");
    const field = (n, raw) => Buffer.concat([Buffer.from([n * 8 + 2, raw.length]), raw]);
    const float = (n, value) => {
        const bytes = Buffer.alloc(5);
        bytes[0] = n * 8 + 5;
        bytes.writeFloatLE(value, 1);
        return bytes;
    };
    const header = Buffer.concat([Buffer.from([8, 1, 16, 4, 24, 4]), float(4, 0), float(5, 0),
        float(6, 0.2), float(7, 0.2), float(8, 0.05)]);
    const points = [[0.02, 0.03], [0.12, 0.03], [0.12, 0.15], [0.02, 0.15]]
        .map(([x, y]) => field(4, Buffer.concat([float(1, x), float(2, y)])));
    const store = new ObservationStore({stockTracking: true});
    const map = [field(3, header), field(4, field(1, Buffer.alloc(16, 1)))];
    const ingest = walls => store.ingestFrame({selector: 3, payload: deflateSync(Buffer.concat([...map, ...walls]))});
    ingest([field(9, Buffer.concat(points.slice(0, 2))), field(9, Buffer.concat(points))]);
    const report = store.snapshot().stockMap;
    assert.ok(report.raster);
    assert.deepEqual(report.restrictions.map(r => r.points.length), [2, 4]);
    ingest([]);
    assert.deepEqual(store.snapshot().stockMap.restrictions, []);
});

test("a delayed Wi-Fi utility does not block pause or allow overlapping changes", async t => {
    const {controller, messages} = await fixture(t);
    const {mkdtemp, writeFile, rm} = require("node:fs/promises");
    const {tmpdir} = require("node:os");
    const {join} = require("node:path");
    const dir = await mkdtemp(join(tmpdir(), "wyze-test-"));
    const previous = process.env.PATH;
    t.after(async () => {
        process.env.PATH = previous;
        await rm(dir, {recursive: true, force: true});
    });
    await writeFile(join(dir, "ps"), "#!/bin/sh\nexit 0\n", {mode: 0o700});
    await writeFile(join(dir, "wpa_cli"), "#!/bin/sh\nsleep 0.25\nexit 1\n", {mode: 0o700});
    process.env.PATH = dir + ":" + previous;
    const Wifi = require("../../../lib/robots/wyze/WyzeWifiConfigurationCapability");
    const wifi = new Wifi({robot: {}});
    const config = {ssid: "fixture", credentials: {type: "wpa2_psk", typeSpecificSettings: {password: "test-only"}}};
    let finished = false;
    const failed = assert.rejects(wifi.setWifiConfiguration(config), /list_networks failed/).then(() => {
        finished = true;
    });
    await assert.rejects(wifi.setWifiConfiguration(config), /already in progress/);
    await delay(50);
    await controller.command("pause");
    assert.equal(messages.at(-1).value, 2);
    assert.equal(finished, false);
    await failed;
});

test("invalid geometry and ambiguous room targets never reach the Wyze socket", async t => {
    const {controller, messages} = await fixture(t);
    const point = (x, y) => ({PointX: x, PointY: y});
    const a = point(0, 0);
    const b = point(1, 0);
    const c = point(1, 1);
    const d = point(0, 1);
    const before = messages.length;
    for (const list of [[a, c, b, d], [a, b, point(1 + 1e-10, 0), d], [a, b, point(2, 0), d], [a, b, c, a]]) {
        await assert.rejects(controller.submit("cleanZones", {areas: [{PointList: list}]}), TypeError);
        const wall = {Type: 6, Count: 4, PointList: list};
        await assert.rejects(controller.submit("setRestrictions", {virwallList: [wall]}), TypeError);
    }
    await assert.rejects(controller.submit("cleanRooms", {roomsId: [10, 10]}), TypeError);
    assert.equal(messages.length, before);
});
