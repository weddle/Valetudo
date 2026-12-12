const TotalStatisticsCapability = require("../../core/capabilities/TotalStatisticsCapability");
const ValetudoDataPoint = require("../../entities/core/ValetudoDataPoint");

/**
 * @extends TotalStatisticsCapability<import("./WyzeValetudoRobot")>
 */
class WyzeTotalStatisticsCapability extends TotalStatisticsCapability {
    constructor(robot, snapshot) {
        super({robot: robot});
        this.snapshot = snapshot;
    }

    getProperties() {
        const {TIME, AREA, COUNT} = ValetudoDataPoint.TYPES;
        return {availableStatistics: [TIME, AREA, COUNT]};
    }

    async getStatistics() {
        const totals = this.snapshot()?.statistics;
        if (!totals) {
            throw new Error("Local cleaning statistics unavailable");
        }
        const {storage, recent, toolMs, areaCm2, count} = totals;
        const {TIME, AREA, COUNT} = ValetudoDataPoint.TYPES;
        return [
            new ValetudoDataPoint({type: TIME, value: Math.floor(toolMs / 1000)}),
            new ValetudoDataPoint({type: AREA, value: areaCm2}),
            new ValetudoDataPoint({
                type: COUNT, value: count, metaData: {openRobot: {storage: storage, recent: recent}}
            })
        ];
    }
}

module.exports = WyzeTotalStatisticsCapability;
