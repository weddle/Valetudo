import React from "react";
import {
    Alert, Button, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle,
    MenuItem, Stack, TextField, Typography
} from "@mui/material";
import {useMutation, useQueryClient} from "@tanstack/react-query";
import {valetudoAPI} from "../api";

export interface FloorCatalog {
    slots: Record<number, string>;
    result: "idle" | "ok" | "busy" | "storage" | "invalid" | "unavailable" | "pending";
}

interface Props {
    catalog: FloorCatalog;
    idle: boolean;
    localizing: boolean;
    scans: number;
}

const actions = {
    save: "Save current map",
    restore: "Load saved map",
    rename: "Rename",
    delete: "Delete saved map",
    new: "Start a blank map"
};

type Action = keyof typeof actions;

const OpenRobotFloors = ({catalog, idle, localizing, scans}: Props): React.ReactElement => {
    const client = useQueryClient();
    const [slot, setSlot] = React.useState(1);
    const [action, setAction] = React.useState<Action>();
    const [name, setName] = React.useState("");
    const existing = catalog.slots[slot];
    const named = action === "save" || action === "rename";
    const request = useMutation({
        mutationFn: async (command: Action) => {
            const {data} = await valetudoAPI.post<FloorCatalog>("/robot/wyze/open-robot/floors", {
                slot: slot,
                action: command,
                ...(command === "save" || command === "rename" ? {name: name.trim()} : {})
            }, {timeout: 14000});
            return data;
        },
        retry: false,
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
            case "save": return !idle || localizing || scans === 0;
            case "new": return !idle;
            case "restore": return !idle || !existing;
            default: return !existing;
        }
    };
    const explain = {
        save: existing ? `Replace “${existing}” with the current map, rooms and restrictions?` :
            "Save the current map, rooms and restrictions in this slot?",
        restore: `Load “${existing}”? Unsaved changes will be lost. Place the robot near the saved position. Motion stays blocked while it verifies the map.`,
        rename: `Choose a new name for “${existing}”.`,
        delete: `Permanently delete “${existing}”? The working map will remain unchanged.`,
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
                    <MenuItem key={id} value={id}>{id} · {catalog.slots[id] ?? "Empty"}</MenuItem>
                ))}
            </TextField>
            <Stack direction="row" flexWrap="wrap" useFlexGap spacing={0.5}>
                {(Object.keys(actions) as Action[]).map(op => (
                    <Button key={op} size="small" disabled={disabled(op)}
                        color={op === "delete" ? "error" : "primary"}
                        onClick={() => {
                            setName(existing ?? `Floor ${slot}`);
                            setAction(op);
                        }}>
                        {actions[op]}
                    </Button>
                ))}
            </Stack>
            {!idle && <Typography variant="caption">Stop the mission before saving or loading a floor.</Typography>}
            {busy && <Typography variant="caption">Waiting for the robot…</Typography>}
            {request.isError && <Alert severity="warning">No confirmation. Check the floor list before retrying.</Alert>}
            {request.isSuccess && request.data.result === "ok" && <Alert severity="success">Map operation confirmed.</Alert>}
            {request.isSuccess && request.data.result !== "ok" &&
                <Alert severity="error">The robot reported a {request.data.result} error.</Alert>}
            <Dialog open={!!action} onClose={() => setAction(undefined)}>
                <DialogTitle>{action && actions[action]}</DialogTitle>
                <DialogContent>
                    <DialogContentText>{action && explain[action]}</DialogContentText>
                    {named && <TextField autoFocus fullWidth margin="normal" label="Floor name" value={name}
                        onChange={e => setName(e.target.value)}/>}
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setAction(undefined)}>Cancel</Button>
                    <Button color={action === "delete" ? "error" : "primary"}
                        disabled={!action || disabled(action) || (named && (!name.trim() ||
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
