"use strict";

const {ORIENTATION, savedGrid, worldToDisplay} = require("./saved-grid-projection.cjs");
const token = value => typeof value === "symbol";
const time = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;

// Internal, deterministic gate for ONE independently verified registration. This
// does not establish provenance or verify registration. Only trusted wiring may
// construct it after proving the exact immutable snapshot (not a map ID), applied
// SLAM generation, and a rigid transform from the accepted producer frame in metres.
// Tokens are private identity symbols: use a new one for every snapshot revision,
// generation, reconnect/reset or timeline change as applicable. Keep the producer
// capability private to the adapter for actual localization updates. Do not mint
// one for a getter, transport frame, heartbeat, or caller assertion.
//
// nowMs and capturedAtMs must share the proven monotonic timeline; notBeforeMs
// fences queued samples from before registration. maxAgeMs is an explicit policy,
// not estimated from receipt times. Read with the actual current identity and
// time at point of use, never cache the returned points. The owner must reset on
// known discontinuity and arrange expiry/redraw if a consumer retains drawings.
function createVerifiedPoseOverlay(producer, registration, maxAgeMs) {
    const {session, generation, snapshot, frame, timeline, notBeforeMs, grid, transform} = registration ?? {};
    const {angleRad, tx, ty} = transform ?? {};
    const display = grid?.orientation === ORIENTATION ? savedGrid(grid) : null;
    const identities = [producer, session, generation, snapshot, frame, timeline];
    if (!identities.every(token) || new Set(identities).size !== identities.length ||
        !time(notBeforeMs) || !time(maxAgeMs) || maxAgeMs === 0 || !display ||
        ![angleRad, tx, ty].every(Number.isFinite)) return null;

    const cos = Math.cos(angleRad), sin = Math.sin(angleRad);
    let active = true, lastNow = notBeforeMs, lastSequence = -1, lastCapture = -Infinity, pose = null;

    function reset() {
        active = false;
        pose = null;
    }

    function advance(current) {
        if (!active) return false;
        const {session: s, generation: g, snapshot: d, frame: f, timeline: t, nowMs} = current ?? {};
        if (s !== session || g !== generation || d !== snapshot || f !== frame || t !== timeline ||
            !time(nowMs) || nowMs < lastNow) {
            reset();
            return false;
        }
        lastNow = nowMs;
        return true;
    }

    function acceptProducerUpdate(capability, sample, current) {
        pose = null; // Invalid or repeated delivery hides the dot; it never extends a lease.
        if (capability !== producer || !advance(current)) return;
        if (!sample || sample.session !== session || sample.generation !== generation ||
            sample.frame !== frame || sample.timeline !== timeline) {
            reset();
            return;
        }
        const {sequence, capturedAtMs, x, y} = sample;
        if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence <= lastSequence) return;
        lastSequence = sequence;
        if (!time(capturedAtMs) || capturedAtMs < notBeforeMs || capturedAtMs > lastNow || capturedAtMs <= lastCapture) return;
        lastCapture = capturedAtMs;
        if (lastNow - capturedAtMs >= maxAgeMs || !Number.isFinite(x) || !Number.isFinite(y) || (x === 1100 && y === 1100)) return;

        const points = worldToDisplay(display, cos * x - sin * y + tx, sin * x + cos * y + ty);
        // No inferred heading. This slice has no independently proven heading convention.
        if (points) pose = {capturedAtMs, points};
    }

    function read(current) {
        if (!advance(current) || !pose) return null;
        if (lastNow - pose.capturedAtMs >= maxAgeMs) pose = null;
        return pose?.points ?? null;
    }

    return Object.freeze({acceptProducerUpdate, read, reset});
}

module.exports = {createVerifiedPoseOverlay};
