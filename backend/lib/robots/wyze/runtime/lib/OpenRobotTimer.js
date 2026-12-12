"use strict";

const presets = ["high", "medium", "low"];
const validId = id => typeof id === "string" && /^[0-9a-f]{32}$/u.test(id);
const validTicket = ticket => typeof ticket === "string" && /^[0-9a-f]{16}$/u.test(ticket);
const {validRooms, validOptions} = require("./OpenRobotTargets");

function decode(value) {
    if (!value || (value.ticket !== null && !validTicket(value.ticket)) ||
        !(value.floorId === null ? value.slot === null && value.rooms?.length === 0 :
            validId(value.floorId) && Number.isInteger(value.slot) && value.slot >= 1 && value.slot <= 5) ||
        !validRooms(value.rooms) || ![null, 0, 1, 2].includes(value.fan) ||
        !["idle", "expired", "blocked", "map", "invalid", "started"].includes(value.result) ||
        !(value.result === "idle" ? value.requestId === null : validId(value.requestId))) {
        return null;
    }
    return Object.freeze({
        ticket: value.ticket,
        floorId: value.floorId,
        slot: value.slot,
        rooms: Object.freeze(value.rooms),
        fan: value.fan === null ? null : presets[value.fan],
        requestId: value.requestId,
        result: value.result
    });
}

function validRequest(value) {
    return !!value && validId(value.requestId) && validTicket(value.ticket) &&
        (Object.hasOwn(value, "options") ?
            Object.keys(value).length === 7 && value.rooms?.length > 0 && validOptions(value.options, true) :
            Object.keys(value).length === 6) &&
        typeof value.automatic === "boolean" && validRooms(value.rooms) && [null, 0, 1, 2].includes(value.fan) &&
        (validId(value.floorId) || (!value.automatic && !value.rooms.length && value.floorId === null));
}

function selection(timer, current) {
    const {type, params} = timer.action;
    const pre = timer.pre_actions ?? [];
    if (!Array.isArray(pre) || pre.length > 1 || (pre.length && (pre[0].type !== "fan_speed_control" ||
        !presets.includes(pre[0].params?.value)))) {
        throw new Error("Choose at most one supported fan preset");
    }
    const fan = pre.length ? presets.indexOf(pre[0].params.value) : null;
    if (type === "full_cleanup") {
        return {rooms: [], fan: fan};
    }
    if (type !== "segment_cleanup" || !Array.isArray(params?.segment_ids) || !params.segment_ids.length ||
        params.segment_ids.length > 50 || !params.segment_ids.every(id => typeof id === "string" && /^[1-5][0-9]$/u.test(id))) {
        throw new Error("Select rooms for scheduled cleaning");
    }
    const options = {iterations: params.iterations ?? 1, customOrder: params.custom_order ?? false};
    const extended = options.iterations !== 1 || options.customOrder !== false;
    if (!validOptions(options, true) || (extended && !current.targets)) {
        throw new Error("The current firmware does not support the selected passes or room order");
    }
    const rooms = params.segment_ids.map(Number);
    if (!validRooms(rooms) || !rooms.every(id => current.rooms.includes(id))) {
        throw new Error("Confirm the room layout by naming a room and saving the floor before scheduling");
    }
    return {rooms: rooms, fan: fan, ...(extended ? {options: options} : {})};
}

// Valetudo remains the only clock and timer store. The firmware atomically
// checks a recent idle report and the exact checkpoint before accepting a run.
class OpenRobotTimer {
    #snapshot;
    #submit;
    #now;
    #started;
    #lastMinute = -1;
    #busy = false;

    constructor(snapshot, submit, now = Date.now) {
        this.#snapshot = snapshot;
        this.#submit = submit;
        this.#now = now;
        this.#started = now();
    }

    properties() {
        const s = this.#snapshot();
        const ready = s?.timer && s.telemetryFresh && !s.localizing && s.floors?.result !== "pending";
        return {openRobot: {
            slot: ready ? s.timer.slot : null,
            floorId: ready ? s.timer.floorId : null,
            rooms: ready ? s.timer.rooms : []
        }};
    }

    #current() {
        const status = this.#snapshot();
        if (!status?.timer || !status.telemetryFresh || status.localizing || status.floors?.result === "pending") {
            throw new Error("Wait for the robot and its floor to be ready");
        }
        return {...status.timer, targets: status.targets};
    }

    prepare(timer, previous, floorId) {
        const before = previous?.metaData?.openRobot;
        // Always allow disabling a timer, including on another floor.
        if (previous && !timer.enabled) {
            return {openRobot: before ?? {floorId: null, slot: null}};
        }
        const current = this.#current();
        const {rooms} = selection(timer, current);
        if ((timer.enabled || rooms.length) && !current.floorId) {
            throw new Error("Save or load a floor before enabling timers");
        }
        if ((floorId ?? null) !== current.floorId || (before?.floorId && before.floorId !== current.floorId)) {
            throw new Error("Load the original saved floor or create a new timer");
        }
        return {openRobot: {floorId: current.floorId, slot: current.slot}};
    }

    async execute(timer, dueAt) {
        const automatic = dueAt !== undefined;
        const binding = timer.metaData?.openRobot;
        const current = this.#current();
        if (this.#busy || !current.ticket || !binding || binding.floorId !== current.floorId ||
            binding.slot !== current.slot || (automatic && !current.floorId)) {
            throw new Error("Timer needs an idle robot and its original saved floor");
        }

        const selected = selection(timer, current);
        if (automatic) {
            const now = this.#now();
            const minute = Math.floor(dueAt / 60000);
            // The standard scheduler checks the preceding minute on its first
            // tick. Skip old catch-up work and repeated or reversed clocks.
            if (!timer.enabled || !Number.isSafeInteger(dueAt) || dueAt < this.#started ||
                dueAt > now || now - dueAt > 90000 || minute <= this.#lastMinute) {
                throw new Error("Timer outside its current scheduling window");
            }
            this.#lastMinute = minute;
        }
        this.#busy = true;
        try {
            const ack = await this.#submit("openRobotTimer", {
                automatic: automatic, ticket: current.ticket, floorId: binding.floorId, ...selected
            });
            if (ack?.result !== "started") {
                throw new Error("Robot declined the timer. Check the floor, sensors and motion state.");
            }
        } finally {
            this.#busy = false;
        }
    }
}

module.exports = {OpenRobotTimer: OpenRobotTimer, decode: decode, validRequest: validRequest};
