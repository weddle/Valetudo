import React from "react";
import {Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogContentText,
    DialogTitle, Stack, Typography} from "@mui/material";
import {useMutation, useQuery, useQueryClient} from "@tanstack/react-query";
import {OpenRobotHistory, valetudoAPI} from "../api";

import OpenRobotFloors, {FloorCatalog} from "./OpenRobotFloors";

type Pose = [number, number, number];
const missionNames = {
    idle: "Idle", clean: "Whole-home cleaning", rooms: "Room cleaning", zones: "Zone cleaning",
    explore: "Mapping", return: "Returning to dock", goto: "Going to destination", spot: "Spot cleaning"
};

const mappingStages = {
    depart: "Leaving dock", observe: "Scanning", travel: "Moving to viewpoint", search: "Checking for unexplored areas"
};

const wheelWarnings = {
    left: "No movement detected at the left wheel · Check for obstructions before resuming",
    right: "No movement detected at the right wheel · Check for obstructions before resuming",
    both: "No wheel movement detected · Check both wheels before resuming",
    discontinuity: "Wheel tracking interrupted · Robot position is uncertain"
};

const routeWarnings = {
    empty: "No cleaning route · Check the mapped floor and selected area",
    timeout: "The robot took too long to reach its next waypoint",
    stalled: "No progress along the route · Check for obstructions",
    targetBlocked: "The next waypoint is blocked · Check the map and restrictions",
    noPath: "No safe route found · Check for blocked passages",
    detourBlocked: "The robot cannot reach the planned detour safely",
    rearBlocked: "Cannot back up · Check the space behind the robot and the lidar",
    restricted: "Map or cleaning boundary reached · Check the robot position and restrictions",
    frontBlocked: "Insufficient clearance ahead · Check the path and front sensor"
};

const speakerStatus = {
    idle: "No cue requested", pending: "Playing cue", played: "Player finished", simulated: "Simulated cue",
    busy: "Speaker busy", muted: "Muted by quiet hours", unavailable: "Player or cue missing", failed: "Playback failed"
};

const dockStages = {
    depart: "Leaving dock", blocked: "Departure blocked",
    idle: "Idle", transit: "Navigating to dock", align: "Searching for dock signal",
    approach: "Approaching contacts", backout: "Backing away", docked: "Docked", failed: "Docking failed"
};

type DurationMetric = {n: number; p95Us: number; maxUs: number} | null;
const timingLabels = {
    scanLock: "Map update lock",
    matchTime: "Scan matching",
    scanAge: "Scan age at match",
    controlWait: "Control lock wait",
    controlInterval: "Control interval"
};
type Timing = Partial<Record<keyof typeof timingLabels, DurationMetric>> &
    {replaced: number; matchExpired?: number};

const NavigationTiming = ({timing}: {timing: Timing}) => (
    <Box component="details" sx={{my: 1}}>
        <Box component="summary" sx={{cursor: "pointer"}}>Navigation timing</Box>
        <Box component="table" sx={{width: "100%", fontVariantNumeric: "tabular-nums", textAlign: "right",
            "& th:first-of-type": {textAlign: "left"}}}>
            <thead>
                <tr><th>Duration (ms)</th><th>Recent p95</th><th>Peak</th></tr>
            </thead>
            <tbody>
                {(Object.keys(timingLabels) as (keyof typeof timingLabels)[]).map(key => {
                    const metric = timing[key];
                    if (metric === undefined) {
                        return null;
                    }
                    return <tr key={key}>
                        <th scope="row">{timingLabels[key]}</th>
                        <td>{metric ? (metric.p95Us / 1000).toFixed(2) : "—"}</td>
                        <td>{metric ? (metric.maxUs / 1000).toFixed(2) : "—"}</td>
                    </tr>;
                })}
            </tbody>
        </Box>
        <Typography variant="caption">
            95th percentile of up to 128 recent samples. Peaks since startup.
            {" "}Control times are measured during active jobs. Queued scans replaced · {timing.replaced}
            {timing.matchExpired !== undefined && <> · Late matches discarded · {timing.matchExpired}</>}
        </Typography>
    </Box>
);

type ContactHistory = Record<"bumper" | "drop" | "cliff", ({count: number; ageMs: number} | null)[]>;
const channels = {
    bumper: ["Left bumper", "Right bumper"],
    drop: ["Left wheel drop", "Right wheel drop"],
    cliff: ["Left cliff", "Front left cliff", "Front right cliff", "Right cliff"]
};

function since(ms: number) {
    if (ms < 1000) {
        return "<1 s";
    }
    if (ms < 60000) {
        return `${Math.floor(ms / 1000)} s`;
    }
    if (ms < 3600000) {
        return `${Math.floor(ms / 60000)} min`;
    }
    return `${Math.floor(ms / 3600000)} h`;
}

const ContactEvents = ({history}: {history: ContactHistory}) => {
    const rows = (Object.keys(channels) as (keyof ContactHistory)[]).flatMap(key =>
        history[key].flatMap((event, i) => event ? [{label: channels[key][i], ...event}] : [])
    ).sort((a, b) => a.ageMs - b.ageMs);
    if (!rows.length) {
        return null;
    }
    return <Box component="details" sx={{my: 1}}>
        <Box component="summary" sx={{cursor: "pointer"}}>Recent sensor events</Box>
        <Box component="table" sx={{width: "100%", fontVariantNumeric: "tabular-nums", textAlign: "right",
            "& th:first-of-type": {textAlign: "left"}}}>
            <thead><tr><th>Input</th><th>Count</th><th>Last seen</th></tr></thead>
            <tbody>{rows.map(row => <tr key={row.label}>
                <th scope="row">{row.label}</th>
                <td>{row.count}</td>
                <td>{since(row.ageMs)} ago</td>
            </tr>)}</tbody>
        </Box>
        <Typography variant="caption">
            Observed since navigation started. A signal held across a data gap can count again.
            Check the current inputs above before resuming.
        </Typography>
    </Box>;
};

type ChassisInputs = {
    bumper: [boolean, boolean];
    drop: [boolean, boolean];
    cliff: [boolean, boolean, boolean, boolean];
    ticks: [number, number];
    keysMs: [number, number, number];
    dockBytes: [number, number, number];
    feedback?: {
        velocity: [number, number];
        orientationDeg: [number, number, number];
        gyroDps: [number, number, number] | null;
        toolBytes: [number, number];
    };
};

const activeInputs = (flags: boolean[], labels = ["Left", "Right"]) =>
    labels.filter((_, i) => flags[i]).join(", ") || "None";

const ChassisSample = ({sample}: {sample: ChassisInputs}) => (
    <Stack spacing={0.25} sx={{my: 1}}>
        <Typography variant="subtitle2">Chassis inputs</Typography>
        <Typography variant="caption">Latest sample only. Brief events can be missed.</Typography>
        <Typography variant="body2">Bumper · {activeInputs(sample.bumper)}</Typography>
        <Typography variant="body2">Wheel drop · {activeInputs(sample.drop)}</Typography>
        <Typography variant="body2">
            Cliff · {activeInputs(sample.cliff, ["Left", "Front left", "Front right", "Right"])}
        </Typography>
        <Typography variant="body2">Wheel ticks · Left {sample.ticks[0]} · Right {sample.ticks[1]}</Typography>
        {sample.feedback && <>
            <Typography variant="body2">
                Velocity · {sample.feedback.velocity[0].toFixed(3)} m/s · {sample.feedback.velocity[1].toFixed(3)} rad/s
            </Typography>
            <Typography variant="body2">
                Yaw, pitch, roll · {sample.feedback.orientationDeg.map(v => v.toFixed(2) + "°").join(", ")}
            </Typography>
            <Typography variant="body2">
                Gyro X, Y, Z (°/s) · {sample.feedback.gyroDps?.map(v => v.toFixed(2)).join(", ") ?? "Unavailable"}
            </Typography>
            <Typography variant="body2">
                Actuator byte · 0x{sample.feedback.toolBytes[0].toString(16).padStart(2, "0").toUpperCase()}
                {" · "}Blower feedback (stock units) · {sample.feedback.toolBytes[1] * 100}
            </Typography>
        </>}
        <Typography variant="body2">
            Keys (ms) · Start {sample.keysMs[0]} · Point {sample.keysMs[1]} · Dock {sample.keysMs[2]}
        </Typography>
        <Typography variant="body2">
            Dock bytes (hex) · {sample.dockBytes.map(v => v.toString(16).padStart(2, "0").toUpperCase()).join(" ")}
        </Typography>
    </Stack>
);

type Report = null | {stale: true} | {
    stale: false;
    armed: boolean;
    backend?: "compatibility" | "simulated" | "serial";
    dock?: {stage: keyof typeof dockStages; retries: number; contact: boolean};
    dustbinInstalled?: boolean;
    wheelFault?: keyof typeof wheelWarnings;
    wheelAckPending?: boolean;
    routeFault?: keyof typeof routeWarnings;
    timing?: Timing;
    inputs?: ChassisInputs;
    contactHistory?: ContactHistory;
    currentsMa?: [number, number, number, number, number];
    battery?: {volts: number; level: "normal" | "low" | "reserve" | "blocked"};
    audio?: {result: keyof typeof speakerStatus};
    settings?: {
        storage: "memory" | "saved" | "pending" | "error";
        fan: string;
        controllerFan: string;
        quietEnabled: boolean;
        quietActive: boolean;
        localMinute: number | null;
    };
    carpet?: {enabled: boolean; rooms: number[]; boostRoom: number | null};
    timer?: {fan: string | null; rooms: number[]; slot: number | null; floorId: string | null; ticket: string | null};
    exploration?: {stage: keyof typeof mappingStages; visited: number; skipped: number; floorCm2: number};
    targets?: {job: {current: number; total: number; ordered: boolean; room: number | null} | null};
    spot?: {mapped: boolean};
    recoveryRequired?: boolean;
    liftDetected?: boolean;
    localization?: {seed: "waiting" | "dock" | "saved" | null; matched: number; required: number; dockObserved: boolean};
    statistics?: OpenRobotHistory & {count: number};
    navigation?: {dockStart?: boolean; target: [number, number] | null; outcome: "arrived" | "cancelled" | null};
    mission?: {
        kind: keyof typeof missionNames;
        paused: boolean;
        toolSeconds: number;
        cleanedCm2: number;
        waypointsDone: number;
        waypointsTotal: number;
    };
    telemetryFresh: boolean;
    frontFresh: boolean;
    frontRangeM: number | null;
    cliffOrDrop: boolean;
    hazardActive?: boolean;
    bumper: boolean;
    motionFault: boolean;
    scans: number;
    scansCompensated?: number;
    floors?: FloorCatalog;
    localizing?: boolean;
    idle?: boolean;
    pose: Pose;
    odom: Pose;
    mapExport: string;
    usageStorage: "directory" | "memory";
    maintenance?: {storage: "memory" | "saved" | "pending" | "error"};
};

const coordinates = ([x, y, yaw]: Pose) =>
    `${x.toFixed(2)} m, ${y.toFixed(2)} m, ${Math.round(yaw * 180 / Math.PI)}°`;

const clock = (minutes: number) =>
    [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, "0")).join(":");

const SpotClean = ({ready}: {ready: boolean}): React.ReactElement => {
    const [confirm, setConfirm] = React.useState(false);
    const client = useQueryClient();
    const start = useMutation({
        mutationFn: () => valetudoAPI.post("/robot/wyze/open-robot/spot", {}, {timeout: 6500}),
        retry: false,
        // Never defer a start until the browser comes back online.
        networkMode: "always",
        onSettled: () => client.invalidateQueries({queryKey: ["wyze_open_robot"]})
    });
    React.useEffect(() => {
        if (!ready) {
            setConfirm(false);
        }
    }, [ready]);
    return (
        <Box>
            <Button disabled={!ready || start.isPending} onClick={() => setConfirm(true)} variant="outlined" size="small">
                Spot clean
            </Button>
            {start.isError && <Alert severity="warning">
                Spot cleaning could not be confirmed. Check the robot status before trying again.
            </Alert>}
            <Dialog open={confirm} onClose={() => setConfirm(false)}>
                <DialogTitle>Start spot cleaning?</DialogTitle>
                <DialogContent>
                    <DialogContentText>
                        The robot will clean a 1.2 m square around its current position and stop there.
                        Keep the area clear. Low battery can trigger a return to the dock.
                    </DialogContentText>
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setConfirm(false)}>Cancel</Button>
                    <Button disabled={!ready || start.isPending} onClick={() => {
                        setConfirm(false);
                        start.mutate();
                    }}>Start cleaning</Button>
                </DialogActions>
            </Dialog>
        </Box>
    );
};

/** Latest advisory report. Actual interlocks and command expiry live on the robot. */
const OpenRobotStatus = (): React.ReactElement | null => {
    const {data, isError} = useQuery({
        queryKey: ["wyze_open_robot"],
        queryFn: async () => (await valetudoAPI.get<Report>("/robot/wyze/open-robot", {timeout: 2500})).data,
        refetchInterval: query => query.state.data === null ? 15000 : 1500,
        retry: false,
        gcTime: 0
    });

    if (!data) {
        return null;
    }
    if (isError || data.stale) {
        return <Alert severity="warning">Open Robot status unavailable</Alert>;
    }

    const job = data.mission;
    const dock = data.dock;
    const prefs = data.settings;
    const battery = data.battery;
    const position = data.localization;
    const leaving = dock?.stage === "depart" || dock?.stage === "blocked";
    const warnings = [
        data.dustbinInstalled === false && "Dustbin missing · Install it before starting or resuming",
        battery?.level === "blocked" && "Battery voltage out of range or recovering · Motion blocked",
        battery?.level === "low" && "Low battery · Recharge before starting a new task",
        battery?.level === "reserve" && "Battery reserve · Only return to dock is available",
        data.statistics?.storage === "error" && "Could not save cleaning history · Retrying",
        data.statistics?.storage === "unreadable" && "Cleaning history unreadable · Only this session is shown",
        data.maintenance?.storage === "error" && "Could not save consumable counters · Retrying",
        prefs?.storage === "error" && "Could not save settings · Retrying",
        prefs && prefs.fan !== prefs.controllerFan && "Fan change pending",
        prefs?.quietEnabled && prefs.localMinute === null && "Robot clock unavailable · Prompts muted",
        data.liftDetected && (data.hazardActive ?
            "Both wheels dropped · Place the robot on a safe floor" :
            "Position lost after a lift · Check that the robot is on the right floor"),
        !data.liftDetected && data.wheelFault && wheelWarnings[data.wheelFault],
        data.wheelAckPending && "Waiting for wheel controller acknowledgement",
        data.routeFault && routeWarnings[data.routeFault],
        data.recoveryRequired && "Motion blocked · Reload a saved floor or start a blank map",
        !data.recoveryRequired && data.localizing && "Verifying saved map · Motion blocked",
        !data.liftDetected && data.cliffOrDrop && (data.hazardActive === true ? "Cliff or wheel drop detected · Check the robot" :
            data.hazardActive === false ? "Sensors clear · Cliff or wheel drop stop still latched · Check position before restarting" :
                "Cliff or wheel drop latched"),
        data.bumper && "Bumper pressed",
        dock?.stage === "failed" && "Docking failed · Check the path and dock before retrying",
        dock?.stage === "blocked" && (job?.kind === "goto" ?
            "Departure interrupted. Press Stop and check the robot and the space in front of it before choosing a new destination." :
            "Check the dock contacts and space in front of the robot before retrying"),
        data.motionFault && !data.wheelFault && !data.routeFault && dock?.stage !== "blocked" && dock?.stage !== "failed" && "Motion interrupted",
        !data.telemetryFresh && "Chassis data expired",
        !data.frontFresh && !data.idle && "Front scan unavailable"
    ].filter(Boolean);

    return (
        <Stack spacing={0.5}>
            <Typography variant="subtitle2">
                Open Robot · {data.backend === "simulated" ?
                    (data.armed ? "Simulation · Drive enabled" : "Simulation · Drive disabled") :
                    (data.armed ? "Motors armed" : "Motors disarmed")}
            </Typography>
            {job && <Typography variant="body2">
                {missionNames[job.kind]}{job.paused && " · Paused"}
                {data.targets?.job && ` · Pass ${data.targets.job.current} of ${data.targets.job.total}`}
                {data.targets?.job && data.targets.job.room !== null && ` · Room ${data.targets.job.room}`}
                {job.waypointsTotal > 0 && ["clean", "zones", "rooms", "spot"].includes(job.kind) &&
                    ` · ${job.waypointsDone} of ${job.waypointsTotal} waypoints`}
            </Typography>}
            {job?.kind === "idle" && data.spot && (
                <SpotClean key={data.timer?.floorId ?? "working"} ready={!!(data.spot.mapped && data.armed &&
                    data.telemetryFresh && data.dustbinInstalled && !data.localizing && data.timer?.ticket &&
                    dock?.contact === false && data.floors?.result !== "pending" && battery?.level === "normal")} />
            )}
            {job?.kind === "idle" && data.spot && (!data.spot.mapped || dock?.contact) &&
                <Typography variant="caption">Spot cleaning requires a mapped floor and an undocked robot.</Typography>}
            {job?.kind === "explore" && data.exploration && <Typography variant="body2">
                {!job.paused && data.exploration.stage !== "depart" && mappingStages[data.exploration.stage] + " · "}
                {(data.exploration.floorCm2 / 10000).toFixed(1)} m² of floor observed · Viewpoints reached {data.exploration.visited}
                {data.exploration.skipped > 0 && " · Skipped " + data.exploration.skipped}
            </Typography>}
            {job?.kind === "idle" && dock?.contact && data.navigation?.dockStart && data.timer?.ticket &&
                <Typography variant="caption">Go To on the map can leave the dock. Keep the space behind the robot clear.</Typography>}
            {job?.kind === "goto" && data.navigation?.target && <Typography variant="body2">
                Destination · {Math.hypot(data.navigation.target[0] - data.pose[0],
                    data.navigation.target[1] - data.pose[1]).toFixed(2)} m away · Cleaning tools off
            </Typography>}
            {job?.kind === "idle" && data.navigation?.outcome === "arrived" && <Typography variant="body2">
                Reached destination
            </Typography>}
            {position?.seed && <Typography variant="body2">
                {position.seed === "waiting" ? "Waiting for fresh scans and stable charger contact data" :
                    `Checking ${position.seed === "dock" ? "charger" : "saved robot"} position · ${position.matched} of ${position.required} scans agree`}
            </Typography>}
            {data.carpet?.boostRoom && <Typography variant="body2">
                Carpet Mode · High suction requested in room {data.carpet.boostRoom}
            </Typography>}
            {data.timer?.fan && <Typography variant="body2">
                Timer fan speed · {data.timer.fan} · This run only
            </Typography>}
            {dock && data.telemetryFresh && (leaving || dock.contact || job?.kind === "return") &&
                <Typography variant="body2">
                    {dock.contact && !leaving ? "Dock contact detected" : dockStages[dock.stage]}
                    {dock.retries > 0 && ` · Retries ${dock.retries}`}
                </Typography>}
            {job && (job.toolSeconds > 0 || job.cleanedCm2 > 0) && <Typography variant="body2">
                {job.kind === "idle" ? "Last run" : "This run"} · Estimated {(job.cleanedCm2 / 10000).toFixed(2)} m²
                {" · "}{Math.floor(job.toolSeconds / 60)}m {job.toolSeconds % 60}s of brush use
            </Typography>}
            {warnings.length > 0 && (
                <Alert severity={data.dustbinInstalled === false || data.recoveryRequired || data.cliffOrDrop || data.motionFault || battery?.level === "blocked" ? "error" : "warning"}>
                    {warnings.join(" · ")}
                </Alert>
            )}
            <Box component="details" sx={{fontSize: "0.875rem"}}>
                <Box component="summary" sx={{cursor: "pointer"}}>
                    Robot, sensor and map details
                </Box>
                <Typography variant="body2">
                    {data.scans} scans · {data.frontRangeM === null ? "No front range" :
                        `Nearest front return ${data.frontRangeM.toFixed(2)} m`}
                </Typography>
                {data.scansCompensated !== undefined && <Typography variant="body2">
                    Lidar motion correction applied to {data.scansCompensated} of {data.scans} scans
                </Typography>}
                {data.dustbinInstalled !== undefined && <Typography variant="body2">
                    Dustbin · {data.dustbinInstalled ? "Installed" : "Missing"}
                </Typography>}
                {data.audio && <Typography variant="body2">
                    Locate and speaker test · {speakerStatus[data.audio.result]}
                </Typography>}
                {data.statistics && <Typography variant="body2">
                    Cleaning runs · {data.statistics.count}{data.statistics.storage === "memory" && " this session"}
                </Typography>}
                {data.inputs && <ChassisSample sample={data.inputs} />}
                {data.contactHistory && <ContactEvents history={data.contactHistory} />}
                {data.timing && <NavigationTiming timing={data.timing} />}
                {data.currentsMa && <Typography variant="body2">
                    Motor current (mA) · Left wheel {data.currentsMa[0]} · Right wheel {data.currentsMa[1]}
                    {" · "}Side brush {data.currentsMa[2]} · Roller {data.currentsMa[3]} · Auxiliary {data.currentsMa[4]}
                </Typography>}
                {battery && <Typography variant="body2">
                    Battery · {battery.volts.toFixed(1)} V · Charge estimated from voltage
                </Typography>}
                {prefs && <>
                    <Typography variant="body2">
                        Settings · {{memory: "This session", saved: "Saved locally", pending: "Saving", error: "Save failed"}[prefs.storage]}
                        {" · Fan preset "}{prefs.controllerFan}
                    </Typography>
                    <Typography variant="body2">
                        Robot time · {prefs.localMinute === null ? "Unavailable" : clock(prefs.localMinute)}
                        {" · Quiet hours "}{prefs.quietActive ? "active" : prefs.quietEnabled ? "scheduled" : "off"}
                    </Typography>
                </>}
                <Typography variant="body2">Map position · {coordinates(data.pose)}</Typography>
                <Typography variant="body2">Wheel odometry · {coordinates(data.odom)}</Typography>
                {data.backend && <Typography variant="body2">
                    Hardware link · {{compatibility: "Wyze bridge", simulated: "Simulated chassis", serial: "Local UARTs"}[data.backend]}
                </Typography>}
                <Typography variant="body2">Map export · {data.mapExport}</Typography>
                <Typography variant="body2">
                    Consumable estimates · {data.maintenance ?
                        {memory: "This session", saved: "Saved locally", pending: "Unsaved changes", error: "Save failed"}[data.maintenance.storage] :
                        data.usageStorage === "memory" ? "This session" : "Local file configured"}
                </Typography>
            </Box>
            {data.floors && <Box component="details" sx={{fontSize: "0.875rem"}}>
                <Box component="summary" sx={{cursor: "pointer", mb: 1}}>
                    Saved floors
                </Box>
                <OpenRobotFloors catalog={data.floors} idle={!!data.idle}
                    active={data.timer} carpet={data.carpet} localizing={!!data.localizing} scans={data.scans}
                    recoveryBlocked={data.wheelFault === "discontinuity" && (data.hazardActive !== false || data.wheelAckPending !== false)}/>
            </Box>}
        </Stack>
    );
};

export default OpenRobotStatus;
