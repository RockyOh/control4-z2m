/**
 * The "Essential" C4-V line: the C4-V-SW120277 switch, the C4-V-FPD120 forward-phase
 * dimmer and the C4-V-ODIM120 plug-in outlet dimmer. The wall devices check in as `C4-V-SW120277` / `C4-V-FPD120` (firmware 1.1.x on the switch,
 * 0.1.284 on the dimmer seen so far) and are not the Gen3 board of the APD120 / SW120277:
 *
 * - EP1 lists only Basic and Power Configuration, but ZCL On/Off and Level Control on EP1
 *   work. They send no default response. The dimmer reads a ZCL level as a percent (0-100).
 * - Buttons: wire 00 is the top, 01 the bottom: `c4.dmx.bp`, `sc`, `cc <btn> <n>`, `hc`
 *   (repeated while held) and `he`, as the Gen3 board.
 * - The load reports its level as `c4.dmx.tc 00 <level %>`, mid-ramp too on the dimmer.
 *   There is no `c4.dmx.ls`, `pwr`, `amb` or `dim` (no metering, light sensor or phase read).
 * - They answer the Gen3 settings Gets: `c4.dmx.bmc 00-02` (tap windows),
 *   `c4.dmx.btn <wire> 01` (button behaviour: 00 load on, 01 load off, 02 toggle,
 *   03 event only), `c4.dm.is` (the APD120's tv table), `c4.sy.fwv`, `c4.sy.ri`.
 * - The dimmer runs `0i c4.dm.rtl 00 <level %> <ms>` fades and acknowledges them.
 *
 * Tested on hardware (2026-12-04: two dimmers on firmware 0.1.284 and 1.1.13, a switch on
 * 1.1.13, under real loads): every tap, multi-tap and hold on both buttons, ZCL on / off and
 * level, rtl fades, the settings Gets, button behaviour writes (event_only leaves the load
 * alone and still sends the taps), and the min brightness slot (`c4.dm.tv 00 08`): a level
 * of 1 % lights at the minimum (the device still reports 1 %); holding the bottom button
 * dims through it to off. A power cut brings it back with no device announce.
 * Not yet tested: the tap window writes, the other tv slots, and the single-colour LED,
 * which this build leaves alone.
 *
 * The C4-V-ODIM120 plug-in outlet dimmer (one unit, firmware 1.1.13, read-only Gets
 * 2026-12-05) answers the dimmer's Gets with the same values: `c4.dm.is` (the APD120 tv
 * table), `c4.dmx.bmc 00-02`, `c4.dmx.led 00 ...`, `c4.sy.fwv/blv/ri`; no `pwr`, `amb`. It
 * has one button: `c4.dmx.btn 00 01` reads 02 (toggle, Control4's single "Button Behavior").
 * It runs as the dimmer with that one button (wire 00, assumed: not yet seen pressed).
 *
 * The C4-V-OOSW120 outdoor outlet switch (one unit, firmware 1.1.59, its join and the
 * settings Gets 2026-12-07) is the switch's board with one button: `c4.dmx.bmc` (01a1),
 * `c4.dmx.btn 00 01` 02 (toggle), `c4.dmx.led 00 01`, `c4.dm.is` (the tv table, unused on
 * a switch); no `amb`. It reports its load as `c4.dmx.tc 00 0000` and taps as
 * `c4.dmx.bp / sc / cc 00`. It runs as the switch with the ODIM120's one button
 * (wire 00, assumed: not yet seen pressed).
 */

import {BMC_DEFAULTS, type ButtonBehaviour, ESSENTIAL_BEHAVIOURS, ESSENTIAL_HALVES, ESSENTIAL_OUTLET_BUTTON, HA_PROFILE} from "../core/constants";
import type {StateReadResult} from "../core/link";
import {buildZclCommand, CLUSTER_ON_OFF, hex2, lastValue, type ParsedFrame, parseHex} from "../core/protocol";
import {type C4Device, type Payload, type SetMeta, toNumber} from "./base";
import type {LoadControl, TvParams} from "./dimming";
import {SETTINGS_READ_DELAY, SETTINGS_READ_KEY} from "./dm";
import {DmxDevice} from "./dmx";
import {
    BOOTLOADER_VERSION_KEY,
    behaviourOf,
    behaviourRead,
    DimmerLoad,
    describeResetReason,
    FIRMWARE_VERSION_KEY,
    RESET_REASON_KEY,
    type SettingRead,
    textValue,
    writeBehaviour,
} from "./gen3";

/** The Essential devices' buttons: wire 00 the top, 01 the bottom. */
export const ESSENTIAL_BUTTONS: Record<number, string> = {0x00: "top", 0x01: "bottom"};

export const essentialBehaviourKey = (half: string) => `${half}_button_behaviour`;

/** An Essential button with a behaviour: its name in actions, wire, factory behaviour and setting key. */
export interface EssentialButton {
    readonly name: string;
    readonly wire: number;
    readonly factory: ButtonBehaviour;
    readonly key: string;
}

/** The wall devices' two buttons (top, bottom). */
export const ESSENTIAL_PADDLE: readonly EssentialButton[] = ESSENTIAL_HALVES.map((h) => ({
    name: h.half,
    wire: h.wire,
    factory: h.factory,
    key: essentialBehaviourKey(h.half),
}));

/** The C4-V-ODIM120's one button. */
export const ESSENTIAL_OUTLET_BUTTONS: readonly EssentialButton[] = [ESSENTIAL_OUTLET_BUTTON];

/** How long after a command or a tap the switch's on / off is read back, should its tc report be lost. */
export const ESSENTIAL_READBACK_DELAY = 1_000;

/**
 * At most this often, a device heard from whose settings or reset reason were never read
 * has those reads queued again. An Essential device back from a power cut sends no device
 * announce (only its usual check-ins, tested 2026-12-04), so one that was offline when the
 * extension started would otherwise not be read until the next restart.
 */
export const ESSENTIAL_REQUEUE_GAP = 10 * 60_000;

export abstract class EssentialDevice extends DmxDevice {
    protected readonly buttons: Record<number, string> = ESSENTIAL_BUTTONS;
    /** The buttons that have a behaviour setting. */
    protected readonly behaviourButtons: readonly EssentialButton[] = ESSENTIAL_PADDLE;
    private lastRequeue = Number.NEGATIVE_INFINITY;

    private get settingsReadKey(): string {
        return `${this.ieee}:settings`;
    }

    /** It spoke on its own (an `sa` frame): queue the reads it is still missing (ESSENTIAL_REQUEUE_GAP). */
    override handleAscii(frame: ParsedFrame): void {
        if (frame.kind !== "reply" && frame.tokens[1] === "sa") this.noteHeard();
        super.handleAscii(frame);
    }

    private noteHeard(): void {
        if (this.stopped) return;
        const needSettings = this.setting(SETTINGS_READ_KEY) === undefined;
        const needHealth = this.setting(RESET_REASON_KEY) === undefined;
        if (!needSettings && !needHealth) return;
        const now = this.ctx.now();
        if (now - this.lastRequeue < ESSENTIAL_REQUEUE_GAP) return;
        this.lastRequeue = now;
        if (needHealth) this.ctx.link.queueStateRead(this.ieee, this.stateReader(), 2_000);
        if (needSettings) this.ctx.link.queueStateRead(this.settingsReadKey, () => this.readSettings(), 5_000);
    }

    override start(hotLoad = false): void {
        super.start(hotLoad);
        if (this.setting(SETTINGS_READ_KEY) === undefined) this.ctx.link.queueStateRead(this.settingsReadKey, () => this.readSettings(), SETTINGS_READ_DELAY);
    }

    override stop(): void {
        this.ctx.link.cancelStateRead(this.settingsReadKey);
        super.stop();
    }

    /** A button's behaviour as last read or set (its factory behaviour until then). */
    behaviour(name: string): ButtonBehaviour {
        const b = this.behaviourButtons.find((x) => x.name === name);
        const stored = b ? this.setting<string>(b.key) : undefined;
        return stored && (ESSENTIAL_BEHAVIOURS as string[]).includes(stored) ? (stored as ButtonBehaviour) : (b?.factory ?? "load_on");
    }

    protected settingReads(): SettingRead[] {
        const reads: SettingRead[] = BMC_DEFAULTS.map((_, i) => ({
            prop: `c4.dmx.bmc ${hex2(i)}`,
            parse: (v) => {
                const ms = parseHex(lastValue(v));
                return ms !== undefined && ms <= 0xffff ? {[`multiclick_time_${i + 1}`]: ms} : undefined;
            },
        }));
        for (const b of this.behaviourButtons) reads.push(behaviourRead(this, b.wire, b.key, `its ${b.name} button`));
        reads.push(
            {prop: "c4.sy.fwv", parse: (v) => (textValue(v) ? {[FIRMWARE_VERSION_KEY]: textValue(v)} : undefined)},
            {prop: "c4.sy.blv", parse: (v) => (textValue(v) ? {[BOOTLOADER_VERSION_KEY]: textValue(v)} : undefined)},
        );
        return reads;
    }

    /**
     * Read the settings it holds, once (as the Gen3 models do): a Get answered with an
     * error is skipped; an unanswered one ends the read, and it is tried again later.
     */
    async readSettings(): Promise<StateReadResult> {
        if (this.stopped || this.setting(SETTINGS_READ_KEY) !== undefined) return "skipped";
        const read: Payload = {};
        let complete = true;
        for (const r of this.settingReads()) {
            const reply = await this.get(r.prop);
            if (this.stopped) return "skipped";
            if (!reply) {
                complete = false;
                break;
            }
            if (reply.status !== "000") continue;
            Object.assign(read, r.parse(reply.values) ?? {});
        }
        for (const [key, value] of Object.entries(read)) this.saveSetting(key, value);
        this.publish(read);
        if (!complete) return "failed";
        this.saveSetting(SETTINGS_READ_KEY, Date.now());
        return "read";
    }

    override stateReader(): () => Promise<StateReadResult> {
        return () => this.readHealth();
    }

    /** Why it last restarted (`c4.sy.ri`), at each start and re-join. */
    protected async readHealth(): Promise<StateReadResult> {
        if (this.stopped) return "skipped";
        const ri = await this.get("c4.sy.ri");
        if (this.stopped) return "skipped";
        if (!ri) return "failed";
        if (ri.status === "000") {
            const text = describeResetReason(textValue(ri.values));
            this.saveSetting(RESET_REASON_KEY, text);
            this.publish({[RESET_REASON_KEY]: text});
        }
        return "read";
    }

    override async setValue(key: string, value: unknown, meta: SetMeta): Promise<Payload | undefined> {
        const m = /^multiclick_time_([123])$/.exec(key);
        if (m) {
            const idx = Number(m[1]) - 1;
            const ms = Math.round(toNumber(value, 50, 5000));
            await this.set(`c4.dmx.bmc ${hex2(idx)} ${ms.toString(16).padStart(4, "0")}`);
            this.saveSetting(key, ms);
            return {[key]: ms};
        }
        const btn = this.behaviourButtons.find((x) => x.key === key);
        if (btn) {
            const b = behaviourOf(value);
            if (!ESSENTIAL_BEHAVIOURS.includes(b)) throw new Error(`'${b}' is not a behaviour an Essential button has (${ESSENTIAL_BEHAVIOURS.join(", ")})`);
            return writeBehaviour(this, btn.wire, key, b);
        }
        return super.setValue(key, value, meta);
    }

    override initialState(): Payload {
        const out: Payload = {...super.initialState()};
        BMC_DEFAULTS.forEach((def, i) => {
            out[`multiclick_time_${i + 1}`] = this.setting<number>(`multiclick_time_${i + 1}`, def);
        });
        for (const b of this.behaviourButtons) out[b.key] = this.behaviour(b.name);
        for (const k of [RESET_REASON_KEY, FIRMWARE_VERSION_KEY, BOOTLOADER_VERSION_KEY]) out[k] = this.setting<string>(k) ?? null;
        return out;
    }
}

// ---------------------------------------------------------------------------
// C4-V-SW120277
// ---------------------------------------------------------------------------

export class EssentialSwitch extends EssentialDevice {
    private reading: Promise<StateReadResult> | undefined;
    private readback: NodeJS.Timeout | undefined;

    protected override onAnnounce(ns: string, data: string[]): void {
        if (ns === "c4.dmx.tc") {
            const pct = parseHex(data[1]);
            if (pct !== undefined) this.publish({state: pct > 0 ? "ON" : "OFF"});
            return;
        }
        super.onAnnounce(ns, data);
    }

    /** A tap on a button that switches one way: its state, should the tc report be lost; then a read back. */
    protected override syncClick(id: number, count: number): void {
        if (count < 1) return;
        const btn = this.behaviourButtons.find((x) => x.wire === id);
        if (!btn) return;
        const b = this.behaviour(btn.name);
        if (b === "load_on") this.publish({state: "ON"});
        else if (b === "load_off") this.publish({state: "OFF"});
        if (b !== "event_only") this.readSoon();
    }

    private readSoon(): void {
        if (this.readback) clearTimeout(this.readback);
        this.readback = this.after(ESSENTIAL_READBACK_DELAY, () => {
            this.readback = undefined;
            void this.readState();
        });
    }

    /** genOnOff onOff on EP1, published as its state. One read at a time. */
    readState(): Promise<StateReadResult> {
        this.reading ??= (async (): Promise<StateReadResult> => {
            try {
                const onOff = (await this.zclRead(1, "genOnOff", ["onOff"])).onOff;
                if (this.stopped) return "skipped";
                if (typeof onOff !== "number" && typeof onOff !== "boolean") return "failed";
                this.publish({state: onOff ? "ON" : "OFF"});
                return "read";
            } catch (error) {
                this.log.debug(`Control4 ${this.name}: on/off read failed: ${error}`);
                return "failed";
            }
        })().finally(() => {
            this.reading = undefined;
        });
        return this.reading;
    }

    /** Its reset reason, then its on / off. */
    protected override async readHealth(): Promise<StateReadResult> {
        const health = await super.readHealth();
        if (health !== "read") return health;
        return this.readState();
    }

    override async getValue(key: string): Promise<void> {
        if (key === "state") await this.readState();
        else await super.getValue(key);
    }

    override async setValue(key: string, value: unknown, meta: SetMeta): Promise<Payload | undefined> {
        if (key !== "state") return super.setValue(key, value, meta);
        let s = String(value).toUpperCase();
        if (s === "TOGGLE") s = this.isOn() ? "OFF" : "ON";
        const on = s === "ON";
        // buildZclCommand: cluster-specific, no default response (it never sends one).
        await this.ctx.link.sendWithRecovery(
            this.ieee,
            () => this.sendFrame({profile: HA_PROFILE, cluster: CLUSTER_ON_OFF, srcEp: 1, dstEp: 1, data: buildZclCommand(this.nextTsn(), on ? 0x01 : 0x00)}),
            "on/off command",
        );
        this.readSoon();
        return {state: on ? "ON" : "OFF"};
    }
}

// ---------------------------------------------------------------------------
// C4-V-FPD120
// ---------------------------------------------------------------------------

export class EssentialDimmer extends EssentialDevice {
    readonly dimmer: DimmerLoad;

    constructor(...args: ConstructorParameters<typeof C4Device>) {
        super(...args);
        this.dimmer = new DimmerLoad(this, {zclLevelPercent: true});
    }

    get load(): LoadControl {
        return this.dimmer.load;
    }

    get tv(): TvParams {
        return this.dimmer.tv;
    }

    protected override settingReads(): SettingRead[] {
        return [this.dimmer.tableRead(), ...super.settingReads()];
    }

    /** `c4.dmx.tc 00 <level %>`: its level, mid-ramp too (held while a fade of ours runs). */
    protected override onAnnounce(ns: string, data: string[]): void {
        if (ns === "c4.dmx.tc") {
            this.dimmer.onLevelPct(data[1]);
            return;
        }
        super.onAnnounce(ns, data);
    }

    // A tap moves no state here: the dimmer's own tc reports do (as the APD120's ls).

    override async setValue(key: string, value: unknown, meta: SetMeta): Promise<Payload | undefined> {
        if (this.dimmer.handles(key)) return this.dimmer.set(key, value, meta);
        return super.setValue(key, value, meta);
    }

    override initialState(): Payload {
        const {dimming_phase: _phase, ...dimmer} = this.dimmer.initialState();
        return {...super.initialState(), ...dimmer};
    }
}

// ---------------------------------------------------------------------------
// C4-V-ODIM120
// ---------------------------------------------------------------------------

/** The plug-in outlet dimmer: the Essential dimmer with one button (`button_1`, wire 00). */
export class EssentialOutletDimmer extends EssentialDimmer {
    protected override readonly buttons: Record<number, string> = {[ESSENTIAL_OUTLET_BUTTON.wire]: ESSENTIAL_OUTLET_BUTTON.name};
    protected override readonly behaviourButtons: readonly EssentialButton[] = ESSENTIAL_OUTLET_BUTTONS;
}

// ---------------------------------------------------------------------------
// C4-V-OOSW120
// ---------------------------------------------------------------------------

/** The outdoor outlet switch: the Essential switch with one button (`button_1`, wire 00). */
export class EssentialOutletSwitch extends EssentialSwitch {
    protected override readonly buttons: Record<number, string> = {[ESSENTIAL_OUTLET_BUTTON.wire]: ESSENTIAL_OUTLET_BUTTON.name};
    protected override readonly behaviourButtons: readonly EssentialButton[] = ESSENTIAL_OUTLET_BUTTONS;
}
