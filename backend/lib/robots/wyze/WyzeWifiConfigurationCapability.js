"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const {spawn, execFile} = require("node:child_process");
const {promisify} = require("node:util");
const run = promisify(execFile);
const deriveKey = promisify(crypto.pbkdf2);
const changing = new Set();
const LinuxWifiConfigurationCapability = require("../common/linuxCapabilities/LinuxWifiConfigurationCapability");
const Tools = require("../../utils/Tools");
const ValetudoWifiConfiguration = require("../../entities/core/ValetudoWifiConfiguration");
const ValetudoWifiStatus = require("../../entities/core/ValetudoWifiStatus");

const WPA_SOCK_DIR = "/etc/wifi/sockets";
const WYZE_WIFI_FILE = "/mnt/UDISK/WYZE_WIFI";
const WYZE_WIFI_TRIGGER = "/tmp/wifi_config";

async function wpaCli(iface, args) {
    try {
        const {stdout} = await run("wpa_cli", ["-p", WPA_SOCK_DIR, "-i", iface, ...args], {timeout: 5000});
        return stdout.trim();
    } catch {
        throw new Error("wpa_cli " + args[0] + " failed");
    }
}

async function isApMode() {
    const {stdout} = await run("ps", [], {timeout: 2000});
    return /\bhostapd\b/.test(stdout);
}

// Keep rollback independent of the parent process. Pass the script directly
// so a later attempt cannot replace a running watchdog's instructions.
function handoff(script, iface) {
    return new Promise((resolve, reject) => {
        const child = spawn("/bin/sh", ["-c", script], {detached: true, stdio: "ignore", cwd: "/tmp"});
        child.once("error", reject);
        child.once("exit", () => changing.delete(iface));
        child.once("spawn", () => {
            child.unref();
            resolve();
        });
    });
}

class WyzeWifiConfigurationCapability extends LinuxWifiConfigurationCapability {
    /**
     * @param {object} options
     * @param {import("../../core/ValetudoRobot")} options.robot
     * @param {string} [options.networkInterface]
     * @param {boolean} [options.testRollback]
     * @param {number} [options.testRollbackSeconds]
     */
    constructor(options) {
        super({...options, networkInterface: options.networkInterface ?? "wlan0"});
        this.testRollback = options.testRollback !== false;
        this.testRollbackSeconds = options.testRollbackSeconds ?? 90;
    }

    async getWifiStatus() {
        const iwOutput = await run("iw", ["dev", this.networkInterface, "link"], {encoding: "utf8", timeout: 5000});
        const wifiStatus = this.parseIwStdout(iwOutput.stdout || "");
        if (wifiStatus.state === ValetudoWifiStatus.STATE.CONNECTED) {
            wifiStatus.details.ips = Tools.GET_CURRENT_HOST_IP_ADDRESSES().sort().filter(ip => ip !== "127.0.0.1" && ip !== "::1");
        }
        return wifiStatus;
    }

    async setWifiConfiguration(wifiConfig) {
        const iface = this.networkInterface;
        if (!/^[a-zA-Z0-9_.-]+$/.test(iface) || !Number.isSafeInteger(this.testRollbackSeconds) ||
            this.testRollbackSeconds < 0) {
            throw new Error("Invalid Wi-Fi watchdog settings");
        }
        if (changing.has(iface)) {
            throw new Error("Wi-Fi configuration already in progress");
        }
        changing.add(iface);
        try {
            await this.#configure(wifiConfig);
        } catch (error) {
            changing.delete(iface);
            throw error;
        }
    }

    async #configure(wifiConfig) {
        const ssid = wifiConfig?.ssid;
        const creds = wifiConfig?.credentials;
        if (typeof ssid !== "string" || Buffer.byteLength(ssid, "utf8") < 1 || Buffer.byteLength(ssid, "utf8") > 32) {
            throw new Error("Invalid Wi-Fi SSID (must be 1–32 UTF-8 bytes)");
        }
        if (creds?.type !== ValetudoWifiConfiguration.CREDENTIALS_TYPE.WPA2_PSK) {
            throw new Error("Only WPA2-PSK credentials are supported");
        }
        const password = creds?.typeSpecificSettings?.password;
        if (typeof password !== "string" || password.length < 8 || password.length > 63) {
            throw new Error("Invalid WPA2-PSK password (must be 8–63 characters)");
        }

        const iface = this.networkInterface;

        // Cloud-free AP provisioning handoff to wifiManager State 2 -> State 3 (0x154a4)
        if (await isApMode()) {
            if (/["\r\n\0]/.test(ssid) || /["\r\n\0]/.test(password)) {
                throw new Error("AP provisioning SSID and password cannot contain quotes or newlines");
            }
            const tmpFile = `${WYZE_WIFI_FILE}.tmp.${process.pid}`;
            const content = `ssid="${ssid}"\npsk="${password}"\n`;
            const fd = await fs.open(tmpFile, "w", 0o600);
            try {
                await fd.writeFile(content, "utf8");
                await fd.sync();
            } finally {
                await fd.close();
            }
            await fs.rename(tmpFile, WYZE_WIFI_FILE);
            await fs.writeFile(WYZE_WIFI_TRIGGER, "", {mode: 0o600});

            const apWatchdog = [
                "#!/bin/sh",
                `IFACE="${iface}"`,
                `SOCK="${WPA_SOCK_DIR}"`,
                "get_ip() { /sbin/ip -4 addr show dev \"$IFACE\" 2>/dev/null | awk '$1 == \"inet\" {split($2,a,\"/\"); print a[1]; exit}'; }",
                "for i in $(seq 1 45); do",
                "  ST=$(wpa_cli -p \"$SOCK\" -i \"$IFACE\" status 2>/dev/null | awk -F= '$1==\"wpa_state\"{print $2; exit}')",
                "  IP=$(get_ip)",
                "  if [ \"$ST\" = \"COMPLETED\" ] && [ -n \"$IP\" ]; then",
                "    iw dev \"$IFACE\" set power_save off >/dev/null 2>&1 || true",
                "    exit 0",
                "  fi",
                "  sleep 1",
                "done",
                ""
            ].join("\n");
            return handoff(apWatchdog, iface);
        }

        // Station mode: hex SSID + PBKDF2 hex PSK in wpa_supplicant RAM with 30s failure auto-rollback
        const hexSsid = Buffer.from(ssid, "utf8").toString("hex");
        const hexPsk = (await deriveKey(password, ssid, 4096, 32, "sha1")).toString("hex");

        const networks = await wpaCli(iface, ["list_networks"]);
        const currentId = networks.split("\n").slice(1).map(row => row.split("\t"))
            .find(columns => columns[3]?.includes("[CURRENT]"))?.[0];
        if (!/^\d+$/.test(currentId ?? "")) {
            throw new Error("No current Wi-Fi network for rollback");
        }

        const newIdRaw = await wpaCli(iface, ["add_network"]);
        if (!/^\d+$/.test(newIdRaw) || newIdRaw === currentId) {
            throw new Error("Unexpected wpa_cli add_network ID");
        }
        const newId = newIdRaw;

        try {
            for (const cmd of [
                ["set_network", newId, "ssid", hexSsid],
                ["set_network", newId, "key_mgmt", "WPA-PSK"],
                ["set_network", newId, "psk", hexPsk],
                ["set_network", newId, "scan_ssid", "1"],
            ]) {
                if (await wpaCli(iface, cmd) !== "OK") {
                    throw new Error(`wpa_cli ${cmd[2]} rejected`);
                }
            }
        } catch (err) {
            try {
                await wpaCli(iface, ["remove_network", newId]);
            } catch { /* ignore cleanup error */ }
            throw err;
        }

        const rollbackSec = this.testRollback ? this.testRollbackSeconds : 0;
        const script = [
            "#!/bin/sh",
            `IFACE="${iface}"`,
            `CUR_ID="${currentId}"`,
            `NEW_ID="${newId}"`,
            `ROLLBACK_SEC="${rollbackSec}"`,
            `SOCK="${WPA_SOCK_DIR}"`,
            "get_ip() { /sbin/ip -4 addr show dev \"$IFACE\" 2>/dev/null | awk '$1 == \"inet\" {split($2,a,\"/\"); print a[1]; exit}'; }",
            "rollback() {",
            "  wpa_cli -p \"$SOCK\" -i \"$IFACE\" select_network \"$CUR_ID\" >/dev/null 2>&1 || true",
            "  wpa_cli -p \"$SOCK\" -i \"$IFACE\" remove_network \"$NEW_ID\" >/dev/null 2>&1 || true",
            "  /etc/wifi/udhcpc_wlan0 restart >/dev/null 2>&1 || true",
            "  iw dev \"$IFACE\" set power_save off >/dev/null 2>&1 || true",
            "}",
            "wpa_cli -p \"$SOCK\" -i \"$IFACE\" select_network \"$NEW_ID\" >/dev/null 2>&1",
            "iw dev \"$IFACE\" set power_save off >/dev/null 2>&1 || true",
            "OK=0",
            "for i in $(seq 1 30); do",
            "  STATUS=$(wpa_cli -p \"$SOCK\" -i \"$IFACE\" status 2>/dev/null)",
            "  ST=$(echo \"$STATUS\" | awk -F= '$1==\"wpa_state\"{print $2; exit}')",
            "  ACTIVE=$(echo \"$STATUS\" | awk -F= '$1==\"id\"{print $2; exit}')",
            "  CUR_IP=$(get_ip)",
            "  if [ \"$ST\" = \"COMPLETED\" ] && [ \"$ACTIVE\" = \"$NEW_ID\" ] && [ -n \"$CUR_IP\" ]; then OK=1; break; fi",
            "  if [ \"$i\" = \"10\" ] && [ \"$ST\" = \"COMPLETED\" ]; then /etc/wifi/udhcpc_wlan0 restart >/dev/null 2>&1 || true; fi",
            "  sleep 1",
            "done",
            "if [ \"$OK\" != \"1\" ]; then",
            "  rollback",
            "  exit 1",
            "fi",
            "if [ \"$ROLLBACK_SEC\" -gt 0 ]; then",
            "  sleep \"$ROLLBACK_SEC\"",
            "  rollback",
            "else",
            "  if ! wpa_cli -p \"$SOCK\" -i \"$IFACE\" save_config 2>/dev/null | grep -qx OK; then",
            "    rollback",
            "    exit 1",
            "  fi",
            "fi",
            ""
        ].join("\n");

        try {
            await handoff(script, iface);
        } catch (err) {
            await wpaCli(iface, ["remove_network", newId]).catch(() => {});
            throw err;
        }
    }
}

module.exports = WyzeWifiConfigurationCapability;
