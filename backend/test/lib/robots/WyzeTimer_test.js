"use strict";

const assert = require("node:assert/strict");
const {OpenRobotTimer, decode, validRequest} = require("../../../lib/robots/wyze/runtime/lib/OpenRobotTimer");
const {test} = require("node:test");

const slot = 1;
const floorId = "1".repeat(32);
const props = {
    ticket: "3".repeat(16), fan: null, slot: slot, floorId: floorId, rooms: [10, 12],
    result: "idle", requestId: null
};

function setup() {
    const submitted = [];
    const snapshot = {telemetryFresh: true, timer: decode(props)};
    let clock = 600000;
    const policy = new OpenRobotTimer(() => snapshot, async (operation, params) => {
        assert.equal(operation, "openRobotTimer");
        assert.ok(validRequest({...params, requestId: "a".repeat(32)}));
        submitted.push(params);
        return {result: "started"};
    }, () => clock);
    const timer = {
        enabled: true, action: {type: "segment_cleanup", params: {segment_ids: ["12"]}},
        pre_actions: [{type: "fan_speed_control", params: {value: "high"}}]
    };
    timer.metaData = policy.prepare(timer, undefined, floorId);
    return {submitted: submitted, snapshot: snapshot, policy: policy, timer: timer, advance: ms => {
        clock += ms;
    }};
}

test("Wyze timer rejects expired, future, repeated, overlapping and reversed ticks", async () => {
    const {policy, timer, submitted, advance} = setup();
    await assert.rejects(policy.execute(timer, 599999), /window/);
    await assert.rejects(policy.execute(timer, 600001), /window/);
    advance(120000);
    await assert.rejects(policy.execute(timer, 600000), /window/);
    await assert.rejects(policy.execute({...timer, enabled: false}, 720000), /window/);
    const running = policy.execute(timer, 720000);
    await assert.rejects(policy.execute(timer), /idle/);
    await running;
    assert.deepEqual(submitted, [{automatic: true, ticket: props.ticket, floorId: floorId, rooms: [12], fan: 0}]);
    advance(1000);
    await assert.rejects(policy.execute(timer, 721000), /window/);
    advance(-61000);
    await assert.rejects(policy.execute(timer, 660000), /window/);
    await policy.execute(timer);
    assert.equal(submitted[1].automatic, false);
});

test("Wyze timer never broadens malformed room selections or rebinds edited floors", async () => {
    const {policy, timer, submitted, snapshot} = setup();
    assert.throws(() => policy.prepare(timer, undefined, "f".repeat(32)), /original/);
    for (const ids of [[], ["10", "10"], ["12", "11"], [10], ["010"], ["12.0"]]) {
        const action = {type: "segment_cleanup", params: {segment_ids: ids}};
        await assert.rejects(policy.execute({...timer, action: action}));
    }
    await assert.rejects(policy.execute({...timer, pre_actions: [...timer.pre_actions, ...timer.pre_actions]}));
    await assert.rejects(policy.execute({...timer, metaData: {}}));
    snapshot.timer = decode({...props, floorId: "2".repeat(32)});
    await assert.rejects(policy.execute(timer), /original/);
    assert.throws(() => policy.prepare(timer, timer, snapshot.timer.floorId), /original/);
    snapshot.telemetryFresh = false;
    assert.equal(policy.properties().openRobot.slot, null);
    assert.deepEqual(policy.prepare({...timer, enabled: false}, timer), timer.metaData);
    await assert.rejects(policy.execute(timer), /ready/);
    assert.deepEqual(submitted, []);
});

test("Wyze timer validates native status and demands a floor for automatic requests", () => {
    for (const invalid of [{ticket: "1"}, {slot: 6}, {rooms: [10, 10]}, {fan: 3}, {floorId: null}, {result: "started"}]) {
        assert.equal(decode({...props, ...invalid}), null);
    }
    const request = {
        requestId: "a".repeat(32), ticket: props.ticket, fan: null, automatic: false, floorId: null, rooms: []
    };
    assert.equal(validRequest(request), true);
    assert.equal(validRequest({...request, automatic: true}), false);
    assert.equal(validRequest({...request, rooms: [10]}), false);
    assert.equal(validRequest({...request, unknown: 1}), false);
});
