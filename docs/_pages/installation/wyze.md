---
title: Wyze (WVCR200S)
category: Installation
order: 35
---

# Wyze Robot Vacuum (WVCR200S)

This guide covers reversible, cloud-free Valetudo installation on the Wyze Robot Vacuum (`WVCR200S`, Allwinner TinaLinux / OpenWrt, 3irobotix OEM) without modifying `/rom`, `/boot`, or `/recovery`.

## Partition Layout

- `/rom` (`48 MiB`, read-only SquashFS): Stock root filesystem — never modified.
- `/overlay` (`10 MiB`, writable ext4): Stores `dropbear` SSH, `procd` init scripts, and a reversible `/usr/sbin/wyzeIOTserver` no-op stub.
- `/mnt/UDISK` (`111 MiB`, writable ext4): Stores the `valetudo-armv7` binary (~`31 MiB`) and `config.json`.

## Prerequisites

1. Root shell access over UART (`ttyS0`, `115200 8N1`) or temporary USB ADB.
2. Static ARMv7 Dropbear SSH server installed in `/overlay` (`/usr/sbin/dropbear`, key-only auth, `/etc/init.d/vacuum-ssh` at `START=97`, bound to `0.0.0.0:22`).
3. Full backup of `/dev/nand*` before making persistent changes.

## Installing Valetudo

1. Copy the ARMv7 Valetudo binary to `/mnt/UDISK/valetudo/valetudo-armv7` (`chmod 700`).
2. Mask the stock Wyze cloud client in `/overlay` (leaving `/rom/usr/sbin/wyzeIOTserver` untouched):

   ```sh
   cat > /usr/sbin/wyzeIOTserver << 'EOF'
   #!/bin/sh
   exit 0
   EOF
   chmod 755 /usr/sbin/wyzeIOTserver
   ```

3. Create `/etc/valetudo/start` (`chmod 700`):

   ```sh
   #!/bin/sh
   [ -f /mnt/UDISK/valetudo/disabled ] && exit 0
   [ -x /mnt/UDISK/valetudo/valetudo-armv7 ] || exit 0
   i=0
   while [ ! -S /tmp/wyze_sock ] && [ "$i" -lt 60 ]; do
       sleep 1
       i=$((i + 1))
   done
   [ -S /tmp/wyze_sock ] || exit 1
   export VALETUDO_CONFIG_PATH=/mnt/UDISK/valetudo/config.json
   exec /mnt/UDISK/valetudo/valetudo-armv7
   ```

4. Create `/etc/init.d/valetudo` (`chmod 700`, `START=98`, `oom_adj 10`, `respawn 300 5 3`) and enable it:

   ```sh
   /etc/init.d/valetudo enable
   /etc/init.d/valetudo start
   ```

## Optional Open Robot integration

For the matching native **wvcr-hardwared** and **wvcr-robotd** feature branch, start with the [Linux simulator](https://github.com/weddle/wvcr200s-open-robot/blob/open-robot/wyze-local/docs/29-local-simulator.md). The stock startup example above targets a different socket and service set. The simulator configures the Wyze implementation with `openRobot: true` and a private `wyze.sock` path. It starts with drive disabled. A second [simulation profile](https://github.com/weddle/wvcr200s-open-robot/blob/open-robot/wyze-local/docs/43-simulated-profiles.md) can keep separate saved floors and settings. The native firmware still needs physical validation.

On a configured native connection, Valetudo asks for up to 8 KiB of status so five named floors, five recent jobs and sensor details can be shown together. The default client and compatibility services keep the 4 KiB format. A stale report disables new travel requests. The Stop control remains available.

When paired with [Open Robot userspace firmware](https://github.com/weddle/wvcr200s-open-robot/blob/open-robot/wyze-local/docs/11-wyze-open-robot.md), the existing Controls view can show motor configuration, sensor coverage, contact and fault reports, wheel odometry and corrected map pose. Enable the optional `--open-robot` status report only on a matching Rust Everest and RobotApp pair. The Valetudo interface cannot arm the motors. The status view is advisory and can lag behind the robot.

Under **Robot Settings → Quirks → Live map detail**, Automatic displays the 2.5 cm WVC2 layer when present. Select 5 cm to reduce display processing on a small device. The choice applies to the next map received and resets when Valetudo restarts. Leave Everest on its default stock export so both grids are available. Changing detail keeps the same physical dimensions, virtual restrictions and command coordinates. The high-detail layer groups walls, cliff returns and bumper contacts as obstacles.

With a reporting Open Robot floor service, **Controls → Saved floors** offers five named snapshots. Save while idle to keep the current map and its room labels, virtual walls and restrictions. Load near the position where the robot was when it saved the floor. If the editor shows a saved charger position, the robot can also verify its location while seated at the original charger. The match still requires three agreeing scans. If the charger moved, load near the saved position while undocked. Motion is inhibited during scan confirmation. Check the pose and restrictions before cleaning. The default firmware map directory is in RAM. Use the Open Robot firmware guide for persistence options.

Loading or starting a blank map discards unsaved changes to the working map. Deleting a snapshot leaves the working map intact. Resetting the working map clears its restrictions and preserves saved floors. If a command times out, check the list before retrying.

The consumable controls use minute estimates from the current Open Robot session when available. A new firmware state directory starts at zero. The stock INI is untouched. The reports expire after 2.5 seconds without an update. Stock systems do not need the optional report.

With the matching native hardwared and robotd pair, **Statistics** shows cumulative cleaning time, estimated area and run count. Recent runs include the outcome, estimated time with tools powered and area swept. Coverage completion and seated dock contact are separate events. Starting and stopping a cleaning job with no tool use does not count. Pausing and resuming a job counts once.

The robot retains five summaries plus totals when configured with a state directory. Without one, the totals cover the current session. Clock readings before 2020 display as unknown. The robot never stores a map or a room name in the cleaning history. A consumable reset leaves these totals unchanged.

### Room order and repeat passes

With matching native firmware, select rooms on the live map in cleaning order and use the pass button to choose one to three passes. The zone tool also supports up to three passes. **Controls** shows the pass number and the current target room for ordered cleaning. The Timers page offers the same options for saved, confirmed room layouts. Earlier versions keep their single-pass controls. Editing restrictions cancels remaining work on an extended job. Check the new map and start a new selection.

### Go To

With a matching Open Robot pair and an active map, use **Go To** on the map to select a known patch of floor. Verify the position first. With matching firmware and stable charging contact, Controls indicates when Go To can leave the dock. Keep the area behind the robot clear. The matching native controller checks the mapped exit and requires two distinct clear rear sweeps before backing away. If departure is interrupted, press Stop, check the robot and its surroundings, then choose a new destination. Older versions require an undocked start. The robot marks the destination and reports remaining distance under Controls. It travels with the cleaning tools off and stops at the destination. Use Pause and Start to interrupt and continue a trip. Stop cancels it. If a contact or other fault prevents a resume, inspect the cause, check the position, then stop and select another reachable point. Starting a clean or mapping pass while a destination is active is blocked.

### Startup floor and recovery

With persistent robot storage, select a saved floor in **Controls → Saved floors** and choose it for startup. The selection protects that saved revision against overwrite and deletion. The next launch tries to verify the robot's position and stays idle. A failed match or a lift affecting both wheels requires position recovery. Check the surroundings before loading the correct floor or deliberately starting a blank map. Clear the startup choice before replacing its snapshot. Timers for a previous revision need a new selection.

### Cleaning options and diagnostics

- **Spot clean** in Controls uses the mapped area around an undocked robot. It stops locally on completion.
- **Carpet Mode** in Robot Options uses high suction in the rooms selected under Saved floors. Edit the room layout and save the floor first. A new save resets the selection. A timer's explicit fan preset takes priority. The robot does not detect floor materials.
- **Robot, sensor and map details** shows available wheel, key, bumper, cliff, drop, charger and inertial readings along with control timing. Check the robot directly before clearing a fault. Estimated consumable resets on a matching native pair wait for the robot's response. Verify that storage succeeded before relying on a reset after restart.

### Isolated Open Robot checks

Set `VALETUDO_BIND_LOCALHOST=1` before starting Valetudo to restrict HTTP to 127.0.0.1. This setting applies to the listener only. Configure MQTT, NTP, advertisements and the updater separately. A non-embedded instance using the Open Robot socket (`.../wyze.sock`) omits Wi-Fi scan and configuration controls so they cannot operate on the development computer. Local Locate and Speaker Test requests go through the robot's quiet-hours policy. Simulated completion produces no sound.

See [ARMv7 validation](https://github.com/weddle/wvcr200s-open-robot/blob/open-robot/wyze-local/docs/15-arm-validation.md) for the isolated packaging test. The stock installation steps above use the legacy socket and do not launch the native pair.

## Reverting to Stock

```sh
/etc/init.d/valetudo disable
/etc/init.d/valetudo stop
rm -f /etc/init.d/valetudo /etc/valetudo/start
rm -f /overlay/usr/sbin/wyzeIOTserver
sync && reboot
```
