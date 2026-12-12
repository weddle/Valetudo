"use strict";

const {createMapTransform} = require("../features/maps/geometry.cjs");

const id = s => typeof s === "string" && /^[0-9a-f]{32}$/u.test(s);
const vector = (v, size) => Array.isArray(v) && v.length === size &&
    Array.from(v).every(n => Number.isFinite(n) && Math.abs(n) <= 1000);

function decode(value) {
    if (!["idle", "started", "blocked", "route", "map", "expired"].includes(value?.result) ||
        !(value.result === "idle" ? value.requestId === null : id(value.requestId)) ||
        ![null, "arrived", "cancelled"].includes(value.outcome) ||
        !(value.target === null || (vector(value.target, 2) && value.outcome === null))) {
        return null;
    }
    return Object.freeze({
        requestId: value.requestId, result: value.result, outcome: value.outcome,
        ...(value.dockStart === true ? {dockStart: true} : {}),
        target: value.target && Object.freeze(value.target)
    });
}

function validRequest(r) {
    const a = r?.action;
    return id(r?.requestId) && Object.keys(r).length === 4 && (r.floorId === null || id(r.floorId)) &&
        typeof r.ticket === "string" && /^[0-9a-f]{16}$/u.test(r.ticket) && vector(a?.target, 2) &&
        ((a.kind === "resume" && Object.keys(a).length === 2) ||
        (["start", "depart"].includes(a.kind) && vector(a.bounds, 4) && Object.keys(a).length === 3 &&
            a.bounds[0] <= a.target[0] && a.target[0] < a.bounds[2] &&
            a.bounds[1] <= a.target[1] && a.target[1] < a.bounds[3]));
}

function start(grid, coordinates, departing = false) {
    if (!grid) {
        throw new Error("Go To requires the robot's active map");
    }
    // The HD sidecar and the 5 cm base layer share the same physical extent.
    const target = createMapTransform(grid, {flipY: true}).toNative(coordinates);
    return {
        kind: departing ? "depart" : "start",
        target: [target.x, target.y],
        bounds: [grid.minX, grid.minY, grid.maxX, grid.maxY]
    };
}

function decodeSpot(r) {
    if (!["idle", "expired", "map", "blocked", "started"].includes(r?.result) ||
        !(r.result === "idle" ? r.requestId === null : id(r.requestId)) ||
        typeof r.mapped !== "boolean" || !(r.center === null || (r.mapped && vector(r.center, 2)))) {
        return null;
    }
    return Object.freeze({requestId: r.requestId, result: r.result, mapped: r.mapped,
        center: r.center && Object.freeze(r.center)});
}

function validSpot(r) {
    return id(r?.requestId) && Object.keys(r).length === 4 && (r.floorId === null || id(r.floorId)) &&
        typeof r.ticket === "string" && /^[0-9a-f]{16}$/u.test(r.ticket) && typeof r.resume === "boolean";
}

module.exports = {decode: decode, validRequest: validRequest, start: start, decodeSpot: decodeSpot, validSpot: validSpot};
