"use strict";

// Pinned RobotApp 0x1e0068 / 0x1e31dc; see planning/live-pose-contract.md.
const CURRENT_POSITION_COMMAND = Object.freeze({cmd: "get_current_position"});
const MAX_POSITION_BYTES = 1024;
const exactKeys = (object, keys) => object !== null && typeof object === "object" &&
    !Array.isArray(object) && Object.keys(object).length === keys.length &&
    keys.every(key => Object.hasOwn(object, key));

function isCurrentPositionCommand(message) {
    return exactKeys(message, ["cmd"]) && message.cmd === CURRENT_POSITION_COMMAND.cmd;
}

const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const coordinate = value => Number.isFinite(value) && Number.isFinite(Math.fround(value));

// null means not a position record; malformed position-shaped records throw.
// Both the solicited and unsolicited paths use the same outer JSON shape.
function parsePositionReport(report) {
    if (!Object.hasOwn(report, "current_position")) return null;
    const positions = report.current_position;
    const pose = Array.isArray(positions) ? positions[0] : undefined;
    if (!exactKeys(report, ["current_mapid", "current_position"]) ||
        !Array.isArray(positions) || positions.length !== 1 ||
        !exactKeys(pose, ["pose_id", "task_id", "is_show", "x", "y"]) ||
        !Number.isInteger(report.current_mapid) || report.current_mapid < -0x80000000 ||
        report.current_mapid > 0x7fffffff || !uint32(pose.pose_id) || !uint32(pose.task_id) ||
        !uint32(pose.is_show) || pose.is_show > 255 || !coordinate(pose.x) || !coordinate(pose.y)) {
        throw new TypeError("Invalid current-position report");
    }
    return Object.freeze({
        reportedMapId: report.current_mapid, // RobotApp cache, not a pose map-generation ID.
        poseId: pose.pose_id, taskId: pose.task_id, isShow: pose.is_show,
        x: pose.x, y: pose.y,
        validity: pose.x === 1100 && pose.y === 1100 ? "native-sentinel" : "unverified",
    });
}

module.exports = {CURRENT_POSITION_COMMAND, MAX_POSITION_BYTES, isCurrentPositionCommand, parsePositionReport};
