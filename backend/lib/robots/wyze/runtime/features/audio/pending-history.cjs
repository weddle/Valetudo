'use strict';

const {decodeUtf8} = require("../../lib/StrictUtf8");

const MAX_BYTES = 64 * 1024;
const MAX_ROWS = 128;
const picked = ['start_time', 'end_time', 'clean_time', 'clean_area', 'clean_id', 'clean_type', 'clean_mode'];
const ignored = ['file_length', 'file_name', 'path_url', 'upload_count', 'first_upload_finsh'];
const bad = () => Object.assign(new Error('Invalid pending history snapshot'), {code: 'ERR_PENDING_HISTORY_INVALID'});
function uint(text, max = 0x7fffffff) {
    if (typeof text !== 'string' || !/^\d{1,10}$/.test(text) || Number(text) > max) throw bad();
    return Number(text);
}

// Intentionally narrow metadata parser; never follows paths or retains upload strings.
function parsePendingHistory(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_BYTES) throw bad();
    let text;
    try { text = decodeUtf8(bytes); } catch { throw bad(); }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) throw bad();
    const sections = new Map();
    let section;
    for (const raw of text.split(/\r?\n/)) {
        if (raw.length > 2048 || raw.includes('\r')) throw bad();
        const line = raw.trim();
        if (!line || /^[#;]/.test(line)) continue;
        const header = /^\[(history_Size|history_task_(?:0|[1-9]\d{0,2}))\]$/.exec(line);
        if (header) {
            if (sections.has(header[1]) || sections.size >= MAX_ROWS + 1) throw bad();
            section = new Map();
            sections.set(header[1], section);
            continue;
        }
        const entry = /^([a-z_]{1,32})\s*=\s*(.*)$/.exec(line);
        if (!entry || !section || section.has(entry[1])) throw bad();
        const [, key, value] = entry;
        if (section === sections.get('history_Size')) {
            if (key !== 'size') throw bad();
            section.set(key, uint(value, MAX_ROWS));
        } else if (picked.includes(key)) {
            section.set(key, uint(value, key === 'clean_id' ? 0xffffffff : 0x7fffffff));
        } else if (ignored.includes(key)) {
            section.set(key, null);
        } else throw bad();
    }
    const size = sections.get('history_Size')?.get('size');
    if (size === undefined || sections.size !== size + 1) throw bad();
    const entries = [];
    for (let i = 0; i < size; i++) {
        const row = sections.get('history_task_' + i);
        if (!row || !picked.every(key => row.has(key))) throw bad();
        const [startedAtUnixSeconds, endedAtUnixSeconds, wallDurationSeconds, wireArea, cleanId, cleanType, cleanMode] =
            picked.map(key => row.get(key));
        if (startedAtUnixSeconds === 0 || endedAtUnixSeconds - startedAtUnixSeconds !== wallDurationSeconds) throw bad();
        entries.push(Object.freeze({startedAtUnixSeconds, endedAtUnixSeconds, wallDurationSeconds,
            wireArea, cleanId, cleanType, cleanMode}));
    }
    return Object.freeze({source: 'pending-stock-history-upload', completeness: 'incomplete',
        durationSemantics: 'wall-time-not-active-cleaning', entries: Object.freeze(entries)});
}

module.exports = {parsePendingHistory};
