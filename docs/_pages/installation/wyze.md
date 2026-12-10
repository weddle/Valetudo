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

## Reverting to Stock

```sh
/etc/init.d/valetudo disable
/etc/init.d/valetudo stop
rm -f /etc/init.d/valetudo /etc/valetudo/start
rm -f /overlay/usr/sbin/wyzeIOTserver
sync && reboot
```
