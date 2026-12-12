'use strict';

const fs = require('node:fs');
const {createHash} = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {spawn: nodeSpawn} = require('node:child_process');
const issuedOwners = new WeakSet();
const player = Object.freeze({path: '/bin/tinyplayer', size: 4087,
    sha256: '93e0ecd59b2b2f1d152a723f7bd7370f39ff94e9906110e684607631ea71da85'});
const cue = Object.freeze({path: '/usr/share/audio/english/31sound_I_am_here.mp3', size: 15907,
    sha256: '064d281aa2396f1190693e3c1a39739fa9c73c833457c530ebfa7e73c7085a17'});
const fixedCue = Object.freeze({player, cue});
const receipt = Object.freeze({status: 'submitted', audibility: 'unverified'});
const fail = code => Object.assign(new Error(code), {code});

function identify(entry) {
    const fd = fs.openSync(entry.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const s = fs.fstatSync(fd);
        if (!s.isFile() || s.size !== entry.size) return null;
        const b = Buffer.alloc(entry.size + 1);
        let total = 0;
        while (total < b.length) {
            const count = fs.readSync(fd, b, total, b.length - total, null);
            if (count === 0) break;
            total += count;
        }
        return {size: total, sha256: createHash('sha256').update(b.subarray(0, total)).digest('hex')};
    } finally {
        fs.closeSync(fd);
    }
}

function bounded(value, min, max) {
    if (!Number.isInteger(value) || value < min || value > max) throw new RangeError('Invalid audio policy timing');
    return value;
}

// The caller attests the board's coexistence and immutable mount, and must
// obtain a synchronous owner lease on every playback. This is not an API option.
/**
 * @param {object} options
 * @param {{board: string, coexistenceVerified: boolean, immutableRoot: boolean, acquire: Function}} [options.admission]
 * @param {typeof nodeSpawn} [options.spawn]
 * @param {typeof identify} [options.identifyFile]
 * @param {() => number} [options.now]
 * @param {number} [options.lifetimeMs]
 * @param {number} [options.cooldownMs]
 * @param {number} [options.reapMs]
 */
function createFixedCueOwner({admission, spawn = nodeSpawn, identifyFile = identify,
    now = () => performance.now(), lifetimeMs = 5000, cooldownMs = 3000, reapMs = 1000} = {}) {
    const acquire = admission && typeof admission.board === 'string' && admission.board.trim() &&
        admission.coexistenceVerified === true && admission.immutableRoot === true &&
        typeof admission.acquire === 'function' ? admission.acquire.bind(admission) : null;
    if (![spawn, identifyFile, now].every(fn => typeof fn === 'function')) throw new TypeError('Invalid audio dependencies');
    bounded(lifetimeMs, 1, 5000);
    bounded(cooldownMs, 1000, 60000);
    bounded(reapMs, 1, 1000);
    let active = null;
    let nextAt = -Infinity;
    let previous = -Infinity;
    let stopped = false;
    let shutdownResult;

    const release = slot => {
        try { slot.release?.(); } catch { stopped = true; }
    };
    const finish = slot => {
        if (active !== slot) return;
        clearTimeout(slot.timer);
        clearTimeout(slot.reap);
        active = null;
        release(slot);
        slot.done(true);
    };
    const kill = slot => {
        try { slot.child.kill('SIGKILL'); } catch { /* No close receipt; keep the lease. */ }
    };
    const terminate = (slot, code) => {
        if (slot.terminating) return;
        slot.terminating = true;
        slot.reject(fail(code));
        clearTimeout(slot.timer);
        slot.reap = setTimeout(() => {
            stopped = true;
            // No close: report indeterminate termination and retain the lease.
            slot.done(false);
        }, reapMs);
        kill(slot);
    };

    async function play() {
        if (!acquire || stopped) throw fail('ERR_AUDIO_DISABLED');
        if (active) throw fail('ERR_AUDIO_BUSY');
        const time = now();
        if (!Number.isFinite(time) || time < previous) {
            stopped = true;
            throw fail('ERR_AUDIO_CLOCK');
        }
        previous = time;
        if (time < nextAt) throw fail('ERR_AUDIO_RATE');
        nextAt = time + cooldownMs; // Failed attempts also consume the budget.
        const slot = {};
        active = slot; // Concurrency policy also covers preflight.
        slot.closed = new Promise(resolve => { slot.done = resolve; });
        const submitted = new Promise((resolve, reject) => { slot.reject = reject; slot.submit = resolve; });
        try {
            slot.release = acquire();
            if (typeof slot.release !== 'function') throw fail('ERR_AUDIO_ADMISSION');
            if (stopped) throw fail('ERR_AUDIO_DISABLED');
            for (const entry of [player, cue]) {
                let match;
                try { match = identifyFile(entry); } catch { /* Identity cannot be established. */ }
                if (match?.size !== entry.size || match?.sha256 !== entry.sha256) throw fail('ERR_AUDIO_IDENTITY');
            }
            if (stopped) throw fail('ERR_AUDIO_DISABLED');
            slot.child = spawn(player.path, [cue.path], {shell: false, cwd: '/', env: {}, stdio: 'ignore', detached: false});
            slot.child.once('spawn', () => {
                if (active !== slot) return;
                if (slot.terminating) kill(slot);
                else slot.submit(receipt);
            });
            slot.child.on('error', () => {
                // An error alone does not prove child/lease closure.
                if (active === slot) terminate(slot, 'ERR_AUDIO_SPAWN');
            });
            slot.child.once('close', () => {
                slot.reject(fail('ERR_AUDIO_SPAWN'));
                finish(slot);
            });
            slot.timer = setTimeout(() => terminate(slot, 'ERR_AUDIO_TIMEOUT'), lifetimeMs);
            if (stopped) terminate(slot, 'ERR_AUDIO_DISABLED');
        } catch (e) {
            slot.reject(fail(['ERR_AUDIO_ADMISSION', 'ERR_AUDIO_IDENTITY', 'ERR_AUDIO_DISABLED'].includes(e?.code) ? e.code : 'ERR_AUDIO_SPAWN'));
            if (slot.child) terminate(slot, 'ERR_AUDIO_SPAWN');
            else finish(slot);
        }
        return submitted;
    }

    function shutdown() {
        if (shutdownResult) return shutdownResult;
        stopped = true;
        const slot = active;
        shutdownResult = slot ? slot.closed : Promise.resolve(true);
        if (slot?.child) terminate(slot, 'ERR_AUDIO_DISABLED');
        return shutdownResult;
    }
    const owner = Object.freeze({play, shutdown, get available() { return !!acquire && !stopped; }});
    issuedOwners.add(owner);
    return owner;
}

/**
 * @param {object} options
 * @param {ReturnType<typeof createFixedCueOwner>} [options.owner]
 * @param {import("../../../../../core/ValetudoRobot")} [options.robot]
 * @param {typeof import("../../../../../core/capabilities/LocateCapability")} [options.LocateCapability]
 * @param {typeof import("../../../../../core/capabilities/SpeakerTestCapability")} [options.SpeakerTestCapability]
 */
function createAudioCapabilities({owner, robot, LocateCapability, SpeakerTestCapability} = {}) {
    if (!issuedOwners.has(owner) || !owner.available) return [];
    if (typeof LocateCapability !== 'function' || typeof SpeakerTestCapability !== 'function') {
        throw new TypeError('Pinned LocateCapability and SpeakerTestCapability are required');
    }
    return [new class extends LocateCapability {
        async locate() { await owner.play(); }
    }({robot}), new class extends SpeakerTestCapability {
        async playTestSound() { await owner.play(); }
    }({robot})];
}

module.exports = {fixedCue, createFixedCueOwner, createAudioCapabilities,
    ...require('./pending-history.cjs')};
