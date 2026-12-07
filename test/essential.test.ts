/**
 * The Essential C4-V-SW120277 switch, C4-V-FPD120 dimmer, C4-V-ODIM120 outlet dimmer and
 * C4-V-OOSW120 outdoor outlet switch (its join and Gets, 2026-12-07).
 * The frames are the ones two bench units and an installed dimmer sent (2026-12-04); the
 * outlet dimmer's Get answers are the ones a unit gave (2026-12-05).
 */

import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

import {GENERIC_MODEL, HA_PROFILE} from "../src/core/constants";
import {SETTINGS_READ_DELAY, SETTINGS_READ_KEY} from "../src/devices/dm";
import {ESSENTIAL_READBACK_DELAY, EssentialDimmer, EssentialOutletDimmer, EssentialOutletSwitch, EssentialSwitch} from "../src/devices/essential";
import {buildDefinitions} from "../src/z2m/definitions";
import {Rig, tick} from "./rig";

let rig: Rig;
const SW = "0x000fff00000000f1";
const DIM = "0x000fff00000000f2";
const ODIM = "0x000fff00000000f3";
const OOSW = "0x000fff00000000f4";

beforeEach(() => {
    vi.useFakeTimers();
    rig = new Rig();
});

afterEach(() => {
    rig.stop();
    vi.useRealTimers();
});

const set = (ieee: string, key: string, value: unknown, message: Record<string, unknown> = {[key]: value}) => rig.runtime.set(ieee, key, value, {message});

const def = (model: string) => buildDefinitions().find((d: {model: string}) => d.model === model);
const zclSent = (from: number) => rig.transport.sent.slice(from).filter((s) => s.frame.profile === HA_PROFILE);
const settingsKnown = (ieee: string) => rig.store.set(ieee, SETTINGS_READ_KEY, 1);

describe("Essential models", () => {
    it.each([
        ["C4-V-SW120277", EssentialSwitch, "vsw120277"],
        ["C4-V-FPD120", EssentialDimmer, "vfpd120"],
        ["C4-V-ODIM120", EssentialOutletDimmer, "vodim120"],
        ["C4-V-OOSW120", EssentialOutletSwitch, "voosw120"],
    ])("adopts a %s from its check-in", async (model, cls, family) => {
        rig.add(SW, GENERIC_MODEL);
        rig.start();
        rig.checkin(SW, `c4:control4_light:${model}`);
        await tick(10);
        expect(rig.runtime.get(SW)).toBeInstanceOf(cls);
        expect(rig.runtime.get(SW)?.family).toBe(family);
    });
});

describe("C4-V-SW120277", () => {
    beforeEach(() => {
        rig.add(SW, "C4-V-SW120277");
        settingsKnown(SW);
        rig.zcl.set(SW, {genOnOff: {onOff: 1}});
        rig.start();
    });

    it("names wire 00 top and 01 bottom, with every gesture", () => {
        // A top tap, a bottom double tap, a top hold (the frames the bench switch sent).
        for (const f of ["sa c4.dmx.bp 00", "sa c4.dmx.sc 00", "sa c4.dmx.cc 00 01", "sa c4.dmx.bp 01", "sa c4.dmx.cc 01 02"]) rig.ascii(SW, `0t0001 ${f}`);
        for (const f of ["sa c4.dmx.bp 00", "sa c4.dmx.hc 00", "sa c4.dmx.hc 00", "sa c4.dmx.he 00"]) rig.ascii(SW, `0t0002 ${f}`);
        expect(rig.actions(SW)).toEqual(
            expect.arrayContaining(["top_press", "top_release", "top_single", "bottom_press", "bottom_double", "top_hold", "top_hold_release"]),
        );
    });

    it("takes its state from c4.dmx.tc", () => {
        rig.ascii(SW, "0tc164 sa c4.dmx.tc 00 0064");
        expect(rig.last(SW).state).toBe("ON");
        rig.ascii(SW, "0tc165 sa c4.dmx.tc 00 0000");
        expect(rig.last(SW).state).toBe("OFF");
    });

    it("switches with ZCL On/Off on EP1, no default response, and reads its state back", async () => {
        const from = rig.transport.sent.length;
        const p = set(SW, "state", "OFF");
        await tick(50);
        expect(await p).toEqual({state: "OFF"});
        const zcl = zclSent(from)[0];
        expect(zcl?.frame.cluster).toBe(0x0006);
        expect(zcl?.frame.dstEp).toBe(1);
        expect(zcl?.frame.data[0]).toBe(0x11);
        expect(zcl?.frame.data[2]).toBe(0x00);
        const reads = rig.zclReads.length;
        await tick(ESSENTIAL_READBACK_DELAY + 100);
        expect(rig.zclReads.length).toBe(reads + 1);
        // The fake says it stayed on: the read back wins.
        expect(rig.last(SW).state).toBe("ON");
    });

    it("follows a load-on / load-off tap even when its tc report is lost", () => {
        rig.ascii(SW, "0t0001 sa c4.dmx.cc 01 01");
        expect(rig.last(SW).state).toBe("OFF");
        rig.ascii(SW, "0t0002 sa c4.dmx.cc 00 01");
        expect(rig.last(SW).state).toBe("ON");
    });

    it("writes a button behaviour with c4.dmx.btn, and refuses momentary", async () => {
        const from = rig.texts().length;
        const p = set(SW, "top_button_behaviour", "event_only");
        await tick(50);
        expect(await p).toEqual({top_button_behaviour: "event_only"});
        expect(rig.cmds(from)).toContain("c4.dmx.btn 00 01 03");
        await expect(set(SW, "bottom_button_behaviour", "momentary")).rejects.toThrow(/not a behaviour an Essential button has/);
    });

    it("has a switch, top / bottom actions, behaviours and no power or LED keys", () => {
        const d = def("C4-V-SW120277");
        expect(d.zigbeeModel).toEqual(["C4-V-SW120277"]);
        const types = d.exposes.map((x: {type: string}) => x.type);
        expect(types).toContain("switch");
        const props = d.exposes.map((x: {property?: string; name?: string}) => x.property ?? x.name);
        expect(props).toEqual(expect.arrayContaining(["top_button_behaviour", "bottom_button_behaviour", "multiclick_time_1", "firmware_version"]));
        expect(props).not.toContain("power");
        expect(props).not.toContain("ambient_light");
        expect(props).not.toContain("tx_power");
    });
});

describe("C4-V-FPD120", () => {
    beforeEach(() => {
        rig.add(DIM, "C4-V-FPD120");
        settingsKnown(DIM);
        rig.start();
    });

    it("sends a ZCL level in percent, not 0-254", async () => {
        const from = rig.transport.sent.length;
        const p = set(DIM, "brightness", 76, {state: "ON", brightness: 76});
        await tick(100);
        await p;
        const zcl = zclSent(from)[0];
        expect(zcl?.frame.cluster).toBe(0x0008);
        // move_to_level_with_on_off: header (3) then the level: 76 / 254 = 30 %.
        expect(zcl?.frame.data[3]).toBe(30);
    });

    it("fades with an acknowledged 0i c4.dm.rtl for a transition", async () => {
        const from = rig.texts().length;
        const p = set(DIM, "brightness", 127, {brightness: 127, transition: 2});
        await tick(100);
        await p;
        expect(rig.texts(from)).toEqual([expect.stringMatching(/^0i[0-9a-f]{4} c4\.dm\.rtl 00 32 000007d0$/)]);
    });

    it("takes its level from c4.dmx.tc, mid-ramp too", async () => {
        rig.ascii(DIM, "0tf6f6 sa c4.dmx.tc 00 001e");
        expect(rig.last(DIM)).toMatchObject({state: "ON"});
        expect(Number(rig.last(DIM).brightness)).toBeGreaterThan(70);
        expect(Number(rig.last(DIM).brightness)).toBeLessThan(80);
        rig.ascii(DIM, "0tf701 sa c4.dmx.tc 00 0000");
        expect(rig.last(DIM).state).toBe("OFF");
    });

    it("has a light with brightness and the APD120's tv parameters, and no phase or power", () => {
        const d = def("C4-V-FPD120");
        expect(d.zigbeeModel).toEqual(["C4-V-FPD120"]);
        expect(d.exposes.map((x: {type: string}) => x.type)).toContain("light");
        const props = d.exposes.map((x: {property?: string; name?: string}) => x.property ?? x.name);
        expect(props).toEqual(expect.arrayContaining(["min_brightness", "max_brightness", "on_transition", "top_button_behaviour"]));
        expect(props).not.toContain("dimming_phase");
        expect(props).not.toContain("power");
    });
});

describe("C4-V-ODIM120", () => {
    beforeEach(() => {
        rig.add(ODIM, "C4-V-ODIM120");
        settingsKnown(ODIM);
        rig.start();
    });

    it("names its one button (wire 00) button_1, with every gesture", () => {
        for (const f of ["sa c4.dmx.bp 00", "sa c4.dmx.sc 00", "sa c4.dmx.cc 00 01"]) rig.ascii(ODIM, `0t0001 ${f}`);
        for (const f of ["sa c4.dmx.bp 00", "sa c4.dmx.hc 00", "sa c4.dmx.he 00"]) rig.ascii(ODIM, `0t0002 ${f}`);
        expect(rig.actions(ODIM)).toEqual(
            expect.arrayContaining(["button_1_press", "button_1_release", "button_1_single", "button_1_hold", "button_1_hold_release"]),
        );
        expect(rig.actions(ODIM).some((a: string) => a.startsWith("top_"))).toBe(false);
    });

    it("dims as the C4-V-FPD120: level from c4.dmx.tc, ZCL level in percent", async () => {
        rig.ascii(ODIM, "0tf6f6 sa c4.dmx.tc 00 0049");
        expect(rig.last(ODIM).state).toBe("ON");
        rig.ascii(ODIM, "0tf701 sa c4.dmx.tc 00 0000");
        expect(rig.last(ODIM).state).toBe("OFF");
        const from = rig.transport.sent.length;
        const p = set(ODIM, "brightness", 76, {state: "ON", brightness: 76});
        await tick(100);
        await p;
        expect(zclSent(from)[0]?.frame.data[3]).toBe(30);
    });

    it("has one button_behaviour (toggle from the factory), written on wire 00", async () => {
        expect(rig.runtime.get(ODIM)?.initialState()).toMatchObject({button_behaviour: "toggle"});
        const from = rig.texts().length;
        const p = set(ODIM, "button_behaviour", "event_only");
        await tick(50);
        expect(await p).toEqual({button_behaviour: "event_only"});
        expect(rig.cmds(from)).toContain("c4.dmx.btn 00 01 03");
        await expect(set(ODIM, "top_button_behaviour", "load_on")).rejects.toThrow();
    });

    it("has a light, button_1 actions and one behaviour, no top / bottom", () => {
        const d = def("C4-V-ODIM120");
        expect(d.zigbeeModel).toEqual(["C4-V-ODIM120"]);
        expect(d.exposes.map((x: {type: string}) => x.type)).toContain("light");
        const props = d.exposes.map((x: {property?: string; name?: string}) => x.property ?? x.name);
        expect(props).toEqual(expect.arrayContaining(["button_behaviour", "min_brightness", "on_transition", "multiclick_time_1", "firmware_version"]));
        expect(props).not.toContain("top_button_behaviour");
        expect(props).not.toContain("bottom_button_behaviour");
        expect(props).not.toContain("power");
    });
});

describe("Essential settings read", () => {
    it("reads the dimmer's tv table, tap windows, behaviours and versions once", async () => {
        const r = new Rig();
        try {
            r.add(DIM, "C4-V-FPD120");
            r.start();
            await tick(SETTINGS_READ_DELAY + 100);
            // What the installed dimmer answered (2026-12-04).
            const answers: Record<string, string> = {
                "c4.dm.is": "00 64 02ee 07d0 1388 1388 64 01 0f 00 0000",
                "c4.dmx.bmc 00": "01a1",
                "c4.dmx.bmc 01": "03e8",
                "c4.dmx.bmc 02": "0683",
                "c4.dmx.btn 00 01": "00",
                "c4.dmx.btn 01 01": "01",
                "c4.sy.fwv": "0.1.284",
                "c4.sy.blv": '"1.8.5"',
            };
            for (let i = 0; i < 20; i++) {
                const get = [...r.texts()].reverse().find((t) => t.startsWith("0g"));
                const prop = get?.replace(/^0g[0-9a-f]{4} /, "") ?? "";
                const value = answers[prop];
                if (value !== undefined) {
                    r.reply(DIM, value, prop.split(" ")[0]);
                    delete answers[prop];
                } else if (prop === "c4.sy.ri") r.reply(DIM, '"PWR HV "');
                await tick(200);
                if (!Object.keys(answers).length) break;
            }
            expect(answers).toEqual({});
            expect(r.last(DIM)).toMatchObject({
                default_on_brightness: 100,
                on_transition: 0.8,
                off_transition: 2,
                max_brightness: 100,
                min_brightness: 15,
                multiclick_time_1: 417,
                multiclick_time_3: 1667,
                top_button_behaviour: "load_on",
                bottom_button_behaviour: "load_off",
                firmware_version: "0.1.284",
            });
            expect(r.store.get(DIM, SETTINGS_READ_KEY)).toBeTypeOf("number");
        } finally {
            r.stop();
        }
    });

    it("reads the outlet dimmer's one button behaviour, not a bottom one", async () => {
        const r = new Rig();
        try {
            r.add(ODIM, "C4-V-ODIM120");
            r.start();
            await tick(SETTINGS_READ_DELAY + 100);
            // What the unit answered (2026-12-05, read-only Gets).
            const answers: Record<string, string> = {
                "c4.dm.is": "49 64 02ee 07d0 1388 1388 64 01 00 00 0000",
                "c4.dmx.bmc 00": "01a1",
                "c4.dmx.bmc 01": "03e8",
                "c4.dmx.bmc 02": "0683",
                "c4.dmx.btn 00 01": "02",
                "c4.sy.fwv": "1.1.13",
                "c4.sy.blv": "1.8.5",
            };
            for (let i = 0; i < 20; i++) {
                const get = [...r.texts()].reverse().find((t) => t.startsWith("0g"));
                const prop = get?.replace(/^0g[0-9a-f]{4} /, "") ?? "";
                const value = answers[prop];
                if (value !== undefined) {
                    r.reply(ODIM, value, prop.split(" ")[0]);
                    delete answers[prop];
                } else if (prop === "c4.sy.ri") r.reply(ODIM, '"PWR HV "');
                await tick(200);
                if (!Object.keys(answers).length) break;
            }
            expect(answers).toEqual({});
            expect(r.texts().some((t) => t.includes("c4.dmx.btn 01 01"))).toBe(false);
            expect(r.last(ODIM)).toMatchObject({button_behaviour: "toggle", firmware_version: "1.1.13", multiclick_time_1: 417});
        } finally {
            r.stop();
        }
    });
});

describe("Essential reads after a power cut", () => {
    it("queues the reads it is missing when it is next heard from (no device announce)", async () => {
        const r = new Rig();
        try {
            r.add(SW, "C4-V-SW120277");
            r.start();
            // Offline at start: every Get goes unanswered until the retries give up.
            await tick(15 * 60_000);
            const from = r.texts().length;
            r.ascii(SW, "0tbe36 sa c4.dmx.tc 00 0064");
            await tick(3_000);
            expect(r.cmds(from)).toContain("c4.sy.ri");
            // Heard again at once: nothing more is queued within the gap.
            r.reply(SW, '"PWR HV "');
            await tick(100);
            const again = r.texts().length;
            r.ascii(SW, "0tbe37 sa c4.dmx.tc 00 0000");
            await tick(3_000);
            expect(r.cmds(again).filter((c) => c === "c4.sy.ri")).toEqual([]);
        } finally {
            r.stop();
        }
    });

    it("queues nothing for a device whose settings and reset reason are known", async () => {
        rig.add(SW, "C4-V-SW120277");
        settingsKnown(SW);
        rig.store.set(SW, "reset_reason", "power on (PWR HV)");
        rig.start();
        await tick(5 * 60_000);
        const from = rig.texts().length;
        rig.ascii(SW, "0t0001 sa c4.dmx.tc 00 0064");
        await tick(10_000);
        expect(rig.cmds(from)).not.toContain("c4.sy.ri");
    });
});

describe("C4-V-OOSW120", () => {
    beforeEach(() => {
        rig.add(OOSW, "C4-V-OOSW120");
        settingsKnown(OOSW);
        rig.zcl.set(OOSW, {genOnOff: {onOff: 0}});
        rig.start();
    });

    it("names its one button (wire 00) button_1, with every gesture", () => {
        for (const f of ["sa c4.dmx.bp 00", "sa c4.dmx.sc 00", "sa c4.dmx.cc 00 02"]) rig.ascii(OOSW, `0t0001 ${f}`);
        for (const f of ["sa c4.dmx.bp 00", "sa c4.dmx.hc 00", "sa c4.dmx.he 00"]) rig.ascii(OOSW, `0t0002 ${f}`);
        expect(rig.actions(OOSW)).toEqual(expect.arrayContaining(["button_1_press", "button_1_double", "button_1_hold", "button_1_hold_release"]));
        expect(rig.actions(OOSW).some((a: string) => a.startsWith("top_"))).toBe(false);
    });

    it("takes its state from c4.dmx.tc (the join sent tc 00 0000)", () => {
        rig.ascii(OOSW, "0t1e62 sa c4.dmx.tc 00 0064");
        expect(rig.last(OOSW).state).toBe("ON");
        rig.ascii(OOSW, "0t1e63 sa c4.dmx.tc 00 0000");
        expect(rig.last(OOSW).state).toBe("OFF");
    });

    it("switches with ZCL On/Off on EP1 and reads its state back", async () => {
        const from = rig.transport.sent.length;
        const p = set(OOSW, "state", "ON");
        await tick(50);
        expect(await p).toEqual({state: "ON"});
        expect(zclSent(from)[0]?.frame.cluster).toBe(0x0006);
        expect(zclSent(from)[0]?.frame.data[2]).toBe(0x01);
        await tick(ESSENTIAL_READBACK_DELAY + 100);
        expect(rig.last(OOSW).state).toBe("OFF"); // the fake stayed off: the read back wins
    });

    it("reads its state back after a toggle tap (the factory behaviour)", async () => {
        expect(rig.runtime.get(OOSW)?.initialState()).toMatchObject({button_behaviour: "toggle"});
        const reads = rig.zclReads.length;
        rig.ascii(OOSW, "0t0003 sa c4.dmx.cc 00 01");
        await tick(ESSENTIAL_READBACK_DELAY + 100);
        expect(rig.zclReads.length).toBe(reads + 1);
    });

    it("follows a load_on tap when its tc report is lost, once set to load_on", async () => {
        const p = set(OOSW, "button_behaviour", "load_on");
        await tick(50);
        await p;
        rig.ascii(OOSW, "0t0004 sa c4.dmx.cc 00 01");
        expect(rig.last(OOSW).state).toBe("ON");
    });

    it("writes its one button behaviour on wire 00", async () => {
        const from = rig.texts().length;
        const p = set(OOSW, "button_behaviour", "event_only");
        await tick(50);
        expect(await p).toEqual({button_behaviour: "event_only"});
        expect(rig.cmds(from)).toContain("c4.dmx.btn 00 01 03");
    });

    it("has a switch, button_1 actions, one behaviour; no light, power or top / bottom", () => {
        const d = def("C4-V-OOSW120");
        expect(d.zigbeeModel).toEqual(["C4-V-OOSW120"]);
        const types = d.exposes.map((x: {type: string}) => x.type);
        expect(types).toContain("switch");
        expect(types).not.toContain("light");
        const props = d.exposes.map((x: {property?: string; name?: string}) => x.property ?? x.name);
        expect(props).toEqual(expect.arrayContaining(["button_behaviour", "multiclick_time_1", "firmware_version", "reset_reason"]));
        expect(props).not.toContain("top_button_behaviour");
        expect(props).not.toContain("power");
        expect(props).not.toContain("min_brightness");
    });
});
