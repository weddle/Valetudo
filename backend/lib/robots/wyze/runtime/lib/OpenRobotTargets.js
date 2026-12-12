"use strict";

const validId = id => typeof id === "string" && /^[0-9a-f]{32}$/u.test(id);
const validRoom = id => Number.isInteger(id) && id >= 10 && id <= 59;
const validRooms = rooms => Array.isArray(rooms) && rooms.length <= 50 &&
    Array.from(rooms).every(validRoom) && rooms.length === new Set(rooms).size;

function validOptions(o, rooms, max = 3) {
    return !!o && Object.keys(o).length === 2 && Number.isInteger(o.iterations) &&
        o.iterations > 0 && o.iterations <= max && typeof o.customOrder === "boolean" && (rooms || !o.customOrder);
}

function decode(value) {
    if (value?.maxPasses !== 3 || !["idle", "started", "expired", "blocked", "invalid", "map"].includes(value.result) ||
        !(value.result === "idle" ? value.requestId === null : validId(value.requestId))) {
        return null;
    }
    const job = value.job;
    if (job !== null && (!Number.isInteger(job?.total) || !Number.isInteger(job.current) ||
        !(1 <= job.current && job.current <= job.total && job.total <= value.maxPasses) ||
        typeof job.ordered !== "boolean" || !(job.room === null || (job.ordered && validRoom(job.room))))) {
        return null;
    }
    return Object.freeze({maxPasses: value.maxPasses, requestId: value.requestId, result: value.result,
        job: job && Object.freeze({current: job.current, total: job.total, ordered: job.ordered, room: job.room})});
}

function validRequest(r) {
    const s = r?.selection;
    if (!s || Object.keys(s).length !== 2 || Object.keys(r).length !== 6 || !validId(r.requestId) ||
        typeof r.ticket !== "string" || !/^[0-9a-f]{16}$/u.test(r.ticket) ||
        !(r.floorId === null || validId(r.floorId)) || !validOptions(r.options, s.kind === "rooms") ||
        !Array.isArray(r.bounds) || r.bounds.length !== 4 ||
        !Array.from(r.bounds).every(n => Number.isFinite(n) && Math.abs(n) <= 1000)) {
        return false;
    }
    const [x0, y0, x1, y1] = r.bounds;
    if (x0 >= x1 || y0 >= y1) {
        return false;
    }
    if (s.kind === "rooms") {
        return validRooms(s.ids) && s.ids.length > 0;
    }
    return s.kind === "zones" && Array.isArray(s.areas) && s.areas.length > 0 && s.areas.length <= 20 &&
        Array.from(s.areas).every(a => Array.isArray(a) && a.length === 4 && Array.from(a).every(p =>
            Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]) &&
            x0 <= p[0] && p[0] <= x1 && y0 <= p[1] && p[1] <= y1));
}

module.exports = {decode: decode, validOptions: validOptions, validRooms: validRooms, validRequest: validRequest};
