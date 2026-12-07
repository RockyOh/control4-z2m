/**
 * Min / max calibration from the power draw: the analysis rules, and a whole run on an
 * APD120 whose power polls a fake load answers (watts from the last level sent).
 */

import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

import {CALIBRATE_KEY, CALIBRATION_KEY, DIMMING_CURVE_OPTION, HA_PROFILE} from "../src/core/constants";
import {analyse, CALIBRATION_STEPS, summary} from "../src/devices/calibrate";
import {SETTINGS_READ_KEY} from "../src/devices/dm";
import {buildDefinitions} from "../src/z2m/definitions";
import {Rig, tick} from "./rig";

/** An LED load like the theater cans (2026-12-07): flat above about 55 %, 3 W at the bottom. */
const led = (pct: number) => Math.round(Math.min(40, 3 + pct * 0.7));
const incandescent = (pct: number) => Math.round(pct * 0.6);
const points = (f: (pct: number) => number): Array<[number, number]> => CALIBRATION_STEPS.map((p) => [p, f(p)]);

describe("calibration analysis", () => {
    it("puts max where an LED load goes flat and min where it draws 5 % of full", () => {
        expect(analyse(points(led))).toEqual({min: 1, max: 55, full: 40});
    });

    it("keeps max at 100 for a load with no flat top", () => {
        const r = analyse(points(incandescent));
        expect(r?.max).toBe(100);
        // 5 % of 60 W = 3 W: 5 % draws 3 W.
        expect(r?.min).toBe(5);
    });

    it("puts min above a dropout to 0 W", () => {
        const r = analyse(points((p) => (p < 8 ? 0 : led(p))));
        expect(r?.min).toBe(8);
    });

    it("takes the first lit percent after a dropout, even below 5 % of full (theater/main 2026-12-07)", () => {
        const main: Array<[number, number]> = [
            [1, 0],
            [2, 0],
            [3, 0],
            [5, 0],
            [8, 0],
            [10, 0],
            [11, 1],
            [15, 1],
            [20, 4],
            [25, 7],
            [30, 11],
            [35, 16],
            [40, 20],
            [45, 24],
            [50, 29],
            [55, 33],
            [60, 37],
            [70, 40],
            [80, 39],
            [90, 39],
            [100, 39],
        ];
        expect(analyse(main)).toEqual({min: 11, max: 70, full: 40});
        const seating: Array<[number, number]> = [
            [1, 0],
            [10, 0],
            [15, 0],
            [16, 2],
            [20, 3],
            [25, 5],
            [30, 7],
            [40, 13],
            [50, 19],
            [60, 24],
            [70, 27],
            [80, 27],
            [100, 26],
        ];
        expect(analyse(seating)).toEqual({min: 16, max: 70, full: 27});
    });

    it("says nothing for a load too small to measure", () => {
        expect(analyse(points(() => 2))).toBeUndefined();
        expect(
            summary(
                points(() => 2),
                undefined,
            ),
        ).toMatch(/^load too small to measure \| 1:2 /);
    });

    it("keeps min at least 10 below max", () => {
        const r = analyse([
            [1, 0],
            [20, 0],
            [25, 40],
            [100, 40],
        ]);
        expect(r).toEqual({min: 15, max: 25, full: 40});
    });

    it("fits a full table in an HA state (255 characters)", () => {
        expect(summary(points(led), analyse(points(led))).length).toBeLessThanOrEqual(255);
    });
});

describe("calibration run on a C4-APD120", () => {
    let rig: Rig;
    const APD = "0x000fff00000000d1";
    let level = 0;

    beforeEach(() => {
        vi.useFakeTimers();
        rig = new Rig();
        rig.add(APD, "C4-APD120", {options: {[DIMMING_CURVE_OPTION]: "strong"}});
        rig.store.set(APD, SETTINGS_READ_KEY, 1);
        rig.store.set(APD, "min_brightness", 14);
        rig.store.set(APD, "max_brightness", 70);
        rig.start();
        level = 0;
    });

    afterEach(() => {
        rig.stop();
        vi.useRealTimers();
    });

    /** Answers power polls from the last ZCL level sent, until the run publishes its result. */
    async function runUntilDone(load: (pct: number) => number): Promise<void> {
        let answered = rig.transport.sent.length;
        for (let i = 0; i < 400; i++) {
            await tick(250);
            const fresh = rig.transport.sent.slice(answered);
            answered = rig.transport.sent.length;
            for (const s of fresh) {
                if (s.frame.profile === HA_PROFILE && s.frame.cluster === 0x0008) level = s.frame.data[3];
                const m = /^0g([0-9a-f]{4}) c4\.dmx\.pwr$/.exec(s.text);
                if (m) {
                    const w = load(Math.round((level * 100) / 254));
                    rig.ascii(APD, `0r${m[1]} 000 c4.dmx.pwr 0078 0100 ${w.toString(16).padStart(4, "0")} 0030 03e8 0016 0000`);
                }
            }
            const text = rig.last(APD)[CALIBRATION_KEY];
            if (typeof text === "string" && text !== "running") return;
        }
        throw new Error("calibration did not finish");
    }

    const tvWrites = (from = 0) => rig.texts(from).filter((t) => /c4\.dm\.tv 00 0[68] /.test(t));

    it("measures, reports, and puts min / max and the light back (report only)", async () => {
        const from = rig.texts().length;
        const r = await rig.runtime.set(APD, CALIBRATE_KEY, "measure", {message: {[CALIBRATE_KEY]: "measure"}});
        expect(r).toEqual({[CALIBRATION_KEY]: "running"});
        await runUntilDone(led);
        const last = rig.last(APD);
        expect(last[CALIBRATION_KEY]).toMatch(/^min 1 max 55 full 40W \| 1:4 2:4 3:5 /);
        expect(last).toMatchObject({calibration_min: 1, calibration_max: 55});
        // Opened to 1-100, then put back to 14 / 70.
        expect(tvWrites(from).map((t) => t.replace(/^0s[0-9a-f]{4} /, ""))).toEqual([
            "c4.dm.tv 00 08 00000001",
            "c4.dm.tv 00 06 00000064",
            "c4.dm.tv 00 08 0000000e",
            "c4.dm.tv 00 06 00000046",
        ]);
        // The light was off: it is off again.
        expect(level).toBe(0);
    });

    it("writes the result with measure_and_apply", async () => {
        const from = rig.texts().length;
        await rig.runtime.set(APD, CALIBRATE_KEY, "measure_and_apply", {message: {[CALIBRATE_KEY]: "measure_and_apply"}});
        await runUntilDone(led);
        expect(
            tvWrites(from)
                .slice(2)
                .map((t) => t.replace(/^0s[0-9a-f]{4} /, "")),
        ).toEqual(["c4.dm.tv 00 08 00000001", "c4.dm.tv 00 06 00000037"]);
        expect(rig.last(APD)).toMatchObject({min_brightness: 1, max_brightness: 55});
    });

    it("probes 1 % at a time across a dropout, so min is the first lit percent", async () => {
        // Off (0 W) up to 17 %, lit from 18 %: the coarse steps see 15 off and 20 lit.
        const dropout = (p: number) => (p < 18 ? 0 : led(p));
        await rig.runtime.set(APD, CALIBRATE_KEY, "measure", {message: {}});
        await runUntilDone(dropout);
        expect(rig.last(APD)[CALIBRATION_KEY]).toMatch(/ 15:0 16:0 17:0 18:16 20:17 /);
        expect(rig.last(APD).calibration_min).toBe(18);
    });

    it("applies the last run's result with apply_last", async () => {
        await expect(rig.runtime.set(APD, CALIBRATE_KEY, "apply_last", {message: {}})).rejects.toThrow(/run measure first/);
        await rig.runtime.set(APD, CALIBRATE_KEY, "measure", {message: {}});
        await runUntilDone(led);
        const from = rig.texts().length;
        const p = rig.runtime.set(APD, CALIBRATE_KEY, "apply_last", {message: {}});
        await tick(100);
        expect(await p).toEqual({min_brightness: 1, max_brightness: 55});
        // The last two writes (the run's restore may still be re-sent by its read-back check).
        expect(
            tvWrites(from)
                .slice(-2)
                .map((t) => t.replace(/^0s[0-9a-f]{4} /, "")),
        ).toEqual(["c4.dm.tv 00 08 00000001", "c4.dm.tv 00 06 00000037"]);
    });

    it("runs one at a time", async () => {
        await rig.runtime.set(APD, CALIBRATE_KEY, "measure", {message: {}});
        expect(await rig.runtime.set(APD, CALIBRATE_KEY, "measure", {message: {}})).toEqual({[CALIBRATION_KEY]: "already running"});
        await runUntilDone(led);
    });

    it("refuses an unknown mode", async () => {
        await expect(rig.runtime.set(APD, CALIBRATE_KEY, "bogus", {message: {}})).rejects.toThrow(/calibrate must be one of/);
    });
});

describe("calibration exposes", () => {
    const def = (model: string) => buildDefinitions().find((d: {model: string}) => d.model === model);
    const names = (model: string) => {
        const d = def(model);
        const list = typeof d.exposes === "function" ? d.exposes({}) : d.exposes;
        return list.map((x: {property?: string; name?: string}) => x.property ?? x.name);
    };

    it.each(["C4-APD120", "C4-KD120"])("are on a %s (it meters power)", (model) => {
        expect(names(model)).toEqual(expect.arrayContaining([CALIBRATE_KEY, CALIBRATION_KEY, "calibration_min", "calibration_max"]));
    });

    it("are not on an Essential dimmer (no power meter)", () => {
        expect(names("C4-V-FPD120")).not.toContain(CALIBRATE_KEY);
    });
});
