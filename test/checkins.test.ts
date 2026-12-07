import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

import {PROFILE_NETWORK, QUIET_CHECKINS_OPTION} from "../src/core/constants";
import {QUIET_IDENTITY_REFRESH} from "../src/core/runtime";
import {DeliveryError, Rig, tick} from "./rig";

let rig: Rig;
const APD = "0x000fff0000000002";
const MODEL = "c4:control4_light:C4-APD120";

beforeEach(() => {
    vi.useFakeTimers();
    rig = new Rig();
});

afterEach(() => {
    rig.stop();
    vi.useRealTimers();
});

const identities = () => rig.transport.sent.filter((s) => s.frame.profile === PROFILE_NETWORK).length;

async function checkins(n: number, gap = 60_000): Promise<void> {
    for (let i = 0; i < n; i++) {
        rig.checkin(APD, MODEL);
        await tick(gap);
    }
}

describe("runtime: quiet_checkins (answer like a Control4 controller)", () => {
    it("is off by default: every check-in is answered", async () => {
        rig.add(APD, "C4-APD120");
        rig.start(true);
        await checkins(5);
        expect(identities()).toBe(5);
        expect(rig.runtime.checkins).toMatchObject({answered: 5, quiet: 0});
    });

    it("on: answers the first check-in, then one an hour", async () => {
        rig.add(APD, "C4-APD120", {options: {[QUIET_CHECKINS_OPTION]: true}});
        rig.start(true);
        await checkins(5);
        expect(identities()).toBe(1);
        expect(rig.runtime.checkins).toMatchObject({answered: 1, quiet: 4});
        await tick(QUIET_IDENTITY_REFRESH);
        await checkins(1);
        expect(identities()).toBe(2);
    });

    it("on: answers every check-in while the identity has not been delivered", async () => {
        rig.add(APD, "C4-APD120", {options: {[QUIET_CHECKINS_OPTION]: true}});
        rig.start(true);
        rig.transport.failWith = (frame) => (frame.profile === PROFILE_NETWORK ? new DeliveryError("delivery failed", "failed") : undefined);
        await checkins(3, 30_000);
        expect(rig.runtime.checkins.quiet).toBe(0);
        expect(rig.runtime.checkins.undelivered).toBeGreaterThan(0);
    });

    it("on: a re-join still gets its identity sends", async () => {
        rig.add(APD, "C4-APD120", {options: {[QUIET_CHECKINS_OPTION]: true}});
        rig.start(true);
        await checkins(1);
        const before = identities();
        rig.runtime.rejoined(APD);
        await tick(30_000);
        expect(identities()).toBe(before + 3);
    });

    it("on: still answers every read", async () => {
        rig.add(APD, "C4-APD120", {options: {[QUIET_CHECKINS_OPTION]: true}});
        rig.start(true);
        await checkins(1);
        rig.inject(APD, PROFILE_NETWORK, Buffer.from([0x00, 0x5a, 0x00, 0x08, 0x00, 0x09, 0x00]));
        await tick(1_000);
        rig.inject(APD, PROFILE_NETWORK, Buffer.from([0x00, 0x5b, 0x00, 0x08, 0x00, 0x09, 0x00]));
        await tick(1_000);
        expect(identities()).toBe(3);
    });

    it("leaves out a check-in while a retry of the last reply is under way", async () => {
        rig.add(APD, "C4-APD120");
        rig.start(true);
        let left = 1;
        rig.transport.failWith = (frame) => (frame.profile === PROFILE_NETWORK && left-- > 0 ? new DeliveryError("delivery failed", "failed") : undefined);
        rig.checkin(APD, MODEL);
        await tick(1_000);
        rig.checkin(APD, MODEL); // during the retry wait
        await tick(20_000);
        expect(rig.runtime.checkins.covered).toBe(1);
        expect(identities()).toBe(1); // the retry, delivered
    });
});
