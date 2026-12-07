import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

import {PROFILE_NETWORK} from "../src/core/constants";
import {CONGESTION_ENTER, CONGESTION_EXIT_WINDOW} from "../src/core/runtime";
import {DeliveryError, Rig, tick} from "./rig";

let rig: Rig;
const MODEL = "c4:control4_light:C4-APD120";
const N = 40;
const ids = Array.from({length: N}, (_, i) => `0x000fff00000001${i.toString(16).padStart(2, "0")}`);

beforeEach(() => {
    vi.useFakeTimers();
    rig = new Rig();
    for (const id of ids) rig.add(id, "C4-APD120");
});

afterEach(() => {
    rig.stop();
    vi.useRealTimers();
});

const failIdentities = () => {
    rig.transport.failWith = (frame) => (frame.profile === PROFILE_NETWORK ? new DeliveryError("delivery failed", "failed") : undefined);
};

/** Every device checks in once, spread over `ms`. */
async function round(ms = 60_000): Promise<void> {
    for (const id of ids) {
        rig.checkin(id, MODEL);
        await tick(ms / ids.length);
    }
}

describe("runtime: congestion mode", () => {
    it(`starts after ${CONGESTION_ENTER} undelivered check-in replies in 2 min, and then stops retries, route refreshes and auto-reboots`, async () => {
        rig.start(true);
        failIdentities();
        await round();
        await tick(20_000);
        expect(rig.runtime.congested()).toBe(true);
        expect(rig.log.lines.filter((l) => l.startsWith("warning: Control4: the mesh is congested"))).toHaveLength(1);
        expect(rig.statusChanges).toBeGreaterThan(0);
        const mtorrs = rig.transport.mtorrs.length;
        const rediscovers = rig.rediscovered.length;
        await round();
        await tick(20_000);
        expect(rig.runtime.checkins.retries_skipped).toBeGreaterThanOrEqual(N);
        expect(rig.transport.mtorrs.length).toBe(mtorrs);
        expect(rig.rediscovered.length).toBe(rediscovers);
        // Each check-in still gets its one reply.
        expect(rig.runtime.checkins.answered).toBe(2 * N);
    });

    it("ends once the replies get through again for 5 min", async () => {
        rig.start(true);
        failIdentities();
        await round();
        expect(rig.runtime.congested()).toBe(true);
        rig.transport.failWith = undefined;
        await round();
        await tick(CONGESTION_EXIT_WINDOW);
        expect(rig.runtime.congested()).toBe(false);
        expect(rig.log.lines.some((l) => l.includes("the mesh has settled after"))).toBe(true);
        expect(rig.runtime.congestedSeconds()).toBeUndefined();
    });

    it("is not entered by a few undelivered replies", async () => {
        rig.start(true);
        let left = 10;
        rig.transport.failWith = (frame) => (frame.profile === PROFILE_NETWORK && left-- > 0 ? new DeliveryError("delivery failed", "failed") : undefined);
        await round();
        await tick(30_000);
        expect(rig.runtime.congested()).toBe(false);
    });
});
