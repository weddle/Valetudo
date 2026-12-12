"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const OpenRobot = require("../../../lib/robots/wyze/runtime/lib/OpenRobotStatus");
const TotalStatistics = require("../../../lib/robots/wyze/WyzeTotalStatisticsCapability");
const Wyze = require("../../../lib/robots/wyze/WyzeValetudoRobot");
const {createServer} = require("node:net");
const {execFileSync, spawn} = require("node:child_process");
const {join} = require("node:path");
const {ObservationStore} = require("../../../lib/robots/wyze/runtime/lib/ObservationStore");
const {once} = require("node:events");
const {RobotAppTransport} = require("../../../lib/robots/wyze/runtime/lib/RobotAppTransport");
const {RuntimeController} = require("../../../lib/robots/wyze/runtime/lib/RuntimeController");
const {setTimeout: delay} = require("node:timers/promises");
const {test} = require("node:test");

test("reject invalid or expired Open Robot reports and isolate connection sessions", () => {
    const status = {
        version: 1, armed: false, telemetryFresh: true, frontFresh: true, frontRangeM: 1,
        cliffOrDrop: false, bumper: false, motionFault: false, scans: 4, odom: [0, 0, 0],
        pose: [0, 0, 0], mapExport: "stock", usageStorage: "memory",
        usageMinutes: {main_brush: 5, side_brush: 2, filter: 12}
    };
    const decode = fields => OpenRobot.decode(Buffer.from(JSON.stringify({...status, ...fields})));
    assert.equal(decode({backend: "simulated", scansCompensated: 0}).scansCompensated, 0);
    assert.equal(decode({backend: "serial", scansCompensated: 4}).scansCompensated, 4);
    const dimensions = {diameterCm: 35, swathCm: 26};
    assert.deepEqual(decode({backend: "serial", footprint: dimensions}).footprint, dimensions);
    for (const d of [undefined, {diameterCm: 12, swathCm: 14}, {diameterCm: 0, swathCm: 0}]) {
        assert.equal(decode({backend: "serial", footprint: d}).footprint, undefined);
    }
    assert.equal(decode({backend: "compatibility", scansCompensated: 2}).scansCompensated, undefined);
    for (const invalid of [-1, 5, 1.5, "1", null, undefined]) {
        assert.equal(decode({backend: "serial", scansCompensated: invalid}).scansCompensated, undefined);
    }
    for (const fields of [{version: 2}, {backend: "unknown"}, {armed: 1}, {frontFresh: false}, {scans: -1},
        {pose: [0]}, {usageMinutes: {}}, {frontRangeM: null}]) {
        assert.equal(decode(fields), null);
    }
    assert.equal(OpenRobot.decode(Buffer.alloc(4097)), null);
    const padded = (backend, bytes) => Buffer.from(JSON.stringify({...status, backend: backend}).padEnd(bytes));
    assert.ok(OpenRobot.decode(padded("serial", 4096)));
    assert.equal(OpenRobot.decode(padded("serial", 4097)), null);
    assert.equal(OpenRobot.decode(padded("compatibility", 4097), true), null);
    assert.ok(OpenRobot.decode(padded("simulated", 8192), true));
    assert.equal(OpenRobot.decode(padded("simulated", 8193), true), null);
    assert.equal(OpenRobot.decode(Buffer.from([0xff])), null);
    const id = "a".repeat(32);
    const support = {maxPasses: 3, result: "idle", requestId: null, job: null};
    assert.deepEqual(decode({backend: "simulated", targets: support}).targets, support);
    assert.equal(decode({backend: "compatibility", targets: support}).targets, undefined);
    for (const bad of [{maxPasses: 4}, {result: "started"}, {job: {}}, {requestId: id}]) {
        assert.equal(decode({backend: "simulated", targets: {...support, ...bad}}).targets, undefined);
    }
    const audio = {requestId: id, result: "simulated"};
    assert.deepEqual(decode({backend: "simulated", audio: audio}).audio, audio);
    assert.equal(decode({backend: "serial", audio: audio}).audio, undefined);
    assert.equal(decode({backend: "compatibility", audio: {...audio, result: "played"}}).audio, undefined);
    for (const fields of [{result: "played"}, {result: "idle"}, {requestId: null}, {requestId: "xyz"}]) {
        assert.equal(decode({backend: "simulated", audio: {...audio, ...fields}}).audio, undefined);
    }
    assert.equal(OpenRobot.validLocate({requestId: id}), true);
    assert.equal(OpenRobot.validLocate({requestId: id, player: "player"}), false);
    assert.equal(OpenRobot.validLocate({requestId: "@"}), false);
    const run = {kind: "zones", started: null, outcome: "covered", toolMs: 2319, areaCm2: 120};
    const totals = {storage: "memory", count: 1, toolMs: 2319, areaCm2: 120, recent: [run]};
    const history = {backend: "serial", statistics: totals};
    assert.deepEqual(decode(history).statistics, totals);
    assert.equal(decode({...history, backend: "compatibility"}).statistics, undefined);
    for (const fields of [{count: 0}, {storage: "disk"}, {toolMs: 20}, {areaCm2: -1},
        {recent: [null]}, {recent: [run, run]}, {recent: [{...run, started: 1}]},
        {recent: [{...run, outcome: "docked"}]}, {recent: [{...run, kind: "explore"}]}]) {
        assert.equal(decode({...history, statistics: {...totals, ...fields}}).statistics, undefined);
    }
    const inputs = {
        bumper: [true, false], drop: [false, true], cliff: [false, true, false, true],
        ticks: [-2147483648, 2147483647], keysMs: [0, 10, 655350], dockBytes: [0, 1, 255]
    };
    const metric = {n: 10, p95Us: 1500, maxUs: 4300};
    const timing = {replaced: 1, scanLock: metric, controlWait: null, controlInterval: null};
    const live = {backend: "simulated", timing: timing};
    assert.deepEqual(decode(live).timing, timing);
    const measured = {...timing, matchTime: metric, scanAge: metric, matchExpired: 0};
    assert.deepEqual(decode({...live, timing: measured}).timing, measured);
    for (const bad of [{matchTime: null}, {scanAge: undefined}, {matchExpired: -1}, {matchExpired: 11}]) {
        assert.equal(decode({...live, timing: {...measured, ...bad}}).timing, undefined);
    }
    assert.equal(decode({...live, backend: "compatibility"}).timing, undefined);
    assert.equal(decode({...live, timing: {...timing, replaced: -1}}).timing, undefined);
    for (const bad of [{n: 0}, {n: 1.2}, {p95Us: -1}, {p95Us: 4301}, {maxUs: 0x100000000}]) {
        assert.equal(decode({...live, timing: {...timing, scanLock: {...metric, ...bad}}}).timing, undefined);
    }
    const sample = {backend: "serial", inputs: inputs};
    assert.deepEqual(decode(sample).inputs, inputs);
    assert.ok(Object.isFrozen(decode(sample).inputs.cliff));
    const feedback = {velocity: [-0.05, 0.7], orientationDeg: [-179, 5, 1], gyroDps: null, toolBytes: [1, 165]};
    const withFeedback = updates => decode({...sample, inputs: {...inputs, feedback: {...feedback, ...updates}}}).inputs;
    assert.deepEqual(withFeedback({}).feedback, feedback);
    assert.ok(Object.isFrozen(withFeedback({gyroDps: [1, 2, 3]}).feedback.gyroDps));
    for (const bad of [{velocity: ["0", 0]}, {orientationDeg: [1, 2]}, {gyroDps: [0, 0, 400]}, {toolBytes: [-1, 255]}]) {
        assert.deepEqual(withFeedback(bad), inputs);
    }
    assert.equal(decode({...sample, telemetryFresh: false}).inputs, undefined);
    assert.equal(decode({...sample, backend: "compatibility"}).inputs, undefined);
    for (const invalid of [{bumper: [1, 0]}, {drop: null}, {cliff: [false]}, {ticks: [-2147483649, 5]},
        {keysMs: [0, 1, 0]}, {dockBytes: [256, 0, 0]}, {ticks: [1.5, 2]}]) {
        assert.equal(decode({...sample, inputs: {...inputs, ...invalid}}).inputs, undefined);
    }
    const wheel = {backend: "serial", wheelFault: "right", currentsMa: [0, 12, 300, 40, 65535]};
    assert.equal(decode(wheel).wheelFault, "right");
    assert.equal(decode({...wheel, wheelAckPending: true}).wheelAckPending, true);
    assert.equal(decode({...wheel, wheelAckPending: false}).wheelAckPending, false);
    assert.equal(decode({...wheel, wheelAckPending: 1}).wheelAckPending, undefined);
    assert.equal(decode({...wheel, wheelAckPending: true, telemetryFresh: false}).wheelAckPending, undefined);
    assert.equal(decode({...wheel, wheelAckPending: true, backend: "compatibility"}).wheelAckPending, undefined);
    assert.deepEqual(decode(wheel).currentsMa, wheel.currentsMa);
    assert.equal(decode({...wheel, backend: "compatibility"}).wheelFault, undefined);
    assert.equal(decode({...wheel, wheelFault: "invalid"}).wheelFault, undefined);
    assert.equal(decode({...wheel, telemetryFresh: false}).currentsMa, undefined);
    for (const invalid of [[0], [1, 2, 3, 4, 65536], [0, 1, 2, 3, -1], [1, 0, 1.2, 2, 3]]) {
        assert.equal(decode({...wheel, currentsMa: invalid}).currentsMa, undefined);
    }
    const lift = {backend: "simulated", wheelFault: "discontinuity", liftDetected: true, recoveryRequired: true};
    assert.equal(decode(lift).liftDetected, true);
    for (const change of [{backend: "compatibility"}, {wheelFault: "both"}, {liftDetected: 1}, {recoveryRequired: false}]) {
        assert.equal(decode({...lift, ...change}).liftDetected, undefined);
    }
    const hazard = {backend: "simulated", cliffOrDrop: true, hazardActive: true};
    assert.equal(decode(hazard).hazardActive, true);
    assert.equal(decode({...hazard, hazardActive: false}).hazardActive, false);
    assert.equal(decode({...hazard, telemetryFresh: false}).hazardActive, undefined);
    assert.equal(decode({...hazard, hazardActive: 1}).hazardActive, undefined);
    const binStatus = {backend: "simulated", dustbinInstalled: false};
    assert.equal(decode(binStatus).dustbinInstalled, false);
    assert.equal(decode({...binStatus, dustbinInstalled: 0}).dustbinInstalled, undefined);
    assert.equal(decode({...binStatus, telemetryFresh: false}).dustbinInstalled, undefined);
    assert.equal(decode({...binStatus, backend: "compatibility"}).dustbinInstalled, undefined);
    const reportWithStartup = (startup, backend = "simulated") => decode({
        backend: backend, idle: true, localizing: true, recoveryRequired: true,
        floors: {slots: {}, requestId: null, result: "idle", startup: startup}
    });
    const saved = {slots: {1: "Home"}, revisions: {1: id}, dockSlots: [1], requestId: null, result: "idle"};
    const hint = {backend: "simulated", idle: true, localizing: true, floors: saved,
        dock: {stage: "idle", contact: true, retries: 0},
        localization: {seed: "dock", dockObserved: true, matched: 1, required: 3}};
    assert.deepEqual(decode(hint).localization, hint.localization);
    assert.deepEqual(decode(hint).floors.dockSlots, [1]);
    const event = {count: 2, ageMs: 900};
    const samples = {bumper: [event, null], drop: [null, null], cliff: [null, null, null, null]};
    const contacts = (value, backend = "simulated") => decode({backend: backend, contactHistory: value}).contactHistory;
    assert.deepEqual(contacts(samples), samples);
    assert.equal(contacts(samples, "compatibility"), undefined);
    for (const bumper of [[], [event], [{count: 0, ageMs: 0}, null], [{count: 1, ageMs: -1}, null], [false, null]]) {
        assert.equal(contacts({...samples, bumper: bumper}), undefined);
    }
    const space = {availableBytes: 100, maxArchiveBytes: 12000, sizes: {1: 500}, unreadable: [2]};
    const storage = (fields, backend = "simulated") => decode({...hint, backend: backend, floors: {
        ...saved, space: {...space, ...fields}
    }}).floors.space;
    assert.deepEqual(storage({}), space);
    assert.equal(storage({availableBytes: null}).availableBytes, null);
    assert.equal(storage({}, "compatibility"), undefined);
    for (const fields of [{availableBytes: -1}, {sizes: {2: 1}}, {sizes: {}}, {sizes: {1: 12001}},
        {maxArchiveBytes: 0}, {unreadable: [1]}, {unreadable: [2, 2]}, {unreadable: ["2"]}]) {
        assert.equal(storage(fields), undefined);
    }
    for (const invalid of [[1, 1], [2], ["1"], null]) {
        assert.equal(decode({...hint, floors: {...saved, dockSlots: invalid}}).floors.dockSlots, undefined);
    }
    for (const change of [{seed: "saved"}, {seed: "waiting"}, {dockObserved: false}, {matched: 3}, {required: 1}]) {
        assert.equal(decode({...hint, localization: {...hint.localization, ...change}}).localization, undefined);
    }
    for (const change of [{localizing: false}, {telemetryFresh: false}, {backend: "compatibility"},
        {recoveryRequired: true}, {dock: {...hint.dock, contact: false}}]) {
        assert.equal(decode({...hint, ...change}).localization, undefined);
    }
    const failed = {slot: 3, failed: true};
    assert.deepEqual(reportWithStartup(failed).floors.startup, failed);
    assert.equal(reportWithStartup(failed).recoveryRequired, true);
    assert.equal(reportWithStartup(failed, "compatibility").floors.startup, undefined);
    const revisions = (values, backend = "simulated") => decode({
        backend: backend, idle: true, localizing: false,
        floors: {slots: {1: "Home"}, revisions: values, requestId: null, result: "idle"}
    }).floors.revisions;
    assert.deepEqual(revisions({1: id}), {1: id});
    assert.deepEqual(revisions({}), {});
    assert.equal(revisions({1: id}, "compatibility"), undefined);
    for (const invalid of [[], {2: id}, {1: 1234}, {1: "x"}, null]) {
        assert.equal(revisions(invalid), undefined);
    }
    for (const malformed of [{slot: 0, failed: false}, {slot: 6, failed: false}, {slot: 2, failed: 1}]) {
        assert.equal(reportWithStartup(malformed).floors.startup, undefined);
    }
    const mission = {kind: "clean", paused: false, toolSeconds: 70, cleanedCm2: 12345,
        waypointsDone: 3, waypointsTotal: 7};
    assert.deepEqual(decode({idle: false, mission: {...mission, extra: 0}}).mission, mission);
    const blocked = {backend: "simulated", idle: false, mission: {...mission, paused: true},
        motionFault: true, routeFault: "noPath"};
    assert.equal(decode(blocked).routeFault, "noPath");
    for (const reason of ["restricted", "rearBlocked"]) {
        assert.equal(decode({...blocked, routeFault: reason}).routeFault, reason);
    }
    const view = {stage: "travel", floorCm2: 170094, visited: 1, skipped: 0};
    const mapping = {...blocked, mission: {...blocked.mission, kind: "explore"}, exploration: view};
    assert.deepEqual(decode(mapping).exploration, view);
    assert.equal(decode(mapping).routeFault, "noPath");
    for (const change of [{skipped: 64}, {floorCm2: -1}, {visited: 1.5}, {stage: "bad"}]) {
        assert.equal(decode({...mapping, exploration: {...view, ...change}}).exploration, undefined);
    }
    for (const change of [{idle: true}, {mission: mission}, {backend: "compatibility"}]) {
        assert.equal(decode({...mapping, ...change}).exploration, undefined);
    }
    for (const fields of [{backend: "compatibility"}, {idle: true}, {motionFault: false},
        {mission: mission}, {routeFault: "unknown"}]) {
        assert.equal(decode({...blocked, ...fields}).routeFault, undefined);
    }
    for (const bad of [{kind: "bad"}, {paused: 1}, {cleanedCm2: -1}, {waypointsDone: 8}]) {
        assert.equal(decode({idle: false, mission: {...mission, ...bad}}).mission, undefined);
    }
    const dock = {stage: "failed", contact: false, retries: 3};
    assert.equal(decode({dock: dock, telemetryFresh: false}).dock, undefined);
    for (const stage of ["depart", "blocked", "failed"]) {
        assert.deepEqual(decode({dock: {...dock, stage: stage, extra: 0}}).dock, {...dock, stage: stage});
    }
    for (const bad of [{stage: "unknown"}, {contact: 1}, {retries: -1}, {retries: 256}]) {
        assert.equal(decode({dock: {...dock, ...bad}}).dock, undefined);
    }
    const battery = {level: "reserve", decivolts: 136};
    assert.deepEqual(decode({battery: battery}).battery, {level: "reserve", volts: 13.6});
    assert.equal(decode({battery: battery, telemetryFresh: false}).battery, undefined);
    for (const bad of [{level: "empty"}, {decivolts: 1.2}, {decivolts: 256}, {decivolts: -1}]) {
        assert.equal(decode({battery: {...battery, ...bad}}).battery, undefined);
    }
    const settings = {storage: "saved", fan: 1, localMinute: 0, quietEnabled: true, quietActive: true};
    assert.deepEqual(decode({settings: {...settings, extra: true}, fanLevel: 2}).settings,
        {...settings, fan: "medium", controllerFan: "low"});
    assert.equal(decode({settings: settings}).settings, undefined);
    for (const bad of [{fan: -1}, {quietEnabled: false}, {localMinute: 1440}, {storage: "invalid"}]) {
        assert.equal(decode({fanLevel: 0, settings: {...settings, ...bad}}).settings, undefined);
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
test("Map snapshots bind the slot and revision independently of floor names", async () => {
    const Snapshots = require("../../../lib/robots/wyze/WyzeMapSnapshotCapability");
    const id = "0".repeat(32);
    const first = "1-" + id;
    const slots = {1: "Lab", 2: "Lab", 3: "Legacy"};
    let report = {idle: true, telemetryFresh: true, floors: {slots: slots, revisions: {1: id, 2: "a".repeat(32)}}};
    const calls = [];
    const cap = new Snapshots({}, () => report, async (operation, request) => {
        calls.push({operation: operation, request: request});
        return {result: "invalid"};
    });
    const list = await cap.getSnapshots();
    assert.deepEqual(list.map(s => s.id), [first, "2-" + "a".repeat(32)]);
    assert.equal(list[0].metaData.name, "Lab");
    assert.equal(list[1].metaData.openRobot.slot, 2);
    for (const wrong of ["2-" + id, "3-" + id, id, [first], null]) {
        await assert.rejects(cap.restoreSnapshot({id: wrong}), /unavailable/);
    }
    report.idle = false;
    await assert.rejects(cap.restoreSnapshot(list[0]), /idle/);
    report.idle = true;
    await assert.rejects(cap.restoreSnapshot(list[0]), /could not restore/);
    assert.deepEqual(calls, [{operation: "openRobotFloor",
        request: {action: "restore", expectedRevision: id, slot: 1}}]);
    report = {stale: true};
    await assert.rejects(cap.getSnapshots(), /unavailable/);
});

test("local totals expire with the report and cannot cross connections", async () => {
    const totals = {storage: "memory", count: 0, toolMs: 0, areaCm2: 0, recent: []};
    const session = {phase: "connected", openRobot: {report: {statistics: totals}, until: 100}};
    let now = 99;
    const cap = new TotalStatistics({}, () => OpenRobot.current(session, now));
    assert.deepEqual((await cap.getStatistics()).map(p => p.value), [0, 0, 0]);
    now = 100;
    await assert.rejects(cap.getStatistics(), /unavailable/);
    now = 99;
    session.phase = "closing";
    await assert.rejects(cap.getStatistics(), /unavailable/);
});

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
    assert.equal(robot.capabilities.GoToLocationCapability, undefined);
    assert.deepEqual(robot.capabilities.MapSegmentationCapability.getProperties(),
        {iterationCount: {min: 1, max: 1}, customOrderSupport: false});
    assert.equal(robot.capabilities.ZoneCleaningCapability.getProperties().iterationCount.max, 1);
    await assert.rejects(robot.capabilities.MapSegmentationCapability.executeSegmentAction([{id: "10"}],
        {customOrder: true}), TypeError);
    assert.equal(robot.capabilities.MapSnapshotCapability, undefined);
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
    assert.equal(robot.capabilities.TotalStatisticsCapability, undefined);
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
    assert.equal(saved.startup, undefined);
    await assert.rejects(floor({action: "unpin", slot: 2}), {code: "ERR_RUNTIME_MAP_UNAVAILABLE"});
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
    const {decodeFullMap} = require("../../../lib/robots/wyze/runtime/wyze-map-replay.cjs");
    const {decodeMapMetadata} = require("../../../lib/robots/wyze/runtime/features/maps/metadata.cjs");
    const {inflateMap} = require("../../../lib/robots/wyze/runtime/lib/InflateMap");
    const packed = deflateSync(Buffer.concat(map));
    assert.equal(decodeFullMap(packed).width, 2);
    assert.equal(decodeMapMetadata(packed, 3).width, 2);
    assert.throws(() => inflateMap(packed, 1), {code: "ERR_BUFFER_TOO_LARGE"});
    const capture = new ObservationStore({mapCapture: true});
    for (const suffix of [Buffer.from([1]), packed]) {
        const payload = Buffer.concat([packed, suffix]);
        assert.throws(() => decodeFullMap(payload), /Trailing map bytes/);
        assert.throws(() => decodeMapMetadata(payload, 3), /Trailing map bytes/);
        assert.equal(capture.ingestFrame({selector: 3, payload: payload}).kind, "invalid");
        assert.equal(capture.mapCaptureSnapshot().lastAttempt.failureStage, "inflate-trailing");
    }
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

async function isolatedRuntime(t, persist, armed = true) {
    const dir = fs.mkdtempSync(join(require("node:os").tmpdir(), "open-robot-pair-"));
    const wyzePath = join(dir, "wyze.sock");
    const children = [];
    const owner = {};
    const launch = name => {
        // Both processes must negotiate the simulation profile before commands work.
        const args = ["--simulate", "--run-dir", dir];
        if (armed) {
            args.push("--arm-motors");
        }
        if (persist && name === "wvcr-robotd") {
            args.push("--state-dir", join(dir, "state"));
        }
        const child = spawn(join(bin, name), args, {stdio: ["ignore", "ignore", "inherit"]});
        children.push(child);
    };
    t.after(async () => {
        await owner.scheduler?.shutdown();
        await owner.webserver?.shutdown();
        await owner.robot?.shutdown();
        for (const child of children.reverse()) {
            if (child.exitCode === null && child.signalCode === null) {
                const exited = once(child, "exit");
                child.kill("SIGTERM");
                await exited;
            }
        }
        fs.rmSync(dir, {recursive: true, force: true});
    });
    async function until(condition, reason, timeoutMs = 5000) {
        for (let n = 0; n < timeoutMs / 25; n++) {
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
    return {dir: dir, wyzePath: wyzePath, until: until, owner: owner};
}

async function startPair(t, persist = false, armed = true, local = false) {
    const {dir, wyzePath, until, owner} = await isolatedRuntime(t, persist, armed);
    const controller = new RuntimeController({
        transport: new RobotAppTransport({socketPath: wyzePath, allowNativeWrites: true}),
        store: new ObservationStore({stockTracking: true, mapsEnabled: true}),
        allowNativeWrites: true, enableControls: true, stockTracking: true, requireNative: local
    });
    const robot = new Wyze({controller: controller, config: {get: function(key) {
        return local && key === "robot" ? {implementationSpecificConfig: {openRobot: true}} : false;
    }}, valetudoEventStore: new (require("../../../lib/ValetudoEventStore"))({}),
    enableControls: true, allowNativeWrites: true, quietHours: true});
    owner.robot = robot;
    await robot.startup();
    const status = () => controller.openRobotSnapshot();
    const mode = id => until(() => controller.snapshot().status?.fields?.mode?.value === id, "missing mode " + id);
    await until(() => status()?.telemetryFresh, "missing live hardware status");
    assert.equal(status().backend, "simulated");
    assert.equal(status().armed, armed);
    const basic = robot.capabilities.BasicControlCapability;
    // Node's dgram supports IP only. Use the standard Python Unix datagram
    // client to inject a sensor event into this private simulated chassis.
    // Wait for the simulator to apply each event. A successful send alone
    // can race the next mission request by a hardware polling interval.
    const event = value => JSON.parse(execFileSync("python3", ["-c", [
        "import os, socket, sys",
        "s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)",
        "s.settimeout(1)",
        "s.bind(sys.argv[1] + str(os.getpid()))",
        "s.sendto(sys.argv[2].encode(), sys.argv[1])",
        "print(s.recv(4096).decode())",
        "os.unlink(s.getsockname())"
    ].join("\n"), join(dir, "sim.sock"), value], {timeout: 2000, encoding: "utf8"}));
    const chassis = () => event("status");
    return {dir: dir, basic: basic, robot: robot, controller: controller, mode: mode, status: status, until: until, event: event, chassis: chassis};
}

test("midnight quiet hours require an explicit Open Robot capability", () => {
    const {buildMaintenanceCommand, isMaintenanceCommand} =
        require("../../../lib/robots/wyze/runtime/features/maintenance/commands.cjs");
    const plan = {enabled: true, start: {hour: 0, minute: 0}, end: {hour: 9, minute: 30}};
    assert.throws(() => buildMaintenanceCommand("writeQuietHours", plan), /midnight/);
    const command = buildMaintenanceCommand("writeQuietHours", plan, true);
    assert.equal(command.cmd, "open_robot_quiet");
    assert.equal(isMaintenanceCommand(command), false);
    assert.equal(isMaintenanceCommand(command, {allowNativeWrites: true}), true);
    assert.equal(isMaintenanceCommand({...command, end_time: 0}, {allowNativeWrites: true}), false);
});

test("Spot cleaning accepts only an owner request with no configurable target", () => {
    const nav = require("../../../lib/robots/wyze/runtime/lib/OpenRobotNavigation");
    const request = {requestId: "d".repeat(32), ticket: "0".repeat(16), floorId: null, resume: false};
    assert.equal(nav.validSpot(request), true);
    for (const change of [{resume: 1}, {target: [0, 0]}, {floorId: ""}, {ticket: "0"}, {requestId: null}]) {
        assert.equal(nav.validSpot({...request, ...change}), false);
    }
    const receipt = {requestId: request.requestId, result: "started", mapped: true, center: [0, -2]};
    assert.deepEqual(nav.decodeSpot(receipt), receipt);
    for (const change of [{requestId: ""}, {center: [1]}, {center: [0, NaN]}, {mapped: false}, {result: "play"}]) {
        assert.equal(nav.decodeSpot({...receipt, ...change}), null);
    }
});

test("Spot cleaning preserves its center across pause and releases tools on return", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 18000
}, async t => {
    const {controller, robot, basic, status, until, chassis, mode} = await startPair(t, false, true, true);
    const spot = () => controller.submit("openRobotSpot");
    await assert.rejects(spot(), {code: "ERR_RUNTIME_UNAVAILABLE"});
    await robot.capabilities.MappingPassCapability.startMapping();
    await until(() => status()?.spot?.mapped && status()?.scans >= 3, "no floor");
    await basic.stop();
    await until(() => status()?.idle && status()?.timer?.ticket, "no idle ticket");
    const started = await spot();
    await mode(7);
    await until(() => status()?.mission?.kind === "spot" && status()?.mission?.cleanedCm2 > 0, "no spot clean");
    assert.equal(robot.state.getFirstMatchingAttribute({attributeClass: "StatusStateAttribute"}).flag, "spot");
    assert.ok(chassis().poweredToolWrites > 0);
    await basic.pause();
    await mode(9);
    await until(() => status()?.mission?.paused && status().timer?.ticket, "no pause");
    assert.deepEqual(chassis().tools, [0, 0, 0]);
    await assert.rejects(spot(), {code: "ERR_RUNTIME_UNAVAILABLE"});
    await assert.rejects(robot.capabilities.MappingPassCapability.startMapping(), {code: "ERR_RUNTIME_BUSY"});
    await basic.start();
    await mode(7);
    assert.deepEqual(status().spot.center, started.center);
    await basic.home();
    await until(() => status()?.mission?.kind === "return" && status().spot.center === null, "no return");
    assert.deepEqual(chassis().tools, [0, 0, 0]);
    await basic.stop();
});

test("Go To validates the display window and exact request and receipt shapes", () => {
    const nav = require("../../../lib/robots/wyze/runtime/lib/OpenRobotNavigation");
    const grid = {minX: -2, minY: -1, maxX: 2, maxY: 3, resolution: 0.05, width: 80, height: 80};
    const action = nav.start(grid, {x: 250, y: 149});
    assert.deepEqual(action, {kind: "start", target: [0.5, 1.5], bounds: [-2, -1, 2, 3]});
    const id = "a".repeat(32);
    const request = {requestId: id, floorId: null, ticket: id.slice(0, 16), action: action};
    assert.equal(nav.validRequest(request), true);
    for (const bad of [{x: -1, y: 0}, {x: 0, y: 400}, {x: NaN, y: 1}, {x: 0, y: Infinity}]) {
        assert.throws(() => nav.start(grid, bad));
    }
    for (const bad of [{target: [0]}, {kind: "clean"}, {target: [0, NaN]}, {target: [2, 3]}, {file: "bad"}]) {
        assert.equal(nav.validRequest({...request, action: {...action, ...bad}}), false);
    }
    const ack = {result: "started", requestId: id, target: [1, 0], outcome: null};
    assert.deepEqual(nav.decode(ack), ack);
    assert.equal(nav.decode({...ack, dockStart: "true"}).dockStart, undefined);
    assert.equal(nav.decode({...ack, dockStart: true}).dockStart, true);
    const depart = nav.start(grid, {x: 250, y: 149}, true);
    assert.deepEqual(depart, {...action, kind: "depart"});
    assert.equal(nav.validRequest({...request, action: depart}), true);
    assert.equal(nav.decode({...ack, target: [Infinity, 0]}), null);
    assert.equal(nav.decode({...ack, result: "done"}), null);
});

test("Go To point travel, pause, resume and arrival leave tools and cleaning history untouched", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 24000
}, async t => {
    const {robot, basic, status, until, controller, mode, chassis} = await startPair(t, true, true, true);
    const travel = robot.capabilities.GoToLocationCapability;
    assert.ok(travel);
    await robot.capabilities.MappingPassCapability.startMapping();
    await until(() => status()?.scans >= 5 && robot.state.map.pixelSize === 2.5, "missing HD map");
    await basic.stop();
    await mode(0);
    await until(() => status()?.idle && status()?.timer?.ticket, "missing idle ticket");
    const where = (x, y) => {
        const grid = controller.activeDisplayGrid(true).grid;
        return {coordinates: {x: Math.round(100 * (x - grid.minX)), y: grid.heightCm - 1 - Math.round(100 * (y - grid.minY))}};
    };
    const before = status().statistics;
    await assert.rejects(travel.goTo({coordinates: {x: -1, y: 0}}), /outside/);
    await assert.rejects(travel.goTo({coordinates: {x: 2, y: 2}}), /reachable/);
    assert.ok(status().idle);
    await travel.goTo(where(0.75, 0));
    await until(() => status()?.mission?.kind === "goto" && status().pose[0] >= 0.35, "no travel");
    const target = status().navigation.target;
    const marker = () => robot.state.map.entities.find(e => e.type === "go_to_target");
    await until(() => marker() && robot.state.getFirstMatchingAttribute({attributeClass: "StatusStateAttribute"})?.value === "moving",
        "missing navigation status or marker");
    const expected = where(...target).coordinates;
    assert.deepEqual(marker().points, [expected.x, expected.y]);
    assert.equal(status().mission.toolSeconds, 0);
    await basic.pause();
    await mode(4);
    await until(() => status()?.mission?.paused && status().timer.ticket, "no pause");
    await assert.rejects(travel.goTo(where(0.5, 0)), /Stop the current/);
    await basic.start();
    assert.deepEqual(status().navigation.target, target);
    await until(() => status()?.idle && status()?.navigation?.outcome === "arrived", "no arrival");
    await until(() => !marker(), "old destination still visible");
    const final = chassis();
    assert.equal(final.poweredToolWrites, 0);
    assert.equal(final.lidar, false);
    assert.deepEqual(final.velocity, [0, 0]);
    assert.ok(Math.hypot(final.pose[0] - target[0], final.pose[1] - target[1]) < 0.06);
    assert.ok(Math.hypot(status().pose[0] - target[0], status().pose[1] - target[1]) < 0.04);
    assert.deepEqual(status().statistics, before);
    assert.equal(status().mission.cleanedCm2, 0);
    assert.equal(status().mission.toolSeconds, 0);
    controller.mapDetail = "5 cm";
    await travel.goTo(where(0.25, 0));
    await until(() => status()?.mission?.kind === "goto" && robot.state.map.pixelSize === 5, "no base map");
    await basic.stop();
    await until(() => status()?.idle && status().navigation.outcome === "cancelled", "no cancellation");
    assert.equal(status().navigation.target, null);
    assert.equal(chassis().poweredToolWrites, 0);
    assert.deepEqual(status().statistics, before);
});

test("Go To holds still after bumper contact", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 20000
}, async t => {
    const {robot, basic, status, until, event, chassis} = await startPair(t, false, true, true);
    await robot.capabilities.MappingPassCapability.startMapping();
    await until(() => status()?.scans >= 5 && robot.state.map.pixelSize === 2.5, "missing live map");
    await basic.stop();
    await until(() => status()?.idle && status()?.timer?.ticket, "no idle ticket");
    const travel = () => robot.capabilities.GoToLocationCapability.goTo({coordinates: {x: 355, y: 179}});
    await travel();
    await until(() => status()?.mission?.kind === "goto" && status().frontFresh, "trip not active");
    event("bumper");
    await until(() => status()?.mission?.paused && status().motionFault, "no bumper stop");
    const halted = chassis();
    assert.deepEqual(halted.velocity, [0, 0]);
    event("clear");
    await delay(550);
    assert.equal(chassis().motionCount, halted.motionCount);
    await basic.stop();
    await until(() => status()?.idle, "no stop");
    assert.equal(chassis().poweredToolWrites, 0);
});

test("Go To cancels the target on battery diversion", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 15000
}, async t => {
    const {robot, basic, status, until, event, chassis} = await startPair(t, false, true, true);
    await robot.capabilities.MappingPassCapability.startMapping();
    await until(() => status()?.scans >= 5 && robot.state.map.pixelSize === 2.5, "missing live map");
    await basic.stop();
    await until(() => status()?.idle && status()?.timer?.ticket, "no idle ticket");
    await robot.capabilities.GoToLocationCapability.goTo({coordinates: {x: 355, y: 179}});
    event("low");
    await until(() => status()?.mission?.kind === "return" && status()?.battery?.level === "reserve", "no diversion");
    assert.equal(status().navigation.target, null);
    assert.equal(status().navigation.outcome, "cancelled");
    assert.equal(chassis().poweredToolWrites, 0);
    await basic.stop();
});

test("native disarmed controls refuse travel while retaining stop and non-motion features", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 12000
}, async t => {
    const {robot, basic, status, controller} = await startPair(t, false, false, true);
    const disarmed = {code: "ERR_RUNTIME_DISARMED"};
    await assert.rejects(controller.submit("openRobotSpot"), disarmed);
    await assert.rejects(basic.start(), disarmed);
    await assert.rejects(basic.home(), disarmed);
    await assert.rejects(robot.capabilities.GoToLocationCapability.goTo({coordinates: {x: 0, y: 0}}), disarmed);
    await assert.rejects(robot.capabilities.MappingPassCapability.startMapping(), disarmed);
    await basic.stop();
    await robot.capabilities.LocateCapability.locate();
    assert.equal(status().audio.result, "simulated");
    assert.equal(status().idle, true);
});

test("native chassis inputs show each side, suppress disarmed key starts and expire together", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 22000
}, async t => {
    const {status, event, until, chassis} = await startPair(t, false, false, true);
    const inputs = () => status()?.inputs;
    const empty = {bumper: [false, false], drop: [false, false], cliff: [false, false, false, false],
        ticks: [0, 0], keysMs: [0, 0, 0], dockBytes: [0, 0, 0],
        feedback: {velocity: [0, 0], orientationDeg: [0, 0, 0], gyroDps: [0, 0, 0], toolBytes: [0, 0]}};
    assert.deepEqual(inputs(), empty);
    for (const [name, field, index, value] of [
        ["global", "keysMs", 0, 30], ["point", "keysMs", 1, 30], ["dock", "keysMs", 2, 30],
        ["beacon", "dockBytes", 1, 51], ["charge", "dockBytes", 2, 3],
        ["bumper-left", "bumper", 0], ["bumper", "bumper", 1],
        ["drop-left", "drop", 0], ["drop", "drop", 1],
        ["cliff", "cliff", 0], ["cliff-left-front", "cliff", 1],
        ["cliff-right-front", "cliff", 2], ["cliff-right", "cliff", 3]
    ]) {
        const sample = structuredClone(empty);
        sample[field][index] = value ?? true;
        event(name);
        await until(() => inputs()?.[field][index] === sample[field][index], "missing " + name);
        assert.deepEqual(inputs(), sample);
        assert.equal(status().idle, true);
    }
    event("telemetry-off");
    await until(() => status()?.telemetryFresh === false, "no telemetry expiry");
    assert.equal(inputs(), undefined);
    event("clear");
    await until(() => inputs()?.cliff[3] === false, "no fresh sample");
    assert.deepEqual(inputs(), empty);
    const history = status().contactHistory;
    assert.equal(history.bumper.length, 2);
    assert.equal(history.drop.length, 2);
    assert.equal(history.cliff.length, 4);
    for (const channel of [...history.bumper, ...history.drop, ...history.cliff]) {
        assert.equal(channel.count, 1);
        assert.ok(channel.ageMs > 0);
    }
    const hw = chassis();
    assert.equal(hw.lidar, false);
    assert.equal(hw.motionCount, 0);
    assert.equal(hw.poweredToolWrites, 0);
});

test("a local mission continues without Valetudo and reconnects with current state", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 20000
}, async t => {
    const {robot, controller, basic, until, chassis} = await startPair(t, false, true, true);
    const attribute = attributeClass => robot.state.getFirstMatchingAttribute({attributeClass: attributeClass});
    const state = () => attribute("StatusStateAttribute");
    await basic.start();
    await until(() => state()?.value === "cleaning" && chassis().poweredToolWrites > 0, "no cleaning");
    await controller.close();
    assert.equal(state().error.vendorErrorCode, "OPEN_ROBOT_UNAVAILABLE");
    assert.equal(attribute("BatteryStateAttribute"), null);
    assert.equal(attribute("AttachmentStateAttribute"), null);
    const before = chassis();
    await delay(800);
    const after = chassis();
    assert.ok(after.motionCount > before.motionCount);
    assert.ok(after.poweredToolWrites > before.poweredToolWrites);
    await controller.connect();
    await until(() => state()?.value === "cleaning" && attribute("AttachmentStateAttribute")?.attached, "no current job");
    await basic.pause();
    await until(() => state()?.flag === "resumable" && state().value === "paused", "no resumable status");
    await basic.stop();
    await until(() => state()?.value === "idle", "no stop after reconnect");
    assert.deepEqual(chassis().tools, [0, 0, 0]);
});

test("a blocked bumper escape reports rear clearance and remains paused after release", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 16000
}, async t => {
    const {robot, basic, status, until, event, chassis} = await startPair(t, false, true, true);
    await basic.start();
    await until(() => status()?.frontFresh && chassis().poweredToolWrites > 0, "cleaning never started");
    // Introduce the rear obstacle on impact. Pre-impact scans are clear.
    event("bumper-blocked");
    await until(() => status()?.routeFault === "rearBlocked", "no rear clearance fault");
    assert.equal(status().mission.paused, true);
    const fault = robot.state.getFirstMatchingAttribute({attributeClass: "StatusStateAttribute"});
    assert.equal(fault.error.vendorErrorCode, "OPEN_ROBOT_REAR_BLOCKED");
    const halted = chassis();
    assert.deepEqual(halted.velocity, [0, 0]);
    assert.deepEqual(halted.tools, [0, 0, 0]);
    event("clear");
    await until(() => status()?.bumper === false && status()?.frontFresh, "no fresh release");
    assert.equal(chassis().motionCount, halted.motionCount);
    assert.equal(status().routeFault, "rearBlocked");
    const timing = status().timing;
    assert.equal(timing.matchTime.n, timing.scanAge.n);
    assert.ok(timing.matchExpired <= timing.matchTime.n);
    for (const metric of [timing.scanLock, timing.matchTime, timing.scanAge, timing.controlWait, timing.controlInterval]) {
        assert.ok(metric.n > 0 && metric.p95Us <= metric.maxUs);
    }
    await basic.stop();
    await until(() => status()?.idle && !status()?.routeFault, "stop did not clear the fault");
});

test("a lift cancels cleaning and requires explicit floor recovery after landing", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 18000
}, async t => {
    const {robot, basic, status, until, event, chassis, controller} = await startPair(t, false, true, true);
    await basic.start();
    await until(() => status()?.mission?.kind === "clean" && chassis().tools.every(Boolean), "did not clean");
    event("lift");
    await until(() => status()?.liftDetected && status().hazardActive && status().idle, "missing lift status");
    const error = () => robot.state.getFirstMatchingAttribute({attributeClass: "StatusStateAttribute"}).error;
    assert.equal(error().vendorErrorCode, "OPEN_ROBOT_LIFT");
    const held = chassis();
    assert.deepEqual(held.velocity, [0, 0]);
    assert.deepEqual(held.tools, [0, 0, 0]);
    await assert.rejects(controller.submit("openRobotFloor", {action: "new", slot: 1}), {code: "ERR_RUNTIME_HAZARD"});
    await basic.stop();
    event("clear");
    await until(() => status()?.hazardActive === false && status().wheelAckPending === false, "no landing");
    assert.equal(status().recoveryRequired, true);
    assert.equal(error().vendorErrorCode, "OPEN_ROBOT_LIFT");
    assert.equal(status().timer.ticket, null);
    await assert.rejects(basic.start(), {code: "ERR_RUNTIME_MAP_UNAVAILABLE"});
    await assert.rejects(basic.home(), {code: "ERR_RUNTIME_MAP_UNAVAILABLE"});
    await robot.capabilities.MapResetCapability.reset();
    await until(() => status()?.idle && !status().localizing && !status().liftDetected, "no recovery");
    assert.equal(chassis().motionCount, held.motionCount);
    assert.equal(chassis().poweredToolWrites, held.poweredToolWrites);
    await basic.start();
    await until(() => status()?.mission?.kind === "clean" && !status().cliffOrDrop, "no manual restart");
    await basic.stop();
});

test("native drop indications block travel until cleared", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 12000
}, async t => {
    const {basic, status, event, until, robot} = await startPair(t, false, true, true);
    event("drop");
    await until(() => status()?.cliffOrDrop && status().hazardActive, "drop not detected");
    const fault = robot.state.getFirstMatchingAttribute({attributeClass: "StatusStateAttribute"});
    assert.equal(fault.value, "error");
    assert.equal(fault.error.vendorErrorCode, "OPEN_ROBOT_CLIFF_OR_DROP");
    await assert.rejects(basic.start(), {code: "ERR_RUNTIME_HAZARD"});
    await assert.rejects(basic.home(), {code: "ERR_RUNTIME_HAZARD"});
    await basic.stop();
    event("clear");
    await until(() => status()?.hazardActive === false && status().cliffOrDrop, "drop not cleared or latch released");
    assert.equal(status().idle, true);
    await basic.start();
    await until(() => status()?.cliffOrDrop === false && status().mission?.kind === "clean", "explicit start refused");
    await basic.stop();
});

test("Locate and speaker test share local playback, wait for completion and respect quiet hours", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 18000
}, async t => {
    const {robot, controller, status, until} = await startPair(t);
    const locate = robot.capabilities.LocateCapability;
    const speaker = robot.capabilities.SpeakerTestCapability;
    const dnd = robot.capabilities.DoNotDisturbCapability;
    assert.equal(status().audio.result, "idle");
    await assert.rejects(controller.submit("openRobotAudio", {file: "invalid"}), /no parameters/);
    const playing = locate.locate();
    await assert.rejects(speaker.playTestSound(), /already in use/);
    await playing;
    const first = status().audio;
    assert.equal(first.result, "simulated");
    await speaker.playTestSound();
    assert.equal(status().audio.result, "simulated");
    assert.notEqual(status().audio.requestId, first.requestId);
    const time = minute => ({hour: Math.floor(minute / 60) % 24, minute: minute % 60});
    const now = status().settings.localMinute;
    await dnd.setDndConfiguration({enabled: true, start: time(now + 1430), end: time(now + 10)});
    await until(() => status()?.settings?.quietActive, "quiet hours inactive");
    await assert.rejects(locate.locate(), /muted during quiet hours/);
    assert.equal(status().audio.result, "muted");
    await assert.rejects(speaker.playTestSound(), /muted during quiet hours/);
    await controller.close();
    await assert.rejects(locate.locate(), /unavailable/);
});

test("Valetudo confirms native quiet hours and fan settings with local storage", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 18000
}, async t => {
    const {robot, status, until} = await startPair(t, true);
    const dnd = robot.capabilities.DoNotDisturbCapability;
    const settings = () => status()?.settings;
    const midnight = {hour: 0, minute: 0};
    const end = {hour: 9, minute: 30};
    await dnd.setDndConfiguration({enabled: true, start: midnight, end: end});
    const confirmed = await dnd.getDndConfiguration();
    assert.equal(confirmed.enabled, true);
    assert.deepEqual(confirmed.start, midnight);
    assert.deepEqual(confirmed.end, end);
    await until(() => settings()?.quietEnabled && settings().storage === "saved", "quiet hours not saved");
    const report = settings();
    assert.ok(Number.isInteger(report.localMinute));
    assert.equal(report.quietActive, report.localMinute < 570);
    await robot.capabilities.FanSpeedControlCapability.selectPreset("low");
    await until(() => settings()?.fan === "low" && settings().controllerFan === "low" &&
        settings().storage === "saved", "fan setting not applied and saved");
    await dnd.setDndConfiguration({enabled: false, start: {hour: 22, minute: 0}, end: midnight});
    await until(() => settings()?.quietEnabled === false && !settings().quietActive &&
        settings().storage === "saved", "quiet hours still enabled");
});

test("Wyze wheel feedback distinguishes blocked wheels and lost localization", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 18000
}, async t => {
    const {robot, basic, status, until, event, mode, controller} = await startPair(t);
    assert.deepEqual(status().currentsMa, [0, 0, 0, 0, 0]);
    // Hold the short pre-ack report deterministically at the command boundary.
    const snapshot = controller.openRobotSnapshot.bind(controller);
    const pending = t.mock.method(controller, "openRobotSnapshot", () => ({...snapshot(), wheelAckPending: true}));
    await assert.rejects(basic.start(), {code: "ERR_RUNTIME_HAZARD"});
    await assert.rejects(basic.home(), {code: "ERR_RUNTIME_HAZARD"});
    await basic.stop();
    pending.mock.restore();
    event("jam-right");
    await robot.capabilities.MappingPassCapability.startMapping();
    await until(() => status()?.wheelFault === "right" && status().mission.paused, "missing wheel alert");
    event("clear");
    await until(() => status()?.wheelAckPending === false && status().wheelFault === "right" &&
        status().mission.paused, "wheel alarm acknowledgement did not preserve the pause");
    await basic.stop();
    await mode(0);
    await until(() => status()?.idle && !status().wheelFault, "wheel fault did not clear");
    event("jump");
    await until(() => status()?.wheelFault === "discontinuity" && status().recoveryRequired, "missing counter alert");
    await assert.rejects(basic.start(), {code: "ERR_RUNTIME_MAP_UNAVAILABLE"});
    await assert.rejects(basic.home(), {code: "ERR_RUNTIME_MAP_UNAVAILABLE"});
    await until(() => status()?.wheelAckPending === false && status().telemetryFresh, "no fresh wheel baseline");
    await robot.capabilities.MapResetCapability.reset();
    await until(() => status()?.idle && !status().wheelFault && !status().localizing, "map reset did not recover");
});

test("Wyze bin removal blocks commands and reinstating the bin leaves cleaning paused", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 15000
}, async t => {
    const {robot, basic, status, until, event, mode} = await startPair(t, false, true, true);
    const Attachments = require("../../../lib/mqtt/status/AttachmentStateMqttHandle");
    const State = require("../../../lib/mqtt/status/StatusStateMqttHandle");
    const sink = {post: async () => {}};
    const options = {robot: robot, parent: {getBaseTopic: () => "robot"},
        controller: {withHass: () => {}, hassAnchorProvider: {getTopicReference: () => sink, getAnchor: () => sink}}};
    const properties = [...new Attachments(options).children, ...new State(options).children];
    const read = name => properties.find(p => p.topicName === name).getHomie();
    assert.equal(await read("dustbin"), "true");
    assert.equal(status().dustbinInstalled, true);
    await basic.start();
    await until(() => status()?.mission?.kind === "clean", "no active job");
    event("bin-out");
    await until(() => status()?.dustbinInstalled === false && status().mission.paused, "bin removal did not pause");
    assert.equal(await read("dustbin"), "false");
    assert.equal(await read("status"), "error");
    assert.equal(JSON.parse(await read("error")).subsystem, "attachments");
    assert.equal(await read("error_description"), "Dustbin missing");
    await assert.rejects(basic.start(), {code: "ERR_RUNTIME_DUSTBIN"});
    await assert.rejects(basic.home(), {code: "ERR_RUNTIME_DUSTBIN"});
    await assert.rejects(robot.capabilities.MappingPassCapability.startMapping(), {code: "ERR_RUNTIME_DUSTBIN"});
    event("clear");
    await until(() => status()?.dustbinInstalled === true, "dustbin refit missing");
    assert.equal(await read("dustbin"), "true");
    assert.equal(status().mission.paused, true);
    await basic.stop();
    await mode(0);
});

test("Wyze low battery blocks new jobs and still allows return and stop", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 15000
}, async t => {
    const {robot, basic, status, until, event, mode} = await startPair(t);
    assert.deepEqual(status().battery, {level: "normal", volts: 15.8});
    event("low");
    await until(() => status()?.battery?.level === "reserve", "no battery reserve report");
    assert.equal(status().idle, true);
    await assert.rejects(basic.start(), {code: "ERR_RUNTIME_BATTERY"});
    await assert.rejects(robot.capabilities.MappingPassCapability.startMapping(), {code: "ERR_RUNTIME_BATTERY"});
    await basic.home();
    await mode(5);
    await basic.pause();
    await mode(4);
    await until(() => status()?.mission?.paused, "return not paused");
    await basic.start();
    await mode(5);
    event("critical");
    await until(() => status()?.battery?.level === "blocked", "no critical voltage report");
    await assert.rejects(basic.home(), {code: "ERR_RUNTIME_BATTERY"});
    await basic.stop();
    await mode(0);
});

test("All five named floors retain native feedback and history on the matching Wyze pair", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 30000
}, async t => {
    const {basic, robot, controller, status, until} = await startPair(t, true, true, true);
    for (let count = 1; count <= 5; count++) {
        await basic.start();
        await until(() => status()?.mission?.kind === "clean" && status().mission.toolSeconds >= 1, "no tool activity");
        await basic.stop();
        await until(() => status()?.idle && status().statistics?.count === count, "missing history");
    }
    for (let slot = 1; slot <= 5; slot++) {
        // Names are limited by UTF-8 size. The JSON wire representation can be longer.
        const name = slot + '"'.repeat(127);
        const saved = await controller.submit("openRobotFloor", {action: "save", slot: slot, name: name});
        assert.equal(saved.slots[slot], name);
        assert.ok(saved.space.sizes[slot] > 0 && saved.space.availableBytes > 0);
        assert.deepEqual(saved.space.unreadable, []);
    }
    assert.equal((await robot.capabilities.MapSnapshotCapability.getSnapshots()).length, 5);
    const report = status();
    assert.ok(report.timer.ticket && report.telemetryFresh);
    assert.ok(report.inputs?.feedback && report.timing && report.settings && report.maintenance);
    assert.equal(report.statistics.recent.length, 5);
    assert.equal(report.statistics.recent[0].outcome, "stopped");
    await robot.capabilities.FanSpeedControlCapability.selectPreset("low");
    await until(() => status()?.settings?.controllerFan === "low", "missing settings feedback");
});

test("Valetudo sees contact release and automatic reseating on the simulated dock before Go To", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 85000
}, async t => {
    const {basic, robot, event, status, until, controller, chassis} = await startPair(t, true, true, true);
    const attribute = name => robot.state.getFirstMatchingAttribute({attributeClass: name});
    const seated = () => status()?.dock?.contact && status()?.idle &&
        attribute("StatusStateAttribute")?.value === "docked" &&
        attribute("BatteryStateAttribute")?.flag === "charging";
    event("station");
    await until(seated, "missing initial seated state");
    event("preseat");
    await until(() => status()?.dock?.contact === false && attribute("StatusStateAttribute")?.value === "idle",
        "transient charging signal treated as seated");
    assert.equal(attribute("BatteryStateAttribute").flag, "none");
    event("clear");
    await until(seated, "contact did not recover");
    await until(() => status()?.localization?.dockObserved, "station pose not observed");
    await basic.start();
    await until(() => status()?.dock?.stage === "depart" && status().odom[0] > 0.07 &&
        !status().dock.contact, "missing departure");
    await basic.stop();
    await until(() => status()?.idle && attribute("StatusStateAttribute")?.value === "idle", "missing stop");
    assert.equal(attribute("BatteryStateAttribute").flag, "none");
    const result = await controller.submit("openRobotFloor", {action: "save", slot: 1, name: "Station"});
    assert.deepEqual(result.dockSlots, [1]);
    await basic.home();
    await until(() => status()?.dock?.stage === "approach", "missing approach", 30000);
    await until(seated, "missing automatic reseating", 30000);
    const before = chassis();
    const [floor] = await robot.capabilities.MapSnapshotCapability.getSnapshots();
    event("lidar-off");
    await robot.capabilities.MapSnapshotCapability.restoreSnapshot(floor);
    await until(() => status()?.localization?.seed === "waiting", "no wait for live scans");
    assert.equal(status().timer.ticket, null);
    event("clear");
    await until(() => status()?.localization?.seed === "dock" && status().localization.matched > 0, "missing station match");
    await until(() => status()?.localizing === false && status().timer.ticket, "no location after reseating");
    assert.ok(Math.abs(status().pose[0]) < 0.05);
    assert.equal(chassis().motionCount, before.motionCount);
    assert.equal(chassis().poweredToolWrites, before.poweredToolWrites);
    assert.equal(status().statistics.count, 0);
    assert.equal(status().motionFault, false);

    const ready = () => status()?.navigation?.dockStart && status()?.timer?.ticket && status()?.idle;
    await until(ready, "missing docked point capability");
    const go = () => {
        const grid = controller.activeDisplayGrid(true).grid;
        return robot.capabilities.GoToLocationCapability.goTo({coordinates: {
            x: Math.round(100 * (0.75 - grid.minX)), y: grid.heightCm - 1 + Math.round(100 * grid.minY)
        }});
    };
    assert.equal(event("charge-blocked").event, "charge-blocked");
    await go();
    await until(() => status()?.dock?.stage === "blocked" && status()?.motionFault, "missed front obstacle");
    assert.equal(chassis().motionCount, before.motionCount);
    assert.equal(chassis().poweredToolWrites, before.poweredToolWrites);
    event("clear");
    await assert.rejects(controller.submit("openRobotResumeGoTo"));
    assert.equal(chassis().motionCount, before.motionCount);
    await basic.stop();
    await until(seated, "Go To did not cancel");
    // Restore the pre-obstruction snapshot before testing the open corridor.
    await robot.capabilities.MapSnapshotCapability.restoreSnapshot(floor);
    await until(ready, "no dock start after restoring the unobstructed map");
    await go();
    await until(() => status()?.mission?.kind === "goto" && status().dock.stage === "depart" &&
        !status().dock.contact && status().odom[0] > 0.06, "Go To failed to leave the seat");
    await until(() => status()?.mission?.kind === "goto" && status().dock.stage === "idle" &&
        status().odom[0] > 0.16, "Go To failed to finish departure");
    await until(() => status()?.idle && status().navigation?.outcome === "arrived", "Go To failed to arrive", 12000);
    assert.ok(Math.abs(status().pose[0] - 0.75) < 0.12);
    assert.equal(chassis().poweredToolWrites, before.poweredToolWrites);
    assert.equal(status().statistics.count, 0);
    assert.equal(status().motionFault, false);
});

test("Valetudo drives the isolated pair through cleaning, pause, return and exploration", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 35000
}, async t => {
    const {basic, robot, controller, mode, status, until} = await startPair(t);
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

test("Native mapping reports observed floor and stops after inspecting an open room", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 15000
}, async t => {
    const {robot, status, mode, until, chassis} = await startPair(t, false, true, true);
    await robot.capabilities.MappingPassCapability.startMapping();
    await mode(45);
    await until(() => status()?.exploration?.stage === "travel", "missing initial mapping move");
    assert.ok(status().exploration.floorCm2 > 100000);
    await mode(0);
    await until(() => status()?.idle, "mapping did not finish");
    assert.equal(status().exploration, undefined);
    assert.equal(status().statistics.count, 0);
    const stopped = chassis();
    assert.equal(stopped.poweredToolWrites, 0);
    assert.ok(stopped.motionCount > 0);
    assert.deepEqual(stopped.velocity, [0, 0]);
});

test("native consumable reset requires confirmation for the selected part and reports storage failures", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 14000
}, async t => {
    const {robot, controller, dir, status, until, chassis} = await startPair(t, true, false, true);
    const cap = robot.capabilities.ConsumableMonitoringCapability;
    const [main, side, filter] = await cap.getConsumables();
    const file = join(dir, "state", "consumables-v1.json");
    assert.equal(status().maintenance.storage, "saved");
    assert.equal(fs.existsSync(file), false);
    const first = cap.resetConsumable(main.type, main.subType);
    await assert.rejects(cap.resetConsumable(side.type, side.subType), {code: "ERR_RUNTIME_BUSY"});
    await first;
    assert.equal(JSON.parse(fs.readFileSync(file)).main_brush.secs, 0);
    assert.equal(status().maintenance.result, "saved");
    assert.equal(status().maintenance.part, 1);
    const id = status().maintenance.requestId;
    // A directory cannot be replaced by the regular staging file.
    fs.renameSync(file, file + ".original");
    fs.mkdirSync(file);
    await assert.rejects(cap.resetConsumable(filter.type, filter.subType), {code: "ERR_RUNTIME_STORAGE"});
    await until(() => status()?.maintenance?.storage === "error", "missing storage failure");
    assert.notEqual(status().maintenance.requestId, id);
    assert.equal(status().maintenance.part, 3);
    assert.equal(status().maintenance.result, "error");
    await assert.rejects(controller.submit("resetConsumable", {part: "side_brush"}), {code: "ERR_RUNTIME_STORAGE"});
    assert.equal(chassis().motionCount, 0);
    fs.rmdirSync(file);
});

test("native consumable reset can confirm a session-only counter", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 8000
}, async t => {
    const {controller, status} = await startPair(t, false, false, true);
    const ack = await controller.submit("resetConsumable", {part: "side_brush"});
    assert.equal(ack.result, "memory");
    assert.equal(ack.storage, "memory");
    assert.equal(ack.part, 2);
    assert.deepEqual(status().maintenance, ack);
});

test("Wyze Carpet Mode follows the confirmed floor and changes the simulated blower", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 30000
}, async t => {
    const {basic, robot, controller, chassis, status, until} = await startPair(t, true, true, true);
    const caps = robot.capabilities;
    await until(() => status()?.carpet?.enabled === false, "no native carpet report");
    await caps.MappingPassCapability.startMapping();
    await until(() => status()?.scans >= 6 && robot.state.map.layers.some(l => l.type === "segment"), "no map");
    await basic.stop();
    await until(() => status()?.idle, "not idle");
    const [room] = await caps.MapSegmentationCapability.getSegments();
    await caps.MapSegmentRenameCapability.renameSegment(room, "Study");
    await until(() => robot.state.map.layers.some(l => l.metaData?.name === "Study"), "missing room");
    const floor = params => controller.submit("openRobotFloor", params);
    const save = {action: "save", slot: 1, name: "Main"};
    assert.equal((await floor(save)).result, "ok");
    const selection = {action: "carpet", slot: 1, floorId: status().timer.floorId, rooms: [Number(room.id)]};
    await assert.rejects(floor({...selection, rooms: [10, 10]}), /Invalid floor/);
    await assert.rejects(floor({...selection, rooms: [59]}), /room layout/);
    await assert.rejects(floor({...selection, slot: 2}), /room layout/);
    assert.equal((await floor(selection)).result, "ok");
    assert.deepEqual(status().carpet.rooms, selection.rooms);
    await caps.CarpetModeControlCapability.enable();
    await until(() => status()?.carpet?.enabled === true, "no fan policy");
    assert.deepEqual(chassis().tools, [0, 0, 0]);
    assert.equal((await floor({action: "new", slot: 1})).result, "ok");
    assert.deepEqual(status().carpet.rooms, []);
    assert.equal((await floor({action: "restore", slot: 1})).result, "ok");
    await until(() => status()?.timer?.ticket && status()?.carpet?.rooms[0] === Number(room.id), "selection not restored");
    await basic.start();
    await until(() => status()?.carpet?.boostRoom === Number(room.id) &&
        status().inputs?.feedback?.toolBytes[1] === 165 && chassis().tools[0] === 1650, "no boost");
    await assert.rejects(floor(selection), /room layout/);
    await caps.CarpetModeControlCapability.disable();
    await until(() => status()?.carpet?.enabled === false && chassis().tools[0] === 1155, "no return to preset");
    await basic.stop();
    await until(() => status()?.idle, "not idle");
    assert.equal((await floor({...selection, rooms: []})).result, "ok");
    assert.deepEqual(status().carpet.rooms, []);
    assert.equal((await floor(selection)).result, "ok");
    assert.equal((await floor(save)).result, "ok");
    assert.deepEqual(status().carpet.rooms, []);
    await assert.rejects(floor(selection), /room layout/);
});

test("Wyze map edits survive restore and targeted missions resume on the isolated pair", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 35000
}, async t => {
    const {basic, robot, controller, mode, status, until} = await startPair(t);
    await robot.capabilities.MappingPassCapability.startMapping();
    await mode(45);
    await until(() => status()?.scans >= 5 && robot.state.map.pixelSize === 2.5, "no map");
    await basic.stop();
    await mode(0);
    const segments = () => robot.state.map.layers.filter(l => l.type === "segment").map(l => l.metaData);

    const caps = robot.capabilities;
    const [room] = await caps.MapSegmentationCapability.getSegments();
    const edit = caps.MapSegmentEditCapability;
    const restrictions = caps.CombinedVirtualRestrictionsCapability;
    await caps.MapSegmentRenameCapability.renameSegment(room, "Den");
    await until(() => segments().some(s => s.name === "Den"), "missing room name");
    // A partially observed room can already have several automatic segments.
    const original = new Set(segments().map(s => s.segmentId));
    const matchesSegments = expected => {
        const ids = segments().map(s => s.segmentId);
        return ids.length === expected.size && [...expected].every(id => ids.includes(id));
    };
    const merged = () => matchesSegments(original);
    await edit.splitSegment(room, {x: 225, y: 5}, {x: 225, y: 350});
    await until(() => segments().length === original.size + 1, "missing split");
    const split = segments().find(s => !original.has(s.segmentId));
    assert.ok(split, "no new segment ID");
    const afterSplit = new Set([...original, split.segmentId]);
    assert.ok(matchesSegments(afterSplit));
    const box = (x, y, w, h) => ({
        points: {pA: {x: x, y: y}, pB: {x: x + w, y: y}, pC: {x: x + w, y: y + h}, pD: {x: x, y: y + h}}
    });
    const polygon = box(45, 60, 40, 40);
    const line = {points: {pA: {x: 100, y: 55}, pB: {x: 100, y: 155}}};
    const points = type => robot.state.map.entities.find(e => e.type === type)?.points;
    await restrictions.setVirtualRestrictions({restrictedZones: [polygon], virtualWalls: [line]});
    await until(() => points("virtual_wall") && points("no_go_area"), "missing restrictions");
    assert.deepEqual(points("virtual_wall"), [100, 55, 100, 155]);
    assert.deepEqual(points("no_go_area"), [45, 60, 85, 60, 85, 100, 45, 100]);
    const readback = await restrictions.getVirtualRestrictions();
    assert.deepEqual(readback.virtualWalls[0].points, line.points);
    assert.deepEqual(readback.restrictedZones[0].points, polygon.points);
    const floor = params => controller.submit("openRobotFloor", params);
    assert.equal((await floor({action: "save", slot: 1, name: "Main"})).result, "ok");
    const policy = robot.getTimerPolicy();
    const shown = policy.properties().openRobot;
    assert.ok(shown.rooms.includes(Number(split.segmentId)));
    const timed = {enabled: true, action: {type: "segment_cleanup", params: {
        segment_ids: [split.segmentId, room.id], iterations: 2, custom_order: true
    }}};
    timed.metaData = policy.prepare(timed, undefined, shown.floorId);
    await edit.joinSegments(room, {id: split.segmentId});
    await until(merged, "missing merge");
    await until(() => status()?.timer?.floorId === null, "merge did not invalidate schedule");
    await assert.rejects(policy.execute(timed), /original saved floor/);
    await restrictions.setVirtualRestrictions({restrictedZones: [], virtualWalls: []});
    await until(() => !points("virtual_wall") && !points("no_go_area"), "uncleared restrictions");
    assert.equal((await floor({action: "restore", slot: 1})).result, "ok");
    await until(() => status()?.localizing === false && matchesSegments(afterSplit) && points("virtual_wall"), "missing restored map");
    assert.ok(segments().some(s => s.name === "Den"));
    assert.deepEqual(points("virtual_wall"), [100, 55, 100, 155]);
    assert.deepEqual(points("no_go_area"), [45, 60, 85, 60, 85, 100, 45, 100]);
    await until(() => status()?.timer?.ticket, "timer not ready");
    await policy.execute(timed, Date.now());
    await mode(25);
    assert.deepEqual(status().targets.job, {ordered: true, current: 1, total: 2, room: Number(split.segmentId)});
    await basic.stop();
    await mode(0);
    await caps.MapSegmentationCapability.executeSegmentAction([{id: split.segmentId}]);
    await mode(25);
    await until(() => status()?.mission?.kind === "rooms" && status().mission.cleanedCm2 > 0, "no room pass");
    assert.ok(status().mission.waypointsTotal > 0);
    await basic.pause();
    await mode(27);
    await basic.start();
    await mode(25);
    await basic.stop();
    await mode(0);
    await edit.joinSegments(room, {id: split.segmentId});
    await until(merged, "missing merge");
    await restrictions.setVirtualRestrictions({restrictedZones: [], virtualWalls: []});
    await until(() => !points("virtual_wall") && !points("no_go_area"), "uncleared restrictions");
    await caps.ZoneCleaningCapability.start({zones: [box(215, 125, 145, 115)]});
    await mode(7);
    await until(() => status()?.mission?.kind === "zones" && status().mission.cleanedCm2 > 0, "no zone pass");
    const total = status().mission.waypointsTotal;
    assert.ok(total > 0);
    await basic.pause();
    await mode(9);
    await basic.start();
    await mode(7);
    await until(() => status()?.mission?.kind === "zones" && !status().mission.paused, "zone did not resume");
    assert.equal(status().mission.waypointsTotal, total);
    await basic.stop();
    await mode(0);

    // A zone entirely inside a restriction must never become a whole-house run.
    await restrictions.setVirtualRestrictions({restrictedZones: [polygon], virtualWalls: []});
    await until(() => points("no_go_area"), "missing no-go area");
    await caps.ZoneCleaningCapability.start({zones: [polygon]});
    await until(() => status()?.routeFault === "empty", "missing empty plan diagnostic");
    assert.equal(status().mission.kind, "zones");
    assert.equal(status().mission.paused, true);
    assert.equal(status().mission.toolSeconds, 0);
    assert.equal(status().mission.waypointsTotal, 0);
    await basic.stop();
    await until(() => status()?.idle && !status().routeFault, "route fault survived stop");
});

test("ordered selections and timers require firmware support and a complete bounded request", async () => {
    const targets = require("../../../lib/robots/wyze/runtime/lib/OpenRobotTargets");
    const timer = require("../../../lib/robots/wyze/runtime/lib/OpenRobotTimer");
    const id = "a".repeat(32);
    const common = {requestId: id, ticket: "b".repeat(16), floorId: id};
    const request = {...common, bounds: [0, 0, 5, 5], selection: {kind: "rooms", ids: [17, 10]},
        options: {iterations: 2, customOrder: true}};
    assert.ok(targets.validRequest(request));
    for (const bad of [{selection: {kind: "rooms", ids: [10, 10]}}, {selection: {kind: "rooms", ids: []}},
        {bounds: [1, 2, 3]}, {ticket: ""}, {floorId: undefined}, {options: {iterations: 4, customOrder: true}},
        {options: {iterations: 2, customOrder: 1}}, {unexpected: true}]) {
        assert.equal(targets.validRequest({...request, ...bad}), false);
    }
    const area = [[1, 1], [2, 1], [2, 2], [1, 2]];
    const zones = {...request, selection: {kind: "zones", areas: [area]}};
    assert.equal(targets.validRequest(zones), false);
    zones.options.customOrder = false;
    assert.ok(targets.validRequest(zones));
    assert.equal(targets.validRequest({...zones, bounds: [0, 0, 1, 1]}), false);
    assert.equal(targets.validRequest({...zones, selection: {kind: "zones", areas: Array(21).fill(area)}}), false);

    const old = {telemetryFresh: true, timer: {...common, slot: 1, rooms: [10, 17]}};
    const sent = [];
    const policy = new timer.OpenRobotTimer(() => old, async (op, params) => {
        sent.push(params);
        return {result: "started"};
    });
    const plan = {enabled: true, action: {type: "segment_cleanup", params: {segment_ids: ["17", "10"]}}};
    plan.metaData = policy.prepare(plan, undefined, id);
    await policy.execute(plan);
    assert.deepEqual(sent, [{automatic: false, ticket: common.ticket, floorId: id, rooms: [17, 10], fan: null}]);
    plan.action.params.iterations = 2;
    assert.throws(() => policy.prepare(plan, undefined, id), /firmware/);
    await assert.rejects(policy.execute(plan), /firmware/);
    assert.equal(sent.length, 1);
});

test("two native zone passes share one history entry on a 5 cm map", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 40000
}, async t => {
    const {basic, robot, controller, status, until, chassis, mode} = await startPair(t, true, true, true);
    controller.mapDetail = "5 cm";
    await robot.capabilities.MappingPassCapability.startMapping();
    await until(() => status()?.scans >= 5 && robot.state.map.pixelSize === 5, "missing 5 cm map");
    await basic.stop();
    await until(() => status()?.idle && status().timer?.ticket, "no idle ticket");
    const grid = controller.activeDisplayGrid(true).grid;
    const point = (x, y) => ({x: Math.round(x - grid.minX * 100), y: grid.heightCm - 1 - Math.round(y - grid.minY * 100)});
    const zone = {points: {pA: point(-11, 2), pB: point(40, 2), pC: point(40, 21), pD: point(-11, 21)}};
    await robot.capabilities.ZoneCleaningCapability.start({zones: [zone], iterations: 2});
    await mode(7);
    assert.equal(status().targets.job.current, 1);
    const waitForPass = async current => {
        for (let n = 0; n < 300; n++) {
            const report = status();
            assert.equal(report.mission.paused, false, JSON.stringify(report));
            if ((report.targets.job?.current ?? null) === current) {
                return report;
            }
            await delay(60);
        }
        assert.fail("Targeted pass stalled " + JSON.stringify(status()));
    };
    const second = await waitForPass(2);
    assert.ok(second.mission.cleanedCm2 > 0);
    const firstWrites = chassis().poweredToolWrites;
    assert.ok(firstWrites > 0);
    await basic.pause();
    await mode(9);
    assert.equal(status().targets.job.current, 2);
    await basic.start();
    await mode(7);
    const done = await waitForPass(null);
    assert.equal(done.mission.kind, "return");
    const [run] = done.statistics.recent;
    assert.equal(done.statistics.recent.length, 1);
    assert.equal(run.outcome, "covered");
    assert.equal(run.kind, "zones");
    assert.ok(run.areaCm2 >= second.mission.cleanedCm2 && run.areaCm2 < 1200);
    assert.ok(chassis().poweredToolWrites > firstWrites);
    await basic.stop();
    await mode(0);
});

test("native targeted cleaning binds room order, zone passes and cancellation to the active map", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 30000
}, async t => {
    const {basic, robot, mode, status, until, chassis} = await startPair(t, false, true, true);
    const caps = robot.capabilities;
    const rooms = caps.MapSegmentationCapability;
    const zones = caps.ZoneCleaningCapability;
    const standard = () => robot.state.getFirstMatchingAttribute({attributeClass: "StatusStateAttribute"});
    await caps.MappingPassCapability.startMapping();
    await mode(45);
    await until(() => status()?.scans >= 5 && robot.state.map.pixelSize === 2.5, "no map");
    assert.equal(standard().value, "moving");
    assert.equal(standard().flag, "mapping");
    await basic.stop();
    await mode(0);
    const original = await rooms.getSegments();
    const [room] = original;
    await caps.MapSegmentEditCapability.splitSegment(room, {x: 225, y: 5}, {x: 225, y: 350});
    await until(() => robot.state.map.layers.filter(l => l.type === "segment").length === original.length + 1, "no split");
    const split = (await rooms.getSegments()).find(s => !original.some(r => r.id === s.id));
    assert.ok(split, "no new segment ID");
    const selected = [split, room];
    const options = {iterations: 3, customOrder: true};
    await assert.rejects(rooms.executeSegmentAction(selected, {...options, iterations: 4}), TypeError);
    await assert.rejects(rooms.executeSegmentAction([room, room], options), TypeError);
    const before = chassis().motionCount;
    await assert.rejects(rooms.executeSegmentAction([room, {id: "59"}], options), /refused: map/);
    assert.equal(chassis().motionCount, before);
    const ready = () => until(() => status()?.idle && status().timer?.ticket, "missing idle ticket");
    await ready();
    await rooms.executeSegmentAction(selected, options);
    await mode(25);
    assert.equal(standard().value, "cleaning");
    assert.equal(standard().flag, "segment");
    const first = {current: 1, total: 3, ordered: true, room: Number(selected[0].id)};
    assert.deepEqual(status().targets.job, first);
    await basic.pause();
    await mode(27);
    assert.deepEqual(status().targets.job, first);
    await assert.rejects(rooms.executeSegmentAction(selected.slice(1)), /idle robot/);
    await basic.start();
    await mode(25);
    assert.deepEqual(status().targets.job, first);
    await basic.stop();
    await ready();
    assert.equal(status().targets.job, null);

    const zone = {points: {pA: {x: 215, y: 125}, pB: {x: 360, y: 125},
        pC: {x: 360, y: 240}, pD: {x: 215, y: 240}}};
    await zones.start({zones: [zone], iterations: 2});
    await mode(7);
    await until(() => status().mission.cleanedCm2 > 0, "no zone pass");
    assert.equal(standard().flag, "zone");
    assert.deepEqual(status().targets.job, {current: 1, total: 2, ordered: false, room: null});
    await caps.CombinedVirtualRestrictionsCapability.setVirtualRestrictions({restrictedZones: [zone], virtualWalls: []});
    await ready();
    assert.equal(status().targets.job, null);
    await assert.rejects(zones.start({zones: [zone], iterations: 2}), /refused: map/);
    assert.equal(status().idle, true);
    assert.deepEqual(chassis().tools, [0, 0, 0]);
});

test("production Wyze factory and HTTP routes control a private simulated pair", {
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 30000
}, async t => {
    const Configuration = require("../../../lib/Configuration");
    const EventStore = require("../../../lib/ValetudoEventStore");
    const Factory = require("../../../lib/core/ValetudoRobotFactory");
    const Scheduler = require("../../../lib/scheduler/Scheduler");
    const WebServer = require("../../../lib/webserver/WebServer");
    const {dir, wyzePath, owner} = await isolatedRuntime(t, true);
    const path = join(dir, "valetudo.json");
    const model = "WyzeWVCR200SValetudoRobot";
    fs.writeFileSync(path, JSON.stringify({
        embedded: false,
        robot: {implementation: model, implementationSpecificConfig: {socketPath: wyzePath}}
    }));
    const previous = process.env.VALETUDO_CONFIG_PATH;
    let config;
    try {
        process.env.VALETUDO_CONFIG_PATH = path;
        config = new Configuration();
    } finally {
        if (previous === undefined) {
            delete process.env.VALETUDO_CONFIG_PATH;
        } else {
            process.env.VALETUDO_CONFIG_PATH = previous;
        }
    }
    assert.equal(config.get("robot").implementationSpecificConfig.socketPath, wyzePath);
    const Robot = Factory.getRobotImplementation(config);
    const options = {config: config, valetudoEventStore: new EventStore({})};
    const robot = new Robot(options);
    owner.robot = robot;
    await robot.startup();

    config.get("webserver").port = 0;
    owner.scheduler = new Scheduler({...options, robot: robot, ntpClient: {}});
    const previousBind = process.env.VALETUDO_BIND_LOCALHOST;
    let server;
    try {
        process.env.VALETUDO_BIND_LOCALHOST = "1";
        server = new WebServer({...options, robot: robot, scheduler: owner.scheduler});
    } finally {
        if (previousBind === undefined) {
            delete process.env.VALETUDO_BIND_LOCALHOST;
        } else {
            process.env.VALETUDO_BIND_LOCALHOST = previousBind;
        }
    }
    owner.webserver = server;
    await once(server.webserver, "listening");
    const address = server.webserver.address();
    assert.equal(address.address, "127.0.0.1");
    assert.ok(server.openApiSpec);
    const base = "http://127.0.0.1:" + address.port + "/api/v2/";
    const api = async (route, data, method = data ? "PUT" : "GET", expected = 200) => {
        const response = await fetch(base + route, {
            method: method,
            headers: {"Content-Type": "application/json"},
            body: data && JSON.stringify(data),
            signal: AbortSignal.timeout(9000)
        });
        const body = await response.text();
        assert.equal(response.status, expected, route + " returned " + response.status + " " + body.slice(0, 200));
        return response.headers.get("content-type")?.includes("application/json") ? JSON.parse(body) : body;
    };
    const untilStatus = async check => {
        let last;
        for (let i = 0; i < 80; i++) {
            last = await api("robot/wyze/open-robot");
            if (last?.telemetryFresh && check(last)) {
                return last;
            }
            await delay(70);
        }
        assert.fail("Expected HTTP status update, received " + JSON.stringify(last));
    };
    assert.equal((await api("robot")).implementation, model);
    const capabilities = await api("robot/capabilities");
    assert.ok(!capabilities.includes("WifiScanCapability"));
    assert.ok(!capabilities.includes("WifiConfigurationCapability"));
    for (const name of ["BasicControl", "FanSpeedControl", "MappingPass", "MapSegmentation", "ZoneCleaning",
        "CombinedVirtualRestrictions", "DoNotDisturb", "GoToLocation", "Locate", "SpeakerTest", "CurrentStatistics", "TotalStatistics", "ConsumableMonitoring", "MapReset"]) {
        assert.ok(capabilities.includes(name + "Capability"), "missing " + name);
    }
    const first = await untilStatus(s => s.idle && s.backend === "simulated" && s.telemetryFresh);
    const attr = async name => (await api("robot/state/attributes")).find(a => a.__class === name);
    assert.equal((await attr("StatusStateAttribute")).value, "idle");
    const binState = await attr("AttachmentStateAttribute");
    assert.equal(binState.type, "dustbin");
    assert.equal(binState.attached, true);
    const spot = "robot/wyze/open-robot/spot";
    await api(spot, {center: [0, 0]}, "POST", 400);
    await api(spot, {}, "POST", 409);
    assert.deepEqual(first.floors.slots, {});
    const caps = "robot/capabilities/";
    const snapshots = caps + "MapSnapshotCapability";
    assert.equal(first.targets.maxPasses, 3);
    assert.deepEqual(await api(caps + "MapSegmentationCapability/properties"),
        {iterationCount: {min: 1, max: 3}, customOrderSupport: true});
    assert.deepEqual((await api(caps + "ZoneCleaningCapability/properties")).iterationCount, {min: 1, max: 3});
    assert.ok(capabilities.includes("MapSnapshotCapability"));
    assert.deepEqual(await api(snapshots), []);
    const basic = action => api(caps + "BasicControlCapability", {action: action});
    await api(caps + "LocateCapability", {action: "locate"});
    const located = await untilStatus(s => s.audio?.result === "simulated");
    await api(caps + "SpeakerTestCapability", {action: "play_test_sound"});
    await untilStatus(s => s.audio?.result === "simulated" && s.audio.requestId !== located.audio.requestId);
    const dnd = {enabled: true, start: {hour: 0, minute: 0}, end: {hour: 7, minute: 0}};
    await api(caps + "DoNotDisturbCapability", dnd);
    const confirmed = await api(caps + "DoNotDisturbCapability");
    assert.deepEqual(confirmed.start, dnd.start);
    assert.equal(confirmed.enabled, true);
    await api(caps + "FanSpeedControlCapability/preset", {name: "low"});
    await untilStatus(s => s.settings?.controllerFan === "low" && s.settings.storage === "saved");
    await basic("start");
    await untilStatus(s => s.mission?.kind === "clean" && s.mission.cleanedCm2 > 0);
    assert.equal((await attr("StatusStateAttribute")).value, "cleaning");
    await basic("pause");
    await untilStatus(s => s.mission?.paused);
    assert.equal((await attr("StatusStateAttribute")).flag, "resumable");
    await basic("stop");
    const finished = await untilStatus(s => s.idle && s.statistics?.storage === "saved");
    const totals = caps + "TotalStatisticsCapability";
    assert.deepEqual((await api(totals + "/properties")).availableStatistics, ["time", "area", "count"]);
    const points = await api(totals);
    const count = points.find(p => p.type === "count");
    assert.equal(count.value, 1);
    assert.equal(count.metaData.openRobot.storage, "saved");
    assert.deepEqual(count.metaData.openRobot.recent, finished.statistics.recent);
    assert.equal(finished.statistics.recent[0].outcome, "stopped");
    assert.equal(points.find(p => p.type === "area").value, finished.statistics.areaCm2);
    assert.equal(points.find(p => p.type === "time").value, Math.floor(finished.statistics.toolMs / 1000));
    assert.equal((await api("robot/state/map")).pixelSize, 2.5);
    assert.equal((await api(caps + "ConsumableMonitoringCapability")).length, 3);
    const goto = caps + "GoToLocationCapability";
    await api(goto, {action: "goto", coordinates: {x: 2, y: 2}}, "PUT", 500);
    await api(goto, {action: "goto", coordinates: {x: 295, y: 179}});
    await untilStatus(s => s.mission?.kind === "goto" && s.navigation?.target);
    await basic("stop");
    const stopped = await untilStatus(s => s.idle && s.navigation?.outcome === "cancelled");
    assert.deepEqual(stopped.statistics, finished.statistics);
    assert.equal((await api(spot, {}, "POST")).result, "started");
    await untilStatus(s => s.mission?.kind === "spot" && s.spot?.center);
    await api(spot, {}, "POST", 409);
    await basic("stop");
    await untilStatus(s => s.idle && s.timer?.ticket && !s.spot.center);
    const timerProps = await api("timers/properties");
    assert.ok(timerProps.supportedActions.includes("full_cleanup"));
    assert.ok(timerProps.supportedActions.includes("segment_cleanup"));
    assert.ok(timerProps.supportedPreActions.includes("fan_speed_control"));
    const timer = {
        enabled: false, label: "Lab test", dow: [1, 2, 3], hour: 13, minute: 5,
        action: {type: "full_cleanup", params: {}},
        pre_actions: [{type: "fan_speed_control", params: {value: "medium"}}]
    };
    assert.equal(timerProps.openRobot.slot, null);
    await api("timers", {...timer, enabled: true}, "POST", 409);
    await api("timers", timer, "POST");
    const [id] = Object.keys(await api("timers"));
    assert.equal(JSON.parse(fs.readFileSync(path)).timers[id].enabled, false);
    const route = "timers/" + id;
    await api(route, {...timer, minute: 10});
    assert.equal((await api(route)).minute, 10);
    await api(route + "/action", {action: "execute_now"});
    const timed = await untilStatus(s => s.mission?.kind === "clean" && s.timer.fan === "medium");
    assert.equal(timed.settings.controllerFan, "low");
    await basic("pause");
    await untilStatus(s => s.mission?.paused);
    await assert.rejects(owner.scheduler.executeTimer(config.get("timers")[id]), /idle robot/);
    await basic("stop");
    await untilStatus(s => s.idle && s.timer.fan === null);
    await api(route, undefined, "DELETE");
    assert.deepEqual(await api("timers"), {});
    const save = await api("robot/wyze/open-robot/floors", {action: "save", slot: 1, name: "Lab"}, "POST");
    assert.equal(save.result, "ok");
    const saved = await untilStatus(s => s.floors.slots[1] === "Lab" && s.timer?.ticket);
    assert.equal(saved.timer.slot, 1);
    assert.match(saved.timer.floorId, /^[a-f0-9]{32}$/u);
    const [original] = await api(snapshots);
    assert.equal(original.id, "1-" + saved.timer.floorId);
    assert.equal(original.metaData.name, "Lab");
    await api("timers", {...timer, enabled: true}, "POST", 409);
    const floors = "robot/wyze/open-robot/floors";
    assert.deepEqual(saved.floors.startup, {slot: null, failed: false});
    const pin = {action: "pin", slot: 1, floorId: saved.timer.floorId};
    await api(floors, {...pin, floorId: "0".repeat(32)}, "POST", 409);
    assert.deepEqual((await api(floors, pin, "POST")).startup, {slot: 1, failed: false});
    await api(floors, {action: "delete", slot: 1}, "POST", 409);
    await api(floors, {action: "save", slot: 1, name: "Changed"}, "POST", 409);
    await api(floors, {action: "unpin", slot: 2}, "POST", 409);
    const unpinned = await api(floors, {action: "unpin", slot: 1}, "POST");
    assert.deepEqual(unpinned.startup, {slot: null, failed: false});
    const displayed = (await api("timers/properties")).openRobot;
    const tick = new Date(Date.now() - 10);
    await api("timers", {
        ...timer, enabled: true, metaData: {openRobot: displayed},
        dow: [tick.getUTCDay()], hour: tick.getUTCHours(), minute: tick.getUTCMinutes()
    }, "POST");
    const [bound] = Object.values(await api("timers"));
    assert.equal(bound.metaData.openRobot.floorId, saved.timer.floorId);
    owner.scheduler.nextScheduledCheckTime = tick.getTime();
    owner.scheduler.evaluateTimers();
    await untilStatus(s => s.mission?.kind === "clean");
    await basic("stop");
    await untilStatus(s => s.idle && s.timer?.ticket);
    await api("robot/wyze/open-robot/floors", {action: "save", slot: 1, name: "Lab"}, "POST");
    await untilStatus(s => s.timer?.ticket && s.timer.floorId !== saved.timer.floorId);
    await assert.rejects(owner.scheduler.executeTimer(bound), /original saved floor/);
    await api("timers/" + bound.id, bound, "PUT", 409);
    await api("timers/" + bound.id, {...bound, enabled: false});
    await api("timers/" + bound.id, undefined, "DELETE");
    const [replacement] = await api(snapshots);
    assert.notEqual(replacement.id, original.id);
    await api(snapshots, {action: "restore", id: original.id}, "PUT", 500);
    await api(floors, {action: "delete", slot: 1, expectedRevision: saved.timer.floorId}, "POST", 409);
    await api(floors, {action: "rename", slot: 1, name: "Hall", expectedRevision: replacement.id.slice(2)}, "POST");
    const [renamed] = await api(snapshots);
    assert.equal(renamed.id, replacement.id);
    assert.equal(renamed.metaData.name, "Hall");
    await api(floors, {action: "new", slot: 1}, "POST");
    await untilStatus(s => s.idle && s.timer?.floorId === null);
    await api(snapshots, {action: "restore", id: renamed.id});
    await untilStatus(s => s.idle && !s.localizing && s.timer?.floorId === renamed.id.slice(2));
    await basic("home");
    await untilStatus(s => s.mission?.kind === "return");
    await basic("stop");
    await untilStatus(s => s.idle);
});
