"use strict";

const { EventEmitter } = require("node:events");
const OpenRobot = require("./OpenRobotStatus");
const Timer = require("./OpenRobotTimer");
const Targets = require("./OpenRobotTargets");
const Navigation = require("./OpenRobotNavigation");
const { Socket } = require("node:net");
const { isMaintenanceCommand } = require("../features/maintenance/commands.cjs");
const { requestMapId } = require("../features/maps/wire.cjs");
const { isCurrentPositionCommand } = require("../features/maps/current-position.cjs");
const { isNativeScheduleCommand } = require("../features/native-scheduling/index.cjs");

// Static evidence from the pinned exports: wyzeIOTserver 00060d78.c sets
// 0x5867a9b0, 00063e94.c sends 0x20 header bytes then exactly the length
// at +8, and 00063994.c checks the same magic/size on receive. RobotApp
// 0x234440–0x234458 / 0x2358f8 independently agree (wyze-native-ipc.md).
// LE32 magic (b0 a9 67 58), selector +4, payload length +8. The remaining
// bytes are did, sequence, a sender-local pointer slot, and ABI padding
// (current-map-contract.md). Ignore them on receive; send zero, not pointers.
// The stock JSON call in 000162d8.c passes strlen, excluding the trailing NUL.
const MAGIC = 0x5867a9b0;
const HEADER_BYTES = 32;
const MAX_PAYLOAD_BYTES = 4_000_000; // Pinned stock Wyze receive bound.

function failure(code, message) {
    return Object.assign(new Error(message), { code: code });
}

function boundedInt(value, maximum, name) {
    if (!Number.isInteger(value) || value < 1 || value > maximum) {
        throw new RangeError(name + " must be an integer from 1 to " + maximum);
    }
    return value;
}

function jsonObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

const COMMISSION_READS = new Set(["app_alive", "get_status", "get_current_position", "get_all_map_id",
    "get_specify_map", "get_preference", "get_consumables", "get_mute_setting"]);

function permittedCommand(message, allowNativeWrites, bookingPolicy) {
    const exact = (...keys) => Object.keys(message).length === keys.length &&
        keys.every(key => Object.hasOwn(message, key));
    if (message.cmd === "app_alive") {
        return exact("cmd");
    }
    if (message.cmd === "get_status") {
        return exact("cmd") || (exact("cmd", "openRobotStatusBytes") && message.openRobotStatusBytes === OpenRobot.NATIVE_BYTES);
    }
    if (message.cmd === "open_robot_reset") {
        return allowNativeWrites && exact("cmd", "request") && OpenRobot.validReset(message.request);
    }
    if (message.cmd === "open_robot_locate") {
        return allowNativeWrites && exact("cmd", "request") && OpenRobot.validLocate(message.request);
    }
    if (message.cmd === "open_robot_targets") {
        return allowNativeWrites && exact("cmd", "request") && Targets.validRequest(message.request) &&
            Buffer.byteLength(JSON.stringify(message)) <= 4096;
    }
    if (message.cmd === "open_robot_spot") {
        return allowNativeWrites && exact("cmd", "request") && Navigation.validSpot(message.request);
    }
    if (message.cmd === "open_robot_goto") {
        return allowNativeWrites && exact("cmd", "request") && Navigation.validRequest(message.request);
    }
    if (message.cmd === "open_robot_timer") {
        return allowNativeWrites && exact("cmd", "request") && Timer.validRequest(message.request);
    }
    if (message.cmd === "open_robot_floor") {
        return allowNativeWrites && exact("cmd", "request") && OpenRobot.validRequest(message.request);
    }
    if (message.cmd === "get_current_position") {
        return isCurrentPositionCommand(message);
    }
    if (isMaintenanceCommand(message, {allowNativeWrites: allowNativeWrites})) {
        return true;
    }
    if (message.cmd === "get_order" || message.cmd === "delete_order") {
        return allowNativeWrites && isNativeScheduleCommand(message, bookingPolicy);
    }
    // No verified active-map submission boundary for set_order in this runtime.
    if (message.cmd === "get_all_map_id") {
        return exact("cmd");
    }
    if (message.cmd === "get_specify_map") {
        return exact("cmd", "map_id") && requestMapId(message.map_id);
    }
    if (message.cmd === "get_preference") {
        return exact("cmd", "ctrltype") && [1, 5, 6].includes(message.ctrltype);
    }
    if (message.cmd === "set_preference") {
        return allowNativeWrites && exact("cmd", "ctrltype", "value") &&
            ((message.ctrltype === 1 && [0, 1, 2].includes(message.value)) ||
             (message.ctrltype === 5 && [0, 1].includes(message.value)));
    }
    if (message.cmd === "set_room_clean") {
        return allowNativeWrites && exact("cmd", "rooms_id", "value", "vacuum_mop_mode") &&
            Array.isArray(message.rooms_id) && message.rooms_id.length >= 1 && message.rooms_id.length <= 50 &&
            message.rooms_id.every(id => Number.isInteger(id) && id >= 1 && id <= 255) &&
            message.value === 1 && message.vacuum_mop_mode === 0;
    }
    if (message.cmd === "set_area_clean") {
        return allowNativeWrites && exact("cmd", "areas", "type", "value", "vacuum_mop_mode") &&
            Array.isArray(message.areas) && message.areas.length >= 1 && message.areas.length <= 20 &&
            message.type === 6 && message.value === 1 && message.vacuum_mop_mode === 0;
    }
    if (message.cmd === "set_room_name") {
        return allowNativeWrites && requestMapId(message.map_id) &&
            Number.isInteger(message.room_id) && message.room_id >= 1 && message.room_id <= 255 &&
            typeof message.room_name === "string" && message.room_name.length > 0 && message.room_name.length <= 128;
    }
    if (message.cmd === "mergeRooms") {
        return allowNativeWrites && requestMapId(message.mapId) &&
            Array.isArray(message.roomsId) && message.roomsId.length === 2 &&
            message.roomsId.every(id => Number.isInteger(id) && id >= 1 && id <= 255) &&
            message.roomsId[0] !== message.roomsId[1] && typeof message.uuid === "string";
    }
    if (message.cmd === "splitRooms") {
        return allowNativeWrites && requestMapId(message.mapId) &&
            Number.isInteger(message.roomId) && message.roomId >= 1 && message.roomId <= 255 &&
            [message.startX, message.startY, message.endX, message.endY].every(Number.isFinite) &&
            typeof message.uuid === "string";
    }
    if (message.cmd === "set_virwall") {
        return allowNativeWrites && Number.isInteger(message.VirwallCount) &&
            message.VirwallCount >= 0 && message.VirwallCount <= 20 &&
            Array.isArray(message.virwallList) && message.virwallList.length === message.VirwallCount &&
            typeof message.uuid === "string";
    }
    if (message.cmd === "save_map") {
        return allowNativeWrites && (message.is_save === 0 || message.is_save === 1) && typeof message.uuid === "string";
    }
    if (message.cmd === "set_current_map_id" || message.cmd === "delete_map") {
        return allowNativeWrites && exact("cmd", "map_id", "uuid") &&
            requestMapId(message.map_id) && typeof message.uuid === "string" && message.uuid.length > 0;
    }
    if (message.cmd !== "set_mode") {
        return false;
    }
    // Scope: global vacuum start/resume, pause, end, and return to dock.
    // See research/architecture/robotapp/local-client-contract.md §2.
    if (message.type === 0) {
        // R checks its private mode byte before looking at the action value;
        // all three values can enqueue a separate native preference save.
        return allowNativeWrites && exact("cmd", "type", "value", "vacuum_mop_mode") && message.vacuum_mop_mode === 0 &&
            (message.value === 0 || message.value === 1 || message.value === 2);
    }
    if (message.type === 6 || message.type === 7) {
        return allowNativeWrites && exact("cmd", "type", "value") &&
            (message.value === 0 || message.value === 1 || message.value === 2);
    }
    return message.type === 3 && message.value === 1 && exact("cmd", "type", "value");
}

/**
 * A single explicit AF_UNIX session. No handshake, auto-reconnect or replay.
 * frame => { selector: number, payload: Buffer } (raw payload owned by caller).
 * disconnect => optional Error, once the socket has closed; a subsequent
 * connect() starts a fresh session. error => Error for transport faults when
 * subscribed; connect()/sendJson() also reject on their own failures.
 */
class RobotAppTransport extends EventEmitter {
    #socketPath;
    #maxPayloadBytes;
    #connectTimeoutMs;
    #writeTimeoutMs;
    #allowNativeWrites;
    #readOnly;
    #bookingPolicy;
    #session = null;

    /**
     * @param {object} options
     * @param {string} [options.socketPath]
     * @param {number} [options.maxPayloadBytes]
     * @param {number} [options.connectTimeoutMs]
     * @param {number} [options.writeTimeoutMs]
     * @param {boolean} [options.allowNativeWrites]
     * @param {boolean} [options.readOnly]
     * @param {boolean} [options.allowNativeBookingEdits]
     * @param {boolean} [options.allowNativeBookingReconciliation]
     */
    constructor({ socketPath, maxPayloadBytes = MAX_PAYLOAD_BYTES,
        connectTimeoutMs = 5000, writeTimeoutMs = 5000, allowNativeWrites = false, readOnly = false,
        allowNativeBookingEdits = false, allowNativeBookingReconciliation = false } = {}) {
        super();
        // Linux sun_path has 108 bytes including the filesystem path's NUL.
        if (typeof socketPath !== "string" || socketPath.length === 0 ||
            socketPath.includes("\0") || Buffer.byteLength(socketPath) > 107) {
            throw new TypeError("An explicit Unix socket path (1–107 UTF-8 bytes) is required");
        }
        this.#socketPath = socketPath;
        this.#maxPayloadBytes = boundedInt(maxPayloadBytes, MAX_PAYLOAD_BYTES, "maxPayloadBytes");
        this.#connectTimeoutMs = boundedInt(connectTimeoutMs, 0x7fffffff, "connectTimeoutMs");
        this.#writeTimeoutMs = boundedInt(writeTimeoutMs, 0x7fffffff, "writeTimeoutMs");
        this.#readOnly = readOnly === true;
        this.#allowNativeWrites = !this.#readOnly && allowNativeWrites === true;
        this.#bookingPolicy = Object.freeze({allowNativeBookingEdits: allowNativeBookingEdits, allowNativeBookingReconciliation: allowNativeBookingReconciliation});
    }

    connect() {
        if (this.#session) {
            if (this.#session.state !== "closing") {
                return this.#session.ready;
            }
            return Promise.reject(failure("ERR_ROBOTAPP_CLOSING", "RobotApp socket is still closing"));
        }

        const socket = new Socket();
        const session = {
            socket: socket,
            state: "connecting",
            header: Buffer.alloc(HEADER_BYTES),
            headerBytes: 0,
            payload: null,
            payloadBytes: 0,
            pending: null,
            reason: undefined,
        };
        session.ready = new Promise((resolve, reject) => {
            session.resolve = resolve;
            session.reject = reject;
        });
        this.#session = session;
        session.connectTimer = setTimeout(() => {
            this.#terminate(session, failure("ETIMEDOUT", "RobotApp connect timed out"));
        }, this.#connectTimeoutMs);

        socket.once("connect", () => {
            if (session.state !== "connecting") {
                return;
            }
            clearTimeout(session.connectTimer);
            session.state = "open";
            session.resolve();
        });
        socket.on("data", (chunk) => this.#receive(session, chunk));
        socket.once("end", () => {
            this.#terminate(session, this.#truncation(session));
        });
        socket.on("error", (err) => this.#terminate(session, err));
        socket.once("close", () => {
            // Cover a close without an earlier end/error notification.
            this.#terminate(session, this.#truncation(session));
            this.#session = null;
            this.emit("disconnect", session.reason);
        });
        try {
            socket.connect({ path: this.#socketPath });
        } catch (err) {
            this.#terminate(session, err);
        }
        return session.ready;
    }

    /**
     * Resolves when locally written and drained; not a daemon ACK. Never queues another command.
     * @param {object} object
     */
    async sendJson(object) {
        const session = this.#session;
        this.#checkWritable(session);
        if (!jsonObject(object)) {
            throw new TypeError("RobotApp JSON must be an object");
        }

        const json = JSON.stringify(object);
        if (json === undefined) {
            throw new TypeError("RobotApp JSON must serialize to an object");
        }
        const length = Buffer.byteLength(json);
        if (length > this.#maxPayloadBytes) {
            throw failure("ERR_ROBOTAPP_LENGTH", "RobotApp JSON exceeds the payload limit");
        }
        // Inspect what actually goes on the wire, including toJSON() output.
        const wireObject = JSON.parse(json);
        if (!jsonObject(wireObject)) {
            throw new TypeError("RobotApp JSON must serialize to an object");
        }
        if ((this.#readOnly && !COMMISSION_READS.has(wireObject.cmd)) || !permittedCommand(wireObject, this.#allowNativeWrites, this.#bookingPolicy)) {
            throw failure("ERR_ROBOTAPP_COMMAND", "RobotApp command is outside the permitted wire forms");
        }

        // User-defined serialization may reenter close() or sendJson().
        this.#checkWritable(session);
        const packet = Buffer.alloc(HEADER_BYTES + length);
        packet.writeUInt32LE(MAGIC, 0);
        packet.writeUInt32LE(1, 4);
        packet.writeUInt32LE(length, 8);
        packet.write(json, HEADER_BYTES, length, "utf8");

        return new Promise((resolve, reject) => {
            const { socket } = session;
            let written = false;
            let drained = false;
            const complete = () => {
                if (session.pending !== pending || !written || !drained) {
                    return;
                }
                session.pending = null;
                clearTimeout(pending.timer);
                resolve();
            };
            const onDrain = () => {
                drained = true;
                complete();
            };
            const pending = {
                reject: reject,
                onDrain: onDrain,
                timer: setTimeout(() => {
                    this.#terminate(session, failure("ETIMEDOUT", "RobotApp write timed out; outcome unknown"));
                }, this.#writeTimeoutMs),
            };
            session.pending = pending;
            socket.once("drain", onDrain);
            try {
                if (socket.write(packet, (err) => {
                    if (err) {
                        this.#terminate(session, err);
                    } else {
                        written = true;
                        complete();
                    }
                })) {
                    socket.removeListener("drain", onDrain);
                    onDrain();
                }
            } catch (err) {
                this.#terminate(session, err);
            }
        });
    }

    close() {
        if (this.#session) {
            this.#terminate(this.#session);
        }
    }

    #checkWritable(session) {
        if (!session || session.state !== "open" || session.socket.destroyed) {
            throw failure("ERR_ROBOTAPP_DISCONNECTED", "RobotApp socket is not connected");
        }
        if (session.pending) {
            throw failure("ERR_ROBOTAPP_BACKPRESSURE", "A RobotApp write is already pending");
        }
    }

    #truncation(session) {
        return session.headerBytes === 0 ? undefined :
            failure("ERR_ROBOTAPP_TRUNCATED", "RobotApp socket ended inside a frame");
    }

    #terminate(session, err) {
        if (session.state === "closing") {
            return;
        }
        const previousState = session.state;
        session.state = "closing";
        session.reason = err;
        clearTimeout(session.connectTimer);
        const rejection = err ?? failure("ERR_ROBOTAPP_DISCONNECTED", "RobotApp socket disconnected");
        if (previousState === "connecting") {
            session.reject(rejection);
        }
        if (session.pending) {
            const { timer, reject, onDrain } = session.pending;
            session.pending = null;
            clearTimeout(timer);
            session.socket.removeListener("drain", onDrain);
            reject(rejection);
        }
        session.payload = null;
        session.socket.destroy();
        if (err && this.listenerCount("error") > 0) {
            this.emit("error", err);
        }
    }

    #receive(session, chunk) {
        let offset = 0;
        // Hold only one partially assembled record, not a concatenation of
        // incoming chunks. Bytes after malformed framing are never scanned.
        while (session.state === "open" && offset < chunk.length) {
            if (session.headerBytes < HEADER_BYTES) {
                const count = Math.min(HEADER_BYTES - session.headerBytes, chunk.length - offset);
                chunk.copy(session.header, session.headerBytes, offset, offset + count);
                offset += count;
                session.headerBytes += count;
                if (session.headerBytes !== HEADER_BYTES) {
                    break;
                }

                if (session.header.readUInt32LE(0) !== MAGIC) {
                    this.#terminate(session, failure("ERR_ROBOTAPP_MAGIC", "Invalid RobotApp header magic"));
                    return;
                }
                const length = session.header.readUInt32LE(8);
                if (length > this.#maxPayloadBytes) {
                    this.#terminate(session, failure("ERR_ROBOTAPP_LENGTH", "Invalid RobotApp payload length"));
                    return;
                }
                session.payload = Buffer.alloc(length);
            }

            const count = Math.min(session.payload.length - session.payloadBytes, chunk.length - offset);
            chunk.copy(session.payload, session.payloadBytes, offset, offset + count);
            offset += count;
            session.payloadBytes += count;
            if (session.payloadBytes !== session.payload.length) {
                break;
            }

            const frame = { selector: session.header.readUInt32LE(4), payload: session.payload };
            session.headerBytes = 0;
            session.payload = null;
            session.payloadBytes = 0;
            this.emit("frame", frame);
        }
    }
}

module.exports = RobotAppTransport;
module.exports.RobotAppTransport = RobotAppTransport;
