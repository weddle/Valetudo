'use strict';

const {buildMaintenanceCommand, isMaintenanceCommand, operations} = require('./commands.cjs');
const {createMaintenanceReports, decodeMaintenanceReport} = require('./reports.cjs');

function unavailable(message) {
    return Object.assign(new Error(message), {code: 'ERR_WYZE_MAINTENANCE_UNKNOWN'});
}
const time = minuteOfDay => ({hour: Math.floor(minuteOfDay / 60), minute: minuteOfDay % 60});
const metadata = ({session, grade, receivedAt, sourceFreshness}) => ({session, grade, receivedAt, sourceFreshness});

// Dependency injection keeps the offline codecs independent of the pinned Valetudo stage.
function createMaintenanceCapabilities({robot, submit, readSnapshot, upstream,
    quietHours = false, allowNativeWrites = false} = {}) {
    if (typeof submit !== 'function' || typeof readSnapshot !== 'function' ||
        typeof upstream?.CurrentStatisticsCapability !== 'function' || typeof upstream?.ValetudoDataPoint !== 'function') {
        throw new TypeError('Expected typed maintenance callbacks and pinned statistics classes');
    }
    const {CurrentStatisticsCapability, ValetudoDataPoint} = upstream;
    const observe = (snapshot, key) => snapshot?.session != null && snapshot[key]?.session === snapshot.session ? snapshot[key] : null;
    class Current extends CurrentStatisticsCapability {
        getProperties() { return {availableStatistics: ['time', 'area']}; }
        async getStatistics() {
            const observation = observe(readSnapshot(), 'current');
            if (!observation || observation.value.durationSeconds === undefined) return [];
            const {durationSeconds, areaCm2} = observation.value;
            return [['time', durationSeconds], ['area', areaCm2]].map(([type, value]) => new ValetudoDataPoint({
                type, value, timestamp: new Date(observation.receivedAt), metaData: {wyzeObservation: metadata(observation)}
            }));
        }
    }
    const result = [new Current({robot})];
    if (quietHours === true && allowNativeWrites === true) {
        const {DoNotDisturbCapability, ValetudoDNDConfiguration} = upstream;
        if (typeof DoNotDisturbCapability !== 'function' || typeof ValetudoDNDConfiguration !== 'function') {
            throw new TypeError('Expected pinned quiet-hours classes');
        }
        class QuietHours extends DoNotDisturbCapability {
            async getDndConfiguration() {
                const previous = readSnapshot();
                if (previous?.session == null) throw unavailable('Quiet-hours configuration is unavailable');
                // The controller resolves this read after the bounded typed observation wait,
                // not just a socket write. Do not answer with a snapshot from a new session.
                await submit('readQuietHours');
                const next = readSnapshot();
                const o = observe(next, 'quietHours');
                if (next?.session !== previous.session || !o || o === previous.quietHours) {
                    throw unavailable('No new quiet-hours configuration report');
                }
                if (o.value.allDay) throw unavailable('All-day quiet hours cannot be represented by this editor');
                return new ValetudoDNDConfiguration({enabled: o.value.enabled,
                    start: time(o.value.startMinute), end: time(o.value.endMinute),
                    metaData: {wyzeObservation: {...metadata(o), scope: 'sound-only'}}});
            }
            async setDndConfiguration({enabled, start, end} = {}) {
                const params = {enabled, start, end};
                buildMaintenanceCommand('writeQuietHours', params);
                const receipt = await submit('writeQuietHours', params);
                if (receipt?.status !== 'sent-unconfirmed') throw unavailable('No quiet-hours submission receipt');
            }
        }
        result.push(new QuietHours({robot}));
    }
    return result;
}

module.exports = {buildMaintenanceCommand, isMaintenanceCommand, operations, createMaintenanceReports,
    decodeMaintenanceReport, createMaintenanceCapabilities};
