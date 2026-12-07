import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

import {PROFILE_NETWORK} from "../src/core/constants";
import {SSCP_OPTION} from "../src/core/runtime";
import {buildSscpFrame, SSCP_BROADCAST, SSCP_RESEND_GAP, SSCP_START_DELAY} from "../src/core/sscp";
import {Rig, tick} from "./rig";

let rig: Rig;
const APD = "0x000fff0000000002";
const OUTLET = "0x000fff0000000005";
const SR260 = "0x000fff0000000003";

beforeEach(() => {
    vi.useFakeTimers();
    rig = new Rig();
});

afterEach(() => {
    rig.stop();
    vi.useRealTimers();
});

/** A device's network settings report, as a Core5's routers send it (captured 2026-12-06). */
function settingsReport(ieee: string, announceWindow: number, channel = 25, mtorr = 300): void {
    const data = Buffer.from([
        0x18,
        0x01,
        0x0a,
        ...[0x12, 0x00, 0x41, 0x02, 0x00, 0x00],
        ...[0x00, 0x00, 0x20, 0x02],
        ...[0x01, 0x00, 0x21, announceWindow & 0xff, announceWindow >> 8],
        ...[0x02, 0x00, 0x21, mtorr & 0xff, mtorr >> 8],
        ...[0x03, 0x00, 0x20, 0x01],
        ...[0x0c, 0x00, 0x20, channel],
        ...[0x13, 0x00, 0x28, 0xaf],
        ...[0x14, 0x00, 0x20, 0xfe],
    ]);
    rig.inject(ieee, PROFILE_NETWORK, data, false);
}

const afterStart = () => tick(SSCP_START_DELAY + 12_000);

describe("SSCP frame", () => {
    it("is byte for byte what a Core5 broadcasts", () => {
        // Core5 zap log 2026-12-06 03:03:50: announce window 291, MTORR 300, channel 24.
        expect(buildSscpFrame(0x01, 24).toString("hex")).toBe("100105030020010200212c0101002123010c002018");
        expect(buildSscpFrame(0x00, 24, 31).toString("hex")).toBe("100005030020010200212c010100211f000c002018");
    });
});

describe("runtime: network settings (SSCP)", () => {
    it("broadcasts them twice after the start, on endpoint 0xC4, with the network's channel", async () => {
        rig.add(APD, "C4-APD120");
        rig.start(true);
        await tick(SSCP_START_DELAY - 1_000);
        expect(rig.transport.broadcasts).toEqual([]);
        await afterStart();
        expect(rig.transport.broadcasts).toHaveLength(2);
        const [b] = rig.transport.broadcasts;
        expect(b.destination).toBe(SSCP_BROADCAST);
        expect(b.frame).toMatchObject({profile: 0xc25d, cluster: 0x0001, srcEp: 0xc4, dstEp: 0xc4});
        expect(b.frame.data.toString("hex")).toBe(buildSscpFrame(0x01, 25).toString("hex"));
        expect(rig.transport.broadcasts[1].frame.data[1]).toBe(0x02);
        expect(rig.runtime.sscp.sent).toBe(2);
    });

    it("waits for the network's channel", async () => {
        rig.channel = undefined;
        rig.start(true);
        await afterStart();
        expect(rig.transport.broadcasts).toEqual([]);
        rig.channel = 20;
        await tick(31_000);
        expect(rig.transport.broadcasts.map((b) => b.frame.data.at(-1))).toEqual([20, 20]);
    });

    it("is off with device_options control4_sscp: false", async () => {
        rig.globalOptions[SSCP_OPTION] = false;
        rig.add(APD, "C4-APD120");
        rig.start(true);
        await afterStart();
        settingsReport(APD, 31);
        await tick(SSCP_RESEND_GAP + 5_000);
        expect(rig.transport.broadcasts).toEqual([]);
    });

    it("broadcasts again when a router reports other settings, at most once in SSCP_RESEND_GAP", async () => {
        rig.add(APD, "C4-APD120");
        rig.start(true);
        await afterStart();
        expect(rig.transport.broadcasts).toHaveLength(2);
        settingsReport(APD, 291);
        await tick(SSCP_RESEND_GAP);
        expect(rig.transport.broadcasts).toHaveLength(2); // it already has them
        settingsReport(APD, 31);
        await tick(5_000);
        expect(rig.transport.broadcasts).toHaveLength(4); // the gap since the last one has passed
        settingsReport(APD, 31);
        settingsReport(APD, 31);
        await tick(SSCP_RESEND_GAP - 10_000);
        expect(rig.transport.broadcasts).toHaveLength(4);
        await tick(15_000);
        expect(rig.transport.broadcasts).toHaveLength(6);
        expect(rig.runtime.sscp.mismatched.has(APD)).toBe(true);
        settingsReport(APD, 291);
        expect(rig.runtime.sscp.mismatched.has(APD)).toBe(false);
    });

    it("does not broadcast for a sleeping remote's report (it reads the values instead)", async () => {
        rig.add(SR260, "C4-SR260", {type: "EndDevice"});
        rig.start(true);
        await afterStart();
        settingsReport(SR260, 600);
        await tick(SSCP_RESEND_GAP + 5_000);
        expect(rig.transport.broadcasts).toHaveLength(2);
    });

    it("does not take the settings report's attribute 0x0000 as an outlet's state", async () => {
        rig.add(OUTLET, "LOZ-5S1-W");
        rig.start(true);
        const before = rig.published.length;
        settingsReport(OUTLET, 291);
        await tick(10);
        expect(rig.published.slice(before).filter((p) => p.ieee === OUTLET && Object.keys(p.payload).some((k) => k.startsWith("state")))).toEqual([]);
    });

    it("skips the broadcast when the radio cannot", async () => {
        rig.transport.broadcastOk = false;
        rig.start(true);
        await afterStart();
        expect(rig.runtime.sscp.sent).toBe(0);
    });
});
