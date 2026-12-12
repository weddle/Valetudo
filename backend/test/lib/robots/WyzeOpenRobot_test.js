"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const OpenRobot = require("../../../lib/robots/wyze/runtime/lib/OpenRobotStatus");
const Wyze = require("../../../lib/robots/wyze/WyzeValetudoRobot");
const {createServer} = require("node:net");
const {join} = require("node:path");
const {ObservationStore} = require("../../../lib/robots/wyze/runtime/lib/ObservationStore");
const {once} = require("node:events");
const {RobotAppTransport} = require("../../../lib/robots/wyze/runtime/lib/RobotAppTransport");
const {RuntimeController} = require("../../../lib/robots/wyze/runtime/lib/RuntimeController");
const {setTimeout: delay} = require("node:timers/promises");
const {spawn} = require("node:child_process");
const {test} = require("node:test");

test("reject invalid or expired Open Robot reports and isolate connection sessions", () => {
    const status = {
        version: 1, armed: false, telemetryFresh: true, frontFresh: true, frontRangeM: 1,
        cliffOrDrop: false, bumper: false, motionFault: false, scans: 4, odom: [0, 0, 0],
        pose: [0, 0, 0], mapExport: "stock", usageStorage: "memory",
        usageMinutes: {main_brush: 5, side_brush: 2, filter: 12}
    };
    const decode = fields => OpenRobot.decode(Buffer.from(JSON.stringify({...status, ...fields})));
    for (const fields of [{version: 2}, {backend: "unknown"}, {armed: 1}, {frontFresh: false}, {scans: -1},
        {pose: [0]}, {usageMinutes: {}}, {frontRangeM: null}]) {
        assert.equal(decode(fields), null);
    }
    assert.equal(OpenRobot.decode(Buffer.alloc(4097)), null);
    assert.equal(OpenRobot.decode(Buffer.from([0xff])), null);
    const mission = {kind: "clean", paused: false, toolSeconds: 70, cleanedCm2: 12345,
        waypointsDone: 3, waypointsTotal: 7};
    assert.deepEqual(decode({idle: false, mission: {...mission, extra: 0}}).mission, mission);
    for (const bad of [{kind: "bad"}, {paused: 1}, {cleanedCm2: -1}, {waypointsDone: 8}]) {
        assert.equal(decode({idle: false, mission: {...mission, ...bad}}).mission, undefined);
    }
    const dock = {stage: "failed", contact: false, retries: 3};
    for (const stage of ["depart", "blocked", "failed"]) {
        assert.deepEqual(decode({dock: {...dock, stage: stage, extra: 0}}).dock, {...dock, stage: stage});
    }
    for (const bad of [{stage: "unknown"}, {contact: 1}, {retries: -1}, {retries: 256}]) {
        assert.equal(decode({dock: {...dock, ...bad}}).dock, undefined);
    }
    const report = decode({privateField: "ignore"});
    assert.deepEqual(report, status);
    const session = {phase: "connected", openRobot: {report: report, until: 100}};
    assert.equal(OpenRobot.current(session, 99).stale, false);
    assert.deepEqual(OpenRobot.current(session, 100), {stale: true});
    assert.equal(OpenRobot.current({phase: "connected"}, 0), null);
    session.phase = "closing";
    assert.equal(OpenRobot.current(session, 0), null);
});

const bin = process.env.OPEN_ROBOT_BIN;
test("Valetudo to local RobotApp and Everest with a simulated AuxCtrl socket", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 25000
}, async t => {
    const dir = fs.mkdtempSync(join(require("node:os").tmpdir(), "open-robot-"));
    const auxPath = join(dir, "aux.sock");
    const wyzePath = join(dir, "wyze.sock");
    const everestPath = join(dir, "everest.sock");
    const usage = join(dir, "consumables-v1.json");
    const duration = secs => ({secs: secs, nanos: 0});
    fs.writeFileSync(usage, JSON.stringify({main_brush: duration(3660), side_brush: duration(120), filter: duration(420)}));
    const children = [];
    let peer, robot;
    const aux = createServer(socket => {
        peer = socket;
        socket.resume();
    });
    const launch = (name, args) => {
        const child = spawn(join(bin, name), args, {stdio: ["ignore", "ignore", "inherit"]});
        children.push(child);
    };
    t.after(async () => {
        await robot?.shutdown();
        for (const child of children.reverse()) {
            if (child.exitCode === null && child.signalCode === null) {
                const exited = once(child, "exit");
                child.kill("SIGTERM");
                await exited;
            }
        }
        peer?.destroy();
        aux.close();
        fs.rmSync(dir, {recursive: true, force: true});
    });
    async function until(condition, reason) {
        for (let n = 0; n < 150; n++) {
            if (condition()) {
                return;
            }
            assert.ok(children.every(c => c.exitCode === null && c.signalCode === null), "service exited");
            await delay(20);
        }
        assert.fail(reason);
    }
    aux.listen(auxPath);
    await once(aux, "listening");
    launch("wvcr-robotapp", ["--wyze-sock", wyzePath, "--everest-sock", everestPath,
        "--wifi-udp", "none", "--aux-udp", "none", "--new-map-flag", join(dir, "new-map")]);
    await until(() => fs.existsSync(wyzePath) && fs.existsSync(everestPath), "missing RobotApp sockets");
    launch("wvcr-everest", ["--aux-sock", auxPath, "--everest-sock", everestPath,
        "--map-dir", dir, "--state-dir", dir, "--open-robot"]);
    const controller = new RuntimeController({
        transport: new RobotAppTransport({socketPath: wyzePath, allowNativeWrites: true}),
        store: new ObservationStore({stockTracking: true, mapsEnabled: true}),
        allowNativeWrites: true, enableControls: true, stockTracking: true
    });
    robot = new Wyze({controller: controller, config: {get: function() {
        return false;
    }}, valetudoEventStore: {},
    enableControls: true, allowNativeWrites: true});
    await robot.startup();
    const status = () => controller.openRobotSnapshot();
    await until(() => status()?.version === 1, "missing Open Robot report");
    assert.equal(status().armed, false);
    assert.equal(status().telemetryFresh, false);
    assert.equal(status().usageMinutes.main_brush, 61);

    // One 360-degree scan in the existing Aux 605 wire format.
    const frame = Buffer.alloc(32 + 180 * 12);
    frame.writeUInt32LE(0x5867a9b0, 0);
    frame.writeUInt32LE(605, 4);
    frame.writeUInt32LE(frame.length - 32, 8);
    for (let i = 0; i < 180; i++) {
        const offset = 32 + i * 12;
        frame[offset] = 30;
        frame.writeFloatLE(i * 2, offset + 4);
        frame.writeFloatLE(1.5, offset + 8);
    }
    peer.write(frame);
    await until(() => status()?.scans === 1, "no scan processed");
    const cap = robot.capabilities.ConsumableMonitoringCapability;
    const parts = await cap.getConsumables();
    assert.equal(parts[0].remaining.value, 300 * 60 - 61);
    await cap.resetConsumable(parts[0].type, parts[0].subType);
    await until(() => status()?.usageMinutes?.main_brush === 0, "no reset readback");
    assert.deepEqual(status().usageMinutes, {main_brush: 0, side_brush: 2, filter: 7});
    await until(() => JSON.parse(fs.readFileSync(usage)).main_brush.secs === 0, "no checkpoint");
    await until(() => status()?.frontFresh === false, "stalled scan did not expire");
    assert.equal(status().frontRangeM, null);
    await until(() => robot.state.map.pixelSize === 2.5, "no native-resolution WVC2 raster");
    assert.ok(robot.state.map.layers.some(layer => layer.type === "wall"));
    const before = controller.activeDisplayGrid();
    const size = robot.state.map.size;
    assert.equal(before.grid.pixelSize, 5);
    const quirks = robot.capabilities.QuirksCapability;
    await assert.rejects(quirks.setQuirkValue("wyze_map_detail", "unknown"));
    await quirks.setQuirkValue("wyze_map_detail", "5 cm");
    await until(() => robot.state.map.pixelSize === 5, "no base raster after setting change");
    assert.deepEqual(robot.state.map.size, size);
    assert.deepEqual(controller.activeDisplayGrid(), before);
    const floor = params => controller.submit("openRobotFloor", params);
    await assert.rejects(floor({action: "save", slot: 2, name: ""}), TypeError);
    await assert.rejects(floor({action: "delete", slot: 6}), TypeError);
    await assert.rejects(floor({action: "delete", slot: 1}), {code: "ERR_RUNTIME_MAP_UNAVAILABLE"});
    const saving = floor({action: "save", slot: 2, name: "Upper"});
    await assert.rejects(floor({action: "save", slot: 3, name: "No"}), {code: "ERR_RUNTIME_BUSY"});
    const saved = await saving;
    assert.equal(saved.result, "ok");
    assert.deepEqual(saved.slots, {2: "Upper"});
    assert.equal((await floor({action: "rename", slot: 2, name: "Top"})).slots[2], "Top");
    await robot.capabilities.MapResetCapability.reset();
    assert.equal(status().floors.slots[2], "Top");
    assert.equal(status().scans, 0);
    assert.equal((await floor({action: "restore", slot: 2})).result, "ok");
    assert.equal(status().localizing, true);
    for (let i = 0; i < 4; i++) {
        peer.write(frame);
        await delay(150);
    }
    await until(() => status()?.localizing === false, "floor registration not confirmed");
    assert.deepEqual((await floor({action: "delete", slot: 2})).slots, {});
    assert.ok(status().scans > 0);
    assert.equal(fs.existsSync(join(dir, "floor-2.orf")), false);
});

test("WVC2 preserves command coordinates and uses the base raster on malformed data", () => {
    const {deflateSync} = require("node:zlib");
    const field = (n, raw) => Buffer.concat([Buffer.from([n * 8 + 2, raw.length]), raw]);
    const float = (n, value) => {
        const bytes = Buffer.alloc(5);
        bytes[0] = n * 8 + 5;
        bytes.writeFloatLE(value, 1);
        return bytes;
    };
    const header = Buffer.concat([Buffer.from([8, 1, 16, 2, 24, 2]), float(4, -1), float(5, -1),
        float(6, -0.9), float(7, -0.9), float(8, 0.05)]);
    const store = new ObservationStore({stockTracking: true});
    const matrix = Buffer.alloc(22 + 16);
    matrix.write("WVC2");
    matrix[4] = 1;
    matrix[5] = 2;
    matrix.writeUInt16LE(4, 6);
    matrix.writeUInt16LE(4, 8);
    matrix.writeFloatLE(-1, 10);
    matrix.writeFloatLE(-1, 14);
    matrix.writeFloatLE(0.025, 18);
    matrix.set([252, 253, 254, 0, 1, 2, 10, 60], 22);
    const map = [field(3, header), field(4, field(1, Buffer.alloc(4, 1))), field(12, Buffer.from([8, 10]))];
    const ingest = (...matrices) => {
        const payload = deflateSync(Buffer.concat([...map, ...matrices.map(m => field(13, field(1, m)))]));
        store.ingestFrame({selector: 3, payload: payload});
        return store.snapshot().stockMap;
    };
    const base = ingest();
    const hd = ingest(matrix);
    assert.deepEqual(hd.grid, base.grid);
    assert.equal(hd.raster.pixelSize, 2.5);
    assert.deepEqual(hd.raster.size, {x: 10, y: 10});
    assert.deepEqual(hd.raster.layers.find(l => l.type === "wall").compressedPixels, [0, 3, 3]);
    assert.equal(hd.raster.layers.find(l => l.type === "segment").metaData.segmentId, "10");
    assert.equal(hd.raster.coverage.markedAreaCm2, 12.5);
    for (const offset of [0, 4, 5, 6, 8, 10, 14, 18, 22]) {
        const bad = Buffer.from(matrix);
        bad[offset] = 129;
        assert.deepEqual(ingest(bad).raster, base.raster);
    }
    assert.deepEqual(ingest(matrix, matrix).raster, base.raster);
    assert.deepEqual(ingest(matrix.subarray(0, -1)).raster, base.raster);
    store.preferHighDetail = false;
    assert.deepEqual(ingest(matrix).raster, base.raster);
});

test("Valetudo drives the isolated pair through cleaning, pause, return and exploration", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 35000
}, async t => {
    const dir = fs.mkdtempSync(join(require("node:os").tmpdir(), "open-robot-pair-"));
    const wyzePath = join(dir, "wyze.sock");
    const children = [];
    let robot;
    const launch = name => {
        // Both processes must negotiate the simulation profile before commands work.
        const child = spawn(join(bin, name), ["--simulate", "--run-dir", dir, "--arm-motors"],
            {stdio: ["ignore", "ignore", "inherit"]});
        children.push(child);
    };
    t.after(async () => {
        await robot?.shutdown();
        for (const child of children.reverse()) {
            if (child.exitCode === null && child.signalCode === null) {
                const exited = once(child, "exit");
                child.kill("SIGTERM");
                await exited;
            }
        }
        fs.rmSync(dir, {recursive: true, force: true});
    });
    async function until(condition, reason) {
        for (let n = 0; n < 200; n++) {
            if (condition()) {
                return;
            }
            assert.ok(children.every(c => c.exitCode === null && c.signalCode === null), "runtime process exited");
            await delay(25);
        }
        assert.fail(reason);
    }
    launch("wvcr-hardwared");
    await until(() => fs.existsSync(join(dir, "sim-hardware.sock")), "missing simulator");
    launch("wvcr-robotd");
    await until(() => fs.existsSync(wyzePath), "missing local robot socket");
    const controller = new RuntimeController({
        transport: new RobotAppTransport({socketPath: wyzePath, allowNativeWrites: true}),
        store: new ObservationStore({stockTracking: true, mapsEnabled: true}),
        allowNativeWrites: true, enableControls: true, stockTracking: true
    });
    robot = new Wyze({controller: controller, config: {get: function() {
        return false;
    }}, valetudoEventStore: {}, enableControls: true, allowNativeWrites: true});
    await robot.startup();
    const status = () => controller.openRobotSnapshot();
    const mode = id => until(() => controller.snapshot().status?.fields?.mode?.value === id, "missing mode " + id);
    await until(() => status()?.telemetryFresh, "missing live hardware status");
    assert.equal(status().backend, "simulated");
    assert.equal(status().armed, true);
    const basic = robot.capabilities.BasicControlCapability;
    const fan = robot.capabilities.FanSpeedControlCapability;
    await fan.selectPreset("low");
    await until(() => controller.preferenceSnapshot()?.fan?.value === "low", "missing low fan preset");
    await basic.start();
    await mode(1);
    await until(() => status()?.frontFresh && Math.hypot(...status().odom.slice(0, 2)) > 0.02, "no simulated wheel travel");
    await until(() => status()?.mission?.toolSeconds > 0 && status().mission.cleanedCm2 > 0, "missing tool estimates");
    const progress = status().mission;
    const stats = await robot.capabilities.CurrentStatisticsCapability.getStatistics();
    assert.ok(progress.waypointsTotal > 0, "blank-map cleaning must acquire a coverage plan");
    assert.equal(stats.find(d => d.type === "time").value, progress.toolSeconds);
    assert.equal(stats.find(d => d.type === "area").value, progress.cleanedCm2);
    await basic.pause();
    await mode(4);
    await until(() => status()?.mission?.paused, "no pause confirmation");
    assert.equal(status().mission.kind, "clean");
    await basic.start();
    await mode(1);
    await basic.stop();
    await mode(0);
    await basic.home();
    await mode(5);
    await until(() => status()?.dock?.stage === "transit", "missing return progress");
    assert.equal(status().dock.contact, false);
    await basic.pause();
    await mode(4);
    await until(() => status()?.mission?.kind === "return" && status().mission.paused, "missing paused return");
    await basic.start();
    await mode(5);
    await basic.stop();
    await mode(0);
    await robot.capabilities.MappingPassCapability.startMapping();
    await mode(45);
    await until(() => status()?.mission?.kind === "explore", "no exploration confirmation");
    assert.equal(status().mission.cleanedCm2, 0);
    assert.equal(status().mission.toolSeconds, 0);
    await basic.pause();
    await mode(46);
    await basic.start();
    await mode(45);
    await basic.stop();
    await mode(0);
    await until(() => robot.state.map.pixelSize === 2.5, "missing live HD map");
    assert.ok(robot.state.map.layers.some(layer => layer.type === "wall"));
});
