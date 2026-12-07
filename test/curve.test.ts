/**
 * The dimming_curve device option: a level asked for goes out through the curve, a level
 * the dimmer reports comes back through it, and the level we sent is published as the
 * level asked for (no rounding drift).
 */

import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

import {DIMMING_CURVE_OPTION, HA_PROFILE} from "../src/core/constants";
import {curveExponent, curveIn, curveOut} from "../src/devices/dimming";
import {SETTINGS_READ_KEY} from "../src/devices/dm";
import {buildDefinitions} from "../src/z2m/definitions";
import {Rig, tick} from "./rig";

let rig: Rig;
const APD = "0x000fff00000000c1";
const DIM = "0x000fff00000000c2";

beforeEach(() => {
    vi.useFakeTimers();
    rig = new Rig();
});

afterEach(() => {
    rig.stop();
    vi.useRealTimers();
});

const set = (ieee: string, message: Record<string, unknown>) => rig.runtime.set(ieee, "brightness", message.brightness, {message});
const zclLevel = (from: number) => rig.transport.sent.slice(from).find((s) => s.frame.profile === HA_PROFILE && s.frame.cluster === 0x0008)?.frame.data[3];

async function send(ieee: string, message: Record<string, unknown>): Promise<number | undefined> {
    const from = rig.transport.sent.length;
    const p = set(ieee, message);
    await tick(100);
    await p;
    return zclLevel(from);
}

describe("curve maths", () => {
    it("is the identity when linear, and 0 stays 0", () => {
        for (const l of [0, 1, 3, 64, 128, 254]) expect(curveOut(l, 1)).toBe(l);
        expect(curveOut(0, 2)).toBe(0);
        expect(curveIn(0, 2)).toBe(0);
    });

    it("gives the dim end more of the range: strong sends 50 % as 25 %, soft as about 35 %", () => {
        expect(curveOut(127, 2)).toBe(64);
        expect(curveOut(127, 1.5)).toBe(90);
        expect(curveOut(254, 2)).toBe(254);
    });

    it("never sends a lit level below 1 %", () => {
        expect(curveOut(1, 2)).toBe(3);
        expect(curveOut(3, 1.5)).toBe(3);
    });

    it("goes back to about the level asked for", () => {
        for (const l of [30, 64, 127, 191, 254]) expect(Math.abs(curveIn(curveOut(l, 2), 2) - l)).toBeLessThanOrEqual(3);
    });

    it("reads the option, unknown values as linear", () => {
        expect(curveExponent(undefined)).toBe(1);
        expect(curveExponent("linear")).toBe(1);
        expect(curveExponent("soft")).toBe(1.5);
        expect(curveExponent("strong")).toBe(2);
        expect(curveExponent("bogus")).toBe(1);
    });
});

describe("dimming_curve on a C4-APD120", () => {
    beforeEach(() => {
        rig.add(APD, "C4-APD120", {options: {[DIMMING_CURVE_OPTION]: "strong"}});
        rig.store.set(APD, SETTINGS_READ_KEY, 1);
        rig.start();
    });

    it("sends the level through the curve and publishes the level asked for", async () => {
        expect(await send(APD, {state: "ON", brightness: 127})).toBe(64);
        // The dimmer reports where it went: 25 % (= 64 on 0-254).
        rig.ascii(APD, "0t0101 sa c4.dmx.ls 00 00 19 007d 013f 001c 0028 02bb 07d0 0000");
        await tick(3_000);
        expect(rig.last(APD)).toMatchObject({state: "ON", brightness: 127});
    });

    it("maps a level the paddle set back through the curve", async () => {
        rig.ascii(APD, "0t0102 sa c4.dmx.ls 00 00 19 007d 013f 001c 0028 02bb 07d0 0000");
        await tick(3_000);
        expect(Number(rig.last(APD).brightness)).toBeGreaterThan(124);
        expect(Number(rig.last(APD).brightness)).toBeLessThan(130);
    });

    it("fades through the curve when a transition is asked for", async () => {
        const from = rig.texts().length;
        const p = set(APD, {brightness: 127, transition: 2});
        await tick(100);
        await p;
        // 64 / 254 = 25 % = 0x19.
        expect(rig.texts(from)).toEqual([expect.stringMatching(/c4\.dm\.rtl 00 19 000007d0$/)]);
    });

    it("is linear without the option", async () => {
        const fake = rig.devices.get(APD);
        if (fake) fake.options = {};
        expect(await send(APD, {state: "ON", brightness: 127})).toBe(127);
    });
});

describe("dimming_curve on a C4-V-FPD120 (levels in percent)", () => {
    beforeEach(() => {
        rig.add(DIM, "C4-V-FPD120", {options: {[DIMMING_CURVE_OPTION]: "soft"}});
        rig.store.set(DIM, SETTINGS_READ_KEY, 1);
        rig.start();
    });

    it("sends 50 % as about 35 %", async () => {
        expect(await send(DIM, {state: "ON", brightness: 127})).toBe(35);
    });
});

describe("dimming_curve option", () => {
    it.each(["C4-APD120", "C4-V-FPD120", "C4-V-ODIM120", "C4-KD120"])("is offered on a %s", (model) => {
        const d = buildDefinitions().find((x: {model: string}) => x.model === model);
        expect(d.options.map((o: {name: string}) => o.name)).toContain(DIMMING_CURVE_OPTION);
    });

    it("is not offered on a switch", () => {
        const d = buildDefinitions().find((x: {model: string}) => x.model === "C4-V-SW120277");
        expect(d.options.map((o: {name: string}) => o.name)).not.toContain(DIMMING_CURVE_OPTION);
    });
});
