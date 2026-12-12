import React from "react";
import {
    Alert, Button, Checkbox, FormControlLabel, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle,
    MenuItem, Stack, TextField, Typography
} from "@mui/material";
import {useMutation, useQueryClient} from "@tanstack/react-query";
import {useSegmentsQuery, valetudoAPI} from "../api";

export interface FloorCatalog {
    slots: Record<number, string>;
    revisions?: Record<number, string>;
    dockSlots?: number[];
    space?: {
        availableBytes: number | null;
        maxArchiveBytes: number;
        sizes: Record<number, number>;
        unreadable: number[];
    };
    startup?: {slot: number | null; failed: boolean};
    result: "idle" | "ok" | "busy" | "storage" | "invalid" | "unavailable" | "pending";
}

interface Props {
    catalog: FloorCatalog;
    active?: {slot: number | null; floorId: string | null; rooms: number[]};
    carpet?: {enabled: boolean; rooms: number[]};
    idle: boolean;
    localizing: boolean;
    recoveryBlocked: boolean;
    scans: number;
}

const actions = {
    save: "Save current map",
    restore: "Load saved map",
    rename: "Rename",
    delete: "Delete saved map",
    new: "Start a blank map",
    pin: "Use at startup",
    carpet: "Carpet rooms",
    unpin: "Clear startup floor"
};

type Action = keyof typeof actions;

const CarpetRooms = ({rooms, selected, onChange}: {
    rooms: number[];
    selected: number[];
    onChange: (rooms: number[]) => void;
}) => {
    const {data: segments} = useSegmentsQuery();
    return <Stack>
        {rooms.map(id => {
            const name = segments?.find(room => room.id === String(id))?.name;
            return <FormControlLabel key={id} label={name ? `${name} · ${id}` : `Room ${id}`}
                control={<Checkbox checked={selected.includes(id)}
                    onChange={(_, checked) => onChange(checked ? [...selected, id] : selected.filter(v => v !== id))}/>}/>;
        })}
    </Stack>;
};

function size(bytes: number) {
    if (bytes > 0 && bytes < 1024) {
        return "<1 KiB";
    }
    return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KiB` : `${(bytes / 1048576).toFixed(1)} MiB`;
}

const OpenRobotFloors = ({catalog, active, carpet, idle, localizing, scans, recoveryBlocked}: Props): React.ReactElement => {
    const client = useQueryClient();
    const [slot, setSlot] = React.useState(1);
    const [action, setAction] = React.useState<Action>();
    const [rooms, setRooms] = React.useState<number[]>([]);
    const [name, setName] = React.useState("");
    const [revision, setRevision] = React.useState<string | null>();
    const startup = catalog.startup;
    const hasStartup = !!(startup?.slot || startup?.failed);
    const protectedSlot = hasStartup && (!startup?.slot || startup.slot === slot);
    const existing = catalog.slots[slot];
    const space = catalog.space;
    const unreadable = space?.unreadable.includes(slot);
    const selected = catalog.revisions && (existing ? catalog.revisions[slot] : "empty");
    const guarded = (op: Action) => ["save", "restore", "rename", "delete"].includes(op);
    const changed = action && guarded(action) && revision !== selected;
    const named = action === "save" || action === "rename";
    const request = useMutation({
        mutationFn: async (command: Action) => {
            const {data} = await valetudoAPI.post<FloorCatalog>("/robot/wyze/open-robot/floors", {
                slot: slot,
                action: command,
                ...(command === "carpet" ? {floorId: revision, rooms: rooms} : {}),
                ...(command === "pin" ? {floorId: revision} : {}),
                ...(guarded(command) && revision ? {expectedRevision: revision} : {}),
                ...(command === "save" || command === "rename" ? {name: name.trim()} : {})
            }, {timeout: 14000});
            return data;
        },
        retry: false,
        networkMode: "always",
        onSettled: async () => {
            await client.invalidateQueries({queryKey: ["wyze_open_robot"]});
        }
    });
    const busy = request.isPending || catalog.result === "pending";
    const disabled = (op: Action) => {
        if (busy) {
            return true;
        }
        switch (op) {
            case "save": return !!unreadable || protectedSlot || !idle || localizing || scans === 0;
            case "delete": return protectedSlot || !existing;
            case "pin": return !startup || hasStartup || !idle || localizing || !existing ||
                active?.slot !== slot || !active?.floorId || (action === "pin" && revision !== active.floorId);
            case "carpet": return !idle || localizing || !carpet || active?.slot !== slot || !active.floorId ||
                selected !== active.floorId || !active.rooms.length || (action === op && revision !== active.floorId);
            case "unpin": return !protectedSlot;
            case "new": return !idle || recoveryBlocked;
            case "restore": return !idle || recoveryBlocked || !existing;
            default: return !existing;
        }
    };
    const dockSaved = catalog.dockSlots?.includes(slot);
    const placement = dockSaved ?
        "Place the robot on its original charger or near the saved position. Check the map alignment before starting." :
        "Place the robot near the saved position.";
    const explain = {
        save: existing ? `Replace “${existing}” with the current map, rooms and restrictions?` :
            "Save the current map, rooms and restrictions in this slot?",
        restore: `Load “${existing}”? Unsaved changes will be lost. ${placement} Motion stays blocked while it verifies the map.`,
        rename: `Choose a new name for “${existing}”.`,
        delete: `Permanently delete “${existing}”? The working map will remain unchanged.`,
        pin: `Load the saved version of “${existing}” at every restart? ${placement} Unsaved changes will be lost on restart. Schedules may run once localization succeeds.`,
        carpet: "Choose rooms for high suction when Carpet Mode is on. Clear all boxes to remove the selection. A new save resets it. Timer fan settings take priority.",
        unpin: "Stop loading a saved map at startup? The next restart will begin with a blank map and no virtual restrictions. Saved floors will remain available.",
        new: "Discard the working map and its virtual restrictions? This leaves saved maps intact. Check the new map before cleaning."
    };

    return (
        <Stack spacing={1}>
            <TextField label="Saved floor" select size="small" value={slot} disabled={busy}
                onChange={e => {
                    setSlot(Number(e.target.value));
                    request.reset();
                }}>
                {[1, 2, 3, 4, 5].map(id => (
                    <MenuItem key={id} value={id}>{id} · {catalog.slots[id] ?? (space?.unreadable.includes(id) ? "Unreadable" : "Empty")}</MenuItem>
                ))}
            </TextField>
            {space && <Typography variant="body2">
                {space.sizes[slot] && `Saved map · ${size(space.sizes[slot])} · `}
                {space.availableBytes === null ? "Free space unavailable" : `${size(space.availableBytes)} free for maps`}
            </Typography>}
            {unreadable && <Alert severity="error">
                This slot contains an unreadable file. Keep it for recovery and use a different slot.
            </Alert>}
            {space && space.availableBytes !== null && space.availableBytes < space.maxArchiveBytes &&
                <Alert severity="warning">
                    Low space for maps. A new save needs room for a temporary copy of up to {size(space.maxArchiveBytes)}.
                </Alert>}
            {startup && <Typography variant="body2">
                {startup.slot ? `Startup floor · Slot ${startup.slot}` : "Startup floor · None"}
                {active?.slot && !localizing && ` · Active save in slot ${active.slot}`}
            </Typography>}
            {startup?.failed && <Alert severity="error">
                Could not verify the startup floor. Clear the startup choice before selecting another.
            </Alert>}
            {startup && !hasStartup && (!active?.slot || active.slot !== slot) &&
                <Typography variant="caption">Load or save this floor before choosing it for startup.</Typography>}
            {protectedSlot && <Typography variant="caption">
                Clear the startup choice before overwriting or deleting this floor.
            </Typography>}
            <Stack direction="row" flexWrap="wrap" useFlexGap spacing={0.5}>
                {(Object.keys(actions) as Action[]).filter(op => {
                    if (op === "carpet") {
                        return !!carpet;
                    }
                    if (op === "pin") {
                        return !!startup && !hasStartup;
                    }
                    return op !== "unpin" || hasStartup;
                }).map(op => (
                    <Button key={op} size="small" disabled={disabled(op)}
                        color={op === "delete" ? "error" : "primary"}
                        onClick={() => {
                            setName(existing ?? `Floor ${slot}`);
                            setRevision(op === "pin" ? active?.floorId : selected);
                            setRooms(carpet?.rooms ?? []);
                            setAction(op);
                        }}>
                        {actions[op]}
                    </Button>
                ))}
            </Stack>
            {carpet && <Typography variant="caption">
                Carpet Mode · {carpet.enabled ? "On" : "Off"} in Robot Options.{" "}
                {active?.slot === slot && active.rooms.length ?
                    (carpet.rooms.length ? `Selected rooms · ${carpet.rooms.join(", ")}` : "No rooms selected.") :
                    "Name a room and save the floor, or load a saved layout to select rooms."}
            </Typography>}
            {existing && catalog.dockSlots && <Typography variant="caption">
                {dockSaved ? "Saved charger position available" : "Load near the saved robot position"}
            </Typography>}
            {!idle && <Typography variant="caption">Stop the mission before saving or loading a floor.</Typography>}
            {busy && <Typography variant="caption">Waiting for the robot…</Typography>}
            {request.isError && <Alert severity="warning">No confirmation. Check the floor list before retrying.</Alert>}
            {request.isSuccess && request.data.result === "ok" && <Alert severity="success">Map operation confirmed.</Alert>}
            {request.isSuccess && request.data.result !== "ok" &&
                <Alert severity="error">The robot reported a {request.data.result} error.</Alert>}
            <Dialog open={!!action} onClose={() => setAction(undefined)}>
                <DialogTitle>{action && actions[action]}</DialogTitle>
                <DialogContent>
                    <DialogContentText>{changed ? "This slot has changed. Close the dialog and check the saved floor." :
                        action && explain[action]}</DialogContentText>
                    {action === "carpet" && active?.floorId === revision && active &&
                        <CarpetRooms rooms={active.rooms} selected={rooms} onChange={setRooms}/>}
                    {named && <TextField autoFocus fullWidth margin="normal" label="Floor name" value={name}
                        onChange={e => setName(e.target.value)}/>}
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setAction(undefined)}>Cancel</Button>
                    <Button color={action === "delete" ? "error" : "primary"}
                        disabled={!action || changed || disabled(action) || (named && (!name.trim() ||
                            new TextEncoder().encode(name.trim()).length > 128))}
                        onClick={() => {
                            if (action) {
                                request.mutate(action);
                                setAction(undefined);
                            }
                        }}>
                        {action && actions[action]}
                    </Button>
                </DialogActions>
            </Dialog>
        </Stack>
    );
};

export default OpenRobotFloors;
