'use strict';

const {spawn: nodeSpawn} = require('node:child_process');

const executable = '/usr/bin/amixer';
const args = Object.freeze(['-D', 'hw:audiocodec', 'sget', 'speaker volume control,0']);
const source = 'stock-alsa-speaker';
const maxBytes = 2048; // stdout + stderr combined; a single expected element fits in < 512 bytes.
const min = 0;
const max = 63;

/** @typedef {'disabled'|'busy'|'unavailable'|'read-failed'|'timeout'|'output-limit'|'unexpected-control'} UnknownReason */
/** @typedef {{status:'unknown',source:'stock-alsa-speaker',reason:UnknownReason}|{status:'observed',source:'stock-alsa-speaker',rawValue:number,min:0,max:63}} SpeakerLevel */
/** @param {UnknownReason} reason @returns {SpeakerLevel} */
const unknown = reason => ({status: 'unknown', source, reason});

/** @param {Buffer} output @returns {SpeakerLevel} */
function parseStockSpeakerLevel(output) {
    // The fixed C-locale contract is printable ASCII and LF. Do not let ASCII
    // decoding silently fold high bytes into apparently valid control text.
    if (!Buffer.isBuffer(output) || output.length > maxBytes ||
        output.some(byte => byte !== 10 && (byte < 32 || byte > 126))) return unknown('unexpected-control');
    const lines = output.toString('latin1').split('\n');
    if (lines.length !== 6 || lines[5] !== '' ||
        lines[0] !== "Simple mixer control 'speaker volume control',0" ||
        !/^  Capabilities: (?:volume|pvolume)(?: pvolume-joined)?$/.test(lines[1]) ||
        lines[2] !== '  Playback channels: Mono' ||
        lines[3] !== '  Limits: Playback 0 - 63') return unknown('unexpected-control');
    // The display percentage (and optional dB) are syntax only, not product
    // volume, profile identity, an inverse mapping, or an acoustic reading.
    const match = /^  Mono: Playback (0|[1-9][0-9]?) \[(?:0|[1-9][0-9]?|100)%\](?: \[-?[0-9]+(?:\.[0-9]+)?dB\])?$/.exec(lines[4]);
    if (!match || Number(match[1]) > max) return unknown('unexpected-control');
    return {status: 'observed', source, rawValue: Number(match[1]), min, max};
}

function createStockSpeakerLevelReader({spawn = nodeSpawn, timeoutMs = 750} = {}) {
    if (typeof spawn !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 750) {
        throw new TypeError('Invalid speaker reader dependencies');
    }
    let active;
    let disabled = false;

    /** @returns {Promise<SpeakerLevel>} */
    async function read() {
        if (disabled) return unknown('disabled');
        if (active) return unknown('busy');

        const deadline = performance.now() + timeoutMs;
        return new Promise(resolve => {
            let child;
            try {
                child = spawn(executable, [...args], {cwd: '/', env: {LANG: 'C', LC_ALL: 'C', HOME: '/dev/null'},
                    shell: false, detached: false, stdio: ['ignore', 'pipe', 'pipe']});
            } catch {
                resolve(unknown('unavailable'));
                return;
            }
            let done = false;
            let bytes = 0;
            let hasStderr = false;
            /** @type {UnknownReason} */
            let spawnFailure;
            const chunks = [];
            const timer = setTimeout(() => abort('timeout'), Math.max(1, Math.ceil(deadline - performance.now())));
            const complete = result => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                chunks.length = 0;
                resolve(result);
            };
            /** @param {UnknownReason} reason */
            function abort(reason) {
                if (done) return;
                complete(unknown(reason));
                // Resolve now, but keep the single child slot until Node sees
                // close. A slow/uninterruptible child cannot trigger replacements.
                try { child.kill('SIGKILL'); } catch { /* closure not proved */ }
                child.stdout?.destroy();
                child.stderr?.destroy();
            }
            active = abort;
            const collect = stderr => chunk => {
                if (done) return;
                bytes += chunk.length;
                if (bytes > maxBytes) return abort('output-limit');
                if (stderr) hasStderr ||= chunk.length !== 0;
                else chunks.push(chunk);
            };
            child.stdout.on('data', collect(false));
            child.stderr.on('data', collect(true));
            child.stdout.on('error', () => abort('read-failed'));
            child.stderr.on('error', () => abort('read-failed'));
            child.on('error', (/** @type {NodeJS.ErrnoException} */ err) => {
                const code = err?.code;
                spawnFailure = typeof code === 'string' && ['ENOENT', 'EACCES', 'ENOEXEC'].includes(code) ? 'unavailable' : 'read-failed';
                // Spawn failures have no PID; wait for their close (or timeout)
                // to end the slot. An error on a running child is not closure.
                if (child.pid !== undefined) abort(spawnFailure);
                else complete(unknown(spawnFailure));
            });
            child.once('close', (code, signal) => {
                active = undefined;
                if (done) return;
                if (performance.now() >= deadline) {
                    complete(unknown('timeout'));
                } else if (spawnFailure || code !== 0 || signal || hasStderr) {
                    complete(unknown(spawnFailure ?? 'read-failed'));
                } else {
                    complete(parseStockSpeakerLevel(Buffer.concat(chunks, bytes)));
                }
            });
        });
    }

    function shutdown() {
        disabled = true;
        active?.('disabled');
    }

    return Object.freeze({read, shutdown});
}

module.exports = {createStockSpeakerLevelReader, parseStockSpeakerLevel};
