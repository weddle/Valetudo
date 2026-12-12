'use strict';

const READ = 'observation';
const NATIVE_WRITE = 'native-data-write';
const types = Object.freeze({main_brush: 1, side_brush: 2, filter: 3});
const uint = (n, max = 0xffffffff) => Number.isInteger(n) && n >= 0 && n <= max;
const exact = (o, ...keys) => !!o && typeof o === 'object' && !Array.isArray(o) &&
    Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));
function minuteOfDay(time) {
    if (!exact(time, 'hour', 'minute') || !uint(time.hour, 23) || !uint(time.minute, 59)) {
        throw new TypeError('Expected integral hours 0–23 and minutes 0–59');
    }
    return time.hour * 60 + time.minute;
}

const operations = Object.freeze({
    readConsumables: READ, readQuietHours: READ,
    resetConsumable: NATIVE_WRITE, writeQuietHours: NATIVE_WRITE,
});
function buildMaintenanceCommand(operation, params, localQuietHours = false) {
    switch (operation) {
        case 'readConsumables':
        case 'readQuietHours':
            if (params !== undefined) throw new TypeError('Read takes no parameters');
            return Object.freeze({cmd: operation === 'readConsumables' ? 'get_consumables' : 'get_mute_setting'});
        case 'resetConsumable':
            if (!exact(params, 'part') || typeof params.part !== 'string' || !Object.hasOwn(types, params.part)) {
                throw new TypeError('Expected a supported vacuum consumable');
            }
            return Object.freeze({cmd: 'set_consumables', resetType: types[params.part]});
        case 'writeQuietHours': {
            if (exact(params, 'enabled', 'allDay') && typeof params.enabled === 'boolean' && params.allDay === true) {
                return Object.freeze({cmd: 'set_mute_setting', mute: Number(params.enabled),
                    start_time: 0, end_time: 1440, mute_type: 1});
            }
            if (!exact(params, 'enabled', 'start', 'end') || typeof params.enabled !== 'boolean') {
                throw new TypeError('Expected enabled, start and end');
            }
            const start = minuteOfDay(params.start);
            const end = minuteOfDay(params.end);
            const midnight = start === 0 || end === 0;
            if (start === end) throw new RangeError('Quiet-hours endpoints must be distinct');
            // Stock silently substitutes 23:00–09:00 for a midnight endpoint.
            if (midnight && !localQuietHours) throw new RangeError('Stock quiet hours cannot start or end at midnight');
            return Object.freeze({cmd: midnight ? 'open_robot_quiet' : 'set_mute_setting', mute: Number(params.enabled),
                start_time: start, end_time: end, mute_type: 0});
        }
        default: throw new TypeError('Unsupported maintenance operation');
    }
}

function isMaintenanceCommand(message, {allowNativeWrites = false} = {}) {
    if (!message || typeof message !== 'object') return false;
    switch (message.cmd) {
        case 'get_consumables':
        case 'get_mute_setting': return exact(message, 'cmd');
        case 'set_consumables': return allowNativeWrites === true && exact(message, 'cmd', 'resetType') &&
            [1, 2, 3].includes(message.resetType);
        case 'open_robot_quiet': return allowNativeWrites === true &&
            exact(message, 'cmd', 'mute', 'start_time', 'end_time', 'mute_type') &&
            uint(message.mute, 1) && message.mute_type === 0 && uint(message.start_time, 1439) &&
            uint(message.end_time, 1439) && (message.start_time === 0) !== (message.end_time === 0);
        case 'set_mute_setting': return allowNativeWrites === true &&
            exact(message, 'cmd', 'mute', 'start_time', 'end_time', 'mute_type') &&
            uint(message.mute, 1) && ((message.start_time === 0 && message.end_time === 1440 && message.mute_type === 1) ||
                (uint(message.start_time, 1439) && message.start_time > 0 && uint(message.end_time, 1439) &&
                    message.end_time > 0 && message.start_time !== message.end_time && message.mute_type === 0));
        default: return false;
    }
}

module.exports = {buildMaintenanceCommand, isMaintenanceCommand, operations, exact, uint};
