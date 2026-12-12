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
    for (const fields of [{version: 2}, {armed: 1}, {frontFresh: false}, {scans: -1},
        {pose: [0]}, {usageMinutes: {}}, {frontRangeM: null}]) {
        assert.equal(decode(fields), null);
    }
    assert.equal(OpenRobot.decode(Buffer.alloc(4097)), null);
    assert.equal(OpenRobot.decode(Buffer.from([0xff])), null);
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
    skip: !bin && "Set OPEN_ROBOT_BIN to the host Rust release directory", timeout: 15000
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
});
