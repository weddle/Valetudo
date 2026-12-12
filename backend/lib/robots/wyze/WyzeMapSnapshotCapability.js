"use strict";

const MapSnapshotCapability = require("../../core/capabilities/MapSnapshotCapability");
const ValetudoMapSnapshot = require("../../entities/core/ValetudoMapSnapshot");

/** @extends MapSnapshotCapability<import("./WyzeValetudoRobot")> */
class WyzeMapSnapshotCapability extends MapSnapshotCapability {
    constructor(robot, snapshot, submit) {
        super({robot: robot});
        this.snapshot = snapshot;
        this.submit = submit;
    }

    async getSnapshots() {
        const floors = this.snapshot()?.floors;
        if (!floors?.revisions || floors.result === "pending") {
            throw new Error("Saved floor revisions unavailable");
        }
        // An older archive may have a name and no persistent identity.
        // Keep it accessible in the existing floor editor only.
        return Object.entries(floors.revisions).map(([slot, id]) => new ValetudoMapSnapshot({
            id: slot + "-" + id,
            metaData: {name: floors.slots[slot], openRobot: {slot: Number(slot)}}
        }));
    }

    async restoreSnapshot(snapshot) {
        const status = this.snapshot();
        if (!status?.idle || !status.telemetryFresh) {
            throw new Error("Wait for an idle robot before restoring a saved floor");
        }
        const id = snapshot?.id;
        const match = typeof id === "string" && /^([1-5])-([0-9a-f]{32})$/u.exec(id);
        if (!match || status.floors?.revisions?.[match[1]] !== match[2]) {
            throw new Error("The selected snapshot is unavailable or has been replaced");
        }
        const receipt = await this.submit("openRobotFloor", {
            action: "restore", slot: Number(match[1]), expectedRevision: match[2]
        });
        if (receipt.result !== "ok") {
            throw new Error("The robot could not restore the selected floor");
        }
    }
}

module.exports = WyzeMapSnapshotCapability;
