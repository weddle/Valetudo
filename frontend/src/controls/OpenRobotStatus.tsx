import React from "react";
import {Alert, Box, Stack, Typography} from "@mui/material";
import {useQuery} from "@tanstack/react-query";
import {valetudoAPI} from "../api";

import OpenRobotFloors, {FloorCatalog} from "./OpenRobotFloors";

type Pose = [number, number, number];
type Report = null | {stale: true} | {
    stale: false;
    armed: boolean;
    backend?: "compatibility" | "simulated" | "serial";
    telemetryFresh: boolean;
    frontFresh: boolean;
    frontRangeM: number | null;
    cliffOrDrop: boolean;
    bumper: boolean;
    motionFault: boolean;
    scans: number;
    floors?: FloorCatalog;
    localizing?: boolean;
    idle?: boolean;
    pose: Pose;
    odom: Pose;
    mapExport: string;
    usageStorage: "directory" | "memory";
};

const coordinates = ([x, y, yaw]: Pose) =>
    `${x.toFixed(2)} m, ${y.toFixed(2)} m, ${Math.round(yaw * 180 / Math.PI)}°`;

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

    const warnings = [
        data.localizing && "Verifying saved map · motion blocked",
        data.cliffOrDrop && "Cliff or wheel drop latched",
        data.bumper && "Bumper pressed",
        data.motionFault && "Motion interrupted",
        !data.telemetryFresh && "Chassis data expired",
        !data.frontFresh && "Front scan unavailable"
    ].filter(Boolean);

    return (
        <Stack spacing={0.5}>
            <Typography variant="subtitle2">
                Open Robot · {data.backend === "simulated" ?
                    (data.armed ? "Simulation · Drive enabled" : "Simulation · Drive disabled") :
                    (data.armed ? "Motors armed" : "Motors disarmed")}
            </Typography>
            {warnings.length > 0 && (
                <Alert severity={data.cliffOrDrop || data.motionFault ? "error" : "warning"}>
                    {warnings.join(" · ")}
                </Alert>
            )}
            <Box component="details" sx={{fontSize: "0.875rem"}}>
                <Box component="summary" sx={{cursor: "pointer"}}>
                    Sensor and map details
                </Box>
                <Typography variant="body2">
                    {data.scans} scans · {data.frontRangeM === null ? "No front range" :
                        `Nearest front return ${data.frontRangeM.toFixed(2)} m`}
                </Typography>
                <Typography variant="body2">Map position · {coordinates(data.pose)}</Typography>
                <Typography variant="body2">Wheel odometry · {coordinates(data.odom)}</Typography>
                {data.backend && <Typography variant="body2">
                    Hardware link · {{compatibility: "Wyze bridge", simulated: "Simulated chassis", serial: "Local UARTs"}[data.backend]}
                </Typography>}
                <Typography variant="body2">Map export · {data.mapExport}</Typography>
                <Typography variant="body2">
                    Consumable estimates · {data.usageStorage === "memory" ? "This session" : "Local file configured"}
                </Typography>
            </Box>
            {data.floors && <Box component="details" sx={{fontSize: "0.875rem"}}>
                <Box component="summary" sx={{cursor: "pointer", mb: 1}}>
                    Saved floors
                </Box>
                <OpenRobotFloors catalog={data.floors} idle={!!data.idle}
                    localizing={!!data.localizing} scans={data.scans}/>
            </Box>}
        </Stack>
    );
};

export default OpenRobotStatus;
