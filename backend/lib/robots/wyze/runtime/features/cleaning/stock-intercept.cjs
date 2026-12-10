'use strict';

const {buildRoomStart, buildZoneStart, geometryKey, sameGeometry, ZONE_LIMIT} = require('./index');

// Offline payload projection only. No socket, native header, or dispatch hook.
// Zero-fill unknown/unwritten bytes instead of reproducing heap or stack residue.
const AREA_BYTES = 0x73c;
const SLOT_BYTES = 92;
const ROOT_BYTES = 12;
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const epoch = n => Number.isSafeInteger(n) && n >= 0;
const record = (selector, payload) => ({selector, payload});

function interceptRoom(request, context) {
    const {rooms_id} = buildRoomStart(request, context);
    const payload = Buffer.alloc(68);
    payload.writeUInt32LE(1, 4);
    payload.writeUInt32LE(rooms_id.length, 12);
    rooms_id.forEach((id, i) => { payload[16 + i] = id; });
    return record(0x0a, payload);
}

function interceptZone(request, context) {
    const {areas} = buildZoneStart(request, context);
    const refresh = Buffer.alloc(12);
    refresh.writeUInt32LE(0x79ff, 0);
    refresh.writeInt32LE(-1, 4);
    const setup = Buffer.alloc(AREA_BYTES);
    setup.writeUInt32LE(1, 0);
    setup.writeUInt32LE(areas.length, 8);
    areas.forEach(({PointList}, i) => {
        const base = ROOT_BYTES + i * SLOT_BYTES;
        setup.writeUInt32LE(1, base);
        setup.writeUInt32LE(1, base + 4);
        setup.writeUInt32LE(4, base + 8);
        PointList.forEach(({PointX, PointY}, j) => {
            setup.writeFloatLE(PointX, base + 12 + j * 8);
            setup.writeFloatLE(PointY, base + 16 + j * 8);
        });
    });
    const start = Buffer.alloc(8);
    start.writeUInt32LE(1, 4);
    // This transcript describes the unsafe stock JSON fan-out; never dispatch it.
    return [record(400, refresh), record(0x1c5, setup), record(5, start)];
}

// Compare defined active fields only. E's 0x1c6 copies a processed record, not an
// unrelated raster or a promise that motion started. Unused bytes aren't evidence.
function matchesSetup(setup, observed) {
    if (!Buffer.isBuffer(observed) || observed.length !== AREA_BYTES) return false;
    const count = setup.readUInt32LE(8);
    if (count < 1 || count > ZONE_LIMIT || observed.readUInt32LE(8) !== count ||
        !observed.subarray(0, 8).equals(setup.subarray(0, 8))) return false;
    for (let i = 0; i < count; i++) {
        const base = ROOT_BYTES + i * SLOT_BYTES;
        // E can assign the area ID at slot +4 (0x34030c). Compare the other
        // slot words and the four f32 point pairs in order, not IDs or padding.
        if (observed.readUInt32LE(base) !== setup.readUInt32LE(base) ||
            !observed.subarray(base + 8, base + 44).equals(setup.subarray(base + 8, base + 44))) return false;
    }
    return true;
}

// Pure intercepted-observation check; NOT a stock-owner lease or a sender. The
// owner stamp must come from the synthetic exclusive owner, not selector-3 or a
// caller-provided JSON field. Compare both native sequence words losslessly.
function expectZoneSetup(request, context, owner) {
    if (!epoch(owner?.epoch) || !epoch(owner?.revision) || !u32(owner?.did) ||
        !u32(owner?.seqLo) || !u32(owner?.seqHi) || !epoch(owner?.deadline) || owner.deadline <= context.now) {
        throw new TypeError('Invalid intercepted setup correlation');
    }
    const setup = interceptZone(request, context)[1].payload;
    // Copy only the validated, bounded selection for later re-projection.
    const selection = {zones: request.zones.map(({points}) => ({points: Object.fromEntries(
        ['pA', 'pB', 'pC', 'pD'].map(key => [key, {x: points[key].x, y: points[key].y}]))}))};
    const geometry = geometryKey(context.geometry);
    const {epoch: ownerEpoch, revision, did, seqLo, seqHi, deadline} = owner;
    const submittedAt = context.now;
    const {maxAgeMs} = context;
    const active = state => {
        if (!(state?.exclusive === true && state.epoch === ownerEpoch && state.revision === revision &&
            sameGeometry(geometry, state.geometry) && epoch(state.now) && state.now >= submittedAt &&
            state.now - submittedAt <= maxAgeMs && state.now < deadline)) return false;
        try {
            const current = {snapshot: state.snapshot, geometry: state.geometry,
                selectedGeometry: geometry, now: state.now, maxAgeMs};
            return interceptZone(selection, current)[1].payload.equals(setup);
        } catch { return false; }
    };
    return Object.freeze({
        active,
        correlated(frame) {
            return frame?.source === 'everest-inner' && frame.selector === 0x1c6 &&
                frame.epoch === ownerEpoch && frame.revision === revision && frame.did === did &&
                frame.seqLo === seqLo && frame.seqHi === seqHi;
        },
        inWindow: (frame, state) => epoch(frame.receivedAt) && frame.receivedAt > submittedAt && frame.receivedAt <= state.now,
        payloadMatches: payload => matchesSetup(setup, payload)
    });
}

// Offline only: returns a non-dispatchable boolean, never a command or a lease.
function createZoneStartReplay(request, context, owner) {
    const expected = expectZoneSetup(request, context, owner);
    const {maxAgeMs} = context;
    let stage = 'pending';
    let acceptedAt = null;
    let lastObservationAt = context.now;
    const evidence = state => [state.geometry.receivedAt, state.snapshot.map.receivedAt, state.snapshot.status.receivedAt];
    let lastEvidence = evidence(context);
    function advance(state) {
        if (!expected.active(state) || state.now < lastObservationAt) return false;
        const receiptTimes = evidence(state);
        if (receiptTimes.some((at, index) => at < lastEvidence[index])) return false;
        lastObservationAt = state.now;
        lastEvidence = receiptTimes;
        return true;
    }
    return Object.freeze({
        // The fixture can report a disconnect or lock loss without a receipt.
        // A later apparently valid snapshot cannot restore this transaction.
        interrupt() {
            stage = 'retired';
        },
        observe(receipt, state) {
            if (stage === 'retired') return;
            if (!advance(state)) {
                stage = 'retired';
                return;
            }
            // Unrelated reports say nothing about this transaction. Conflicting
            // payloads for this exact request are terminal, even after a match.
            if (expected.correlated(receipt)) {
                if (!expected.inWindow(receipt, state) || !expected.payloadMatches(receipt.payload)) {
                    stage = 'retired';
                    return;
                }
                // Repeated observations of one setup cannot renew its lease.
                acceptedAt = Math.min(acceptedAt ?? receipt.receivedAt, receipt.receivedAt);
                stage = 'accepted';
            }
        },
        claim(state) {
            const accepted = stage === 'accepted';
            stage = 'retired';
            return accepted && advance(state) && state.now - acceptedAt <= maxAgeMs;
        }
    });
}

module.exports = {interceptRoom, interceptZone, createZoneStartReplay};
