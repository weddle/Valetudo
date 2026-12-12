"use strict";

const {ROOM_LIMIT, geometryKey, buildRoomStart} = require("./index");

function deny(code, message) {
    throw Object.assign(new Error(message), {code: code});
}

function requireExact(value, required, optional = []) {
    if (!value || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
        deny("ERR_CLEANING_ROOM_REQUEST", "Expected a plain room-start request");
    }
    const properties = Object.getOwnPropertyDescriptors(value);
    const invalid = key => !Object.hasOwn(properties, key) || !Object.hasOwn(properties[key], "value");
    if (required.some(invalid) || Reflect.ownKeys(properties).some(key =>
        ![...required, ...optional].includes(key) || invalid(key))) {
        deny("ERR_CLEANING_ROOM_REQUEST", "Unexpected room-start request fields");
    }
    return properties;
}

function capture(request) {
    const fields = requireExact(request, ["segmentIds", "selectedGeometry"], ["iterations", "customOrder"]);
    const ids = fields.segmentIds.value;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > ROOM_LIMIT) {
        deny("ERR_CLEANING_BOUNDS", "Invalid room list length");
    }
    const segmentIds = [];
    for (let i = 0; i < ids.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(ids, i);
        if (!descriptor || !Object.hasOwn(descriptor, "value")) {
            deny("ERR_CLEANING_BOUNDS", "Sparse or computed room ID");
        }
        segmentIds.push(descriptor.value);
    }
    const key = requireExact(fields.selectedGeometry.value, ["session", "mapId", "generation"]);
    return {options: {segmentIds: segmentIds, iterations: fields.iterations?.value, customOrder: fields.customOrder?.value},
        selection: Object.freeze({session: key.session.value, mapId: key.mapId.value, generation: key.generation.value})};
}

function evidenceTimes(context) {
    return [context.geometry.receivedAt, context.snapshot.map.receivedAt, context.snapshot.status.receivedAt];
}

// Internal, typed admission only. Trusted context comes from the owner, never the request.
// The controller must use claim under its shared command lock, establish the pending
// motion intent before the first write, and not await anything between claim and send.
// This does not provide stock-owner custody across native state/map transitions.
function createRoomStartAdmission({enableControls = false, allowNativeWrites = false} = {}) {
    let plans = new WeakMap();
    function checkPolicy() {
        if (enableControls !== true || allowNativeWrites !== true) {
            deny("ERR_CLEANING_ROOM_POLICY", "Room start requires both controls and native-write permission");
        }
    }
    return Object.freeze({
        // The owner must invalidate outstanding selections on custody loss,
        // even when a later snapshot reports the same map and generation.
        invalidate: function() {
            plans = new WeakMap();
        },
        prepare: function(request, current) {
            checkPolicy();
            const {options, selection} = capture(request);
            const context = {...current, selectedGeometry: selection};
            const command = buildRoomStart(options, context);
            const token = Object.freeze({});
            plans.set(token, {options: options, selection: selection, ids: command.rooms_id, preparedAt: context.now, maxAgeMs: context.maxAgeMs,
                evidence: evidenceTimes(context)});
            return token;
        },
        claim: function(token, current) {
            checkPolicy();
            const plan = plans.get(token);
            if (!plan) {
                deny("ERR_CLEANING_ROOM_PLAN", "Room-start plan is unknown or already spent");
            }
            plans.delete(token); // Rejection or uncertain I/O must never make this plan replayable.
            const context = {...current, selectedGeometry: plan.selection};
            if (context.now < plan.preparedAt || context.now - plan.preparedAt > Math.min(plan.maxAgeMs, context.maxAgeMs)) {
                deny("ERR_CLEANING_ROOM_PLAN", "Room-start plan expired or owner clock regressed");
            }
            const command = buildRoomStart(plan.options, context);
            if (evidenceTimes(context).some((at, index) => at < plan.evidence[index])) {
                deny("ERR_CLEANING_ROOM_PLAN", "Room-start evidence regressed after preparation");
            }
            if (command.rooms_id.some((id, index) => id !== plan.ids[index])) {
                deny("ERR_CLEANING_ROOM_PLAN", "Room mapping changed after preparation");
            }
            Object.freeze(command.rooms_id);
            return Object.freeze({geometry: geometryKey(plan.selection), command: Object.freeze(command)});
        }
    });
}

module.exports = {createRoomStartAdmission: createRoomStartAdmission};
