/**
 * Min / max brightness calibration from the load's power draw (a dimmer that meters
 * power: the APD120, the keypad dimmer). The dimmer is opened up to 1-100 %, stepped
 * through the range with each step's power read, put back as it was, and the min / max
 * worked out from the curve:
 *
 *   max: the lowest step that already draws MAX_SHARE of full power (an LED load goes
 *        flat well before 100 %); 100 when nothing before 100 does.
 *   min: after a dropout to 0 W, the first lit percent; with no dropout, the lowest
 *        step that draws MIN_SHARE of full power.
 *
 * Watts are not light: max is a good guess (a flat top in watts is a flat top in
 * light), min is a starting point to tune by eye. "measure" reports; "measure_and_apply"
 * also writes the result to the dimmer; "apply_last" writes the last run's result.
 *
 * Many LED loads drop out at the bottom (theater cans, 2026-12-07: 0 W and about 7 mA,
 * the dimmer's own draw, up to 15 %, 5 W at 20 %). Between the last unlit step and the
 * first lit one the run probes 1 % at a time, so min lands on the first lit percent.
 */

import {CALIBRATE_VALUES, CALIBRATION_KEY, CALIBRATION_MAX_KEY, CALIBRATION_MIN_KEY} from "../core/constants";
import {pctToBrightness} from "../core/protocol";
import type {C4Device, Payload} from "./base";
import type {LoadControl, TvParams} from "./dimming";
import type {PowerSensor} from "./sensors";

/** The levels stepped through, in percent. */
export const CALIBRATION_STEPS = [1, 2, 3, 5, 8, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 70, 80, 90, 100];
/** Time for the load and its meter to settle at a step before the power is read. */
export const STEP_SETTLE = 2_500;
/** How long a power read may take to come back. */
export const READ_TIMEOUT = 4_000;
const MAX_SHARE = 0.97;
const MIN_SHARE = 0.05;
/** Below this full power the meter's 1 W steps are too coarse to say anything. */
export const MIN_FULL_WATTS = 4;

export interface Calibration {
    min: number;
    max: number;
    full: number;
}

/** min / max from (step %, watts) pairs; undefined when the load is too small to measure. */
export function analyse(points: Array<[number, number]>): Calibration | undefined {
    if (points.length === 0) return undefined;
    const full = Math.max(...points.map(([, w]) => w));
    if (full < MIN_FULL_WATTS) return undefined;
    const sorted = [...points].sort((a, b) => a[0] - b[0]);
    const max = sorted.find(([, w]) => w >= MAX_SHARE * full)?.[0] ?? 100;
    // A dropout (an unlit step below the lit range): min is the first lit percent after
    // it (theater cans 2026-12-07: lit at 11 % with 1 W; 5 % of full would say 20, too high).
    // No dropout: min is where the load draws MIN_SHARE of full.
    let afterDropout: number | undefined;
    for (const [pct, w] of sorted) {
        if (pct >= max) break;
        if (w <= 0) afterDropout = sorted.find(([p, x]) => p > pct && x > 0)?.[0] ?? pct;
    }
    const share = sorted.find(([, w]) => w >= MIN_SHARE * full)?.[0] ?? 1;
    const min = Math.min(afterDropout ?? share, Math.max(1, max - 10));
    return {min, max: max >= 95 ? 100 : max, full};
}

export function summary(points: Array<[number, number]>, result: Calibration | undefined): string {
    const table = points.map(([p, w]) => `${p}:${w}`).join(" ");
    const head = result ? `min ${result.min} max ${result.max} full ${result.full}W` : "load too small to measure";
    return `${head} | ${table}`.slice(0, 250);
}

export class Calibrator {
    private running = false;
    private waiter: ((watts: number) => void) | undefined;

    constructor(
        private readonly dev: C4Device,
        private readonly load: LoadControl,
        private readonly tv: TvParams,
        private readonly pwr: PowerSensor,
    ) {
        pwr.onReading = (watts) => {
            const w = this.waiter;
            this.waiter = undefined;
            w?.(watts);
        };
    }

    /** /set calibrate: starts a run in the background (one at a time), or applies the last result. */
    async start(value: unknown): Promise<Payload> {
        const mode = String(value);
        if (!(CALIBRATE_VALUES as readonly string[]).includes(mode)) throw new Error(`calibrate must be one of ${CALIBRATE_VALUES.join(", ")}`);
        if (this.running) return {[CALIBRATION_KEY]: "already running"};
        if (mode === "apply_last") return this.applyLast();
        this.running = true;
        this.dev.spawn(this.run(mode === "measure_and_apply").finally(() => (this.running = false)));
        return {[CALIBRATION_KEY]: "running"};
    }

    /** Write the last run's min / max to the dimmer. */
    private async applyLast(): Promise<Payload> {
        const min = this.dev.setting<number>(CALIBRATION_MIN_KEY);
        const max = this.dev.setting<number>(CALIBRATION_MAX_KEY);
        if (typeof min !== "number" || typeof max !== "number") throw new Error("no calibration result yet: run measure first");
        await this.tv.set("min_brightness", min);
        await this.tv.set("max_brightness", max);
        this.dev.log.info(`Control4 ${this.dev.name}: applied the last calibration: min ${min}, max ${max}`);
        return {min_brightness: min, max_brightness: max};
    }

    /** One step: the load to pct, settled, its power read. */
    private async step(pct: number, points: Array<[number, number]>): Promise<number | undefined> {
        if (!this.dev.alive) throw new Error("stopped");
        await this.load.moveTo(pctToBrightness(pct), 0);
        await this.dev.sleep(STEP_SETTLE);
        const w = await this.readWatts();
        if (w !== undefined) points.push([pct, w]);
        return w;
    }

    /** The next power reading (a poll is sent); undefined if none comes in time. */
    private async readWatts(): Promise<number | undefined> {
        let got: number | undefined;
        const done = new Promise<void>((resolve) => {
            this.waiter = (w) => {
                got = w;
                resolve();
            };
        });
        await this.pwr.pollOnce();
        await Promise.race([done, this.dev.sleep(READ_TIMEOUT)]);
        this.waiter = undefined;
        return got;
    }

    private async run(apply: boolean): Promise<void> {
        const dev = this.dev;
        const saved = {
            min: this.tv.value("min_brightness"),
            max: this.tv.value("max_brightness"),
            on: dev.isOn(),
            brightness: Number(dev.state().brightness) || undefined,
            last: dev.setting<number>("last_level"),
        };
        const points: Array<[number, number]> = [];
        let result: Calibration | undefined;
        let failed: string | undefined;
        dev.log.info(`Control4 ${dev.name}: calibrating min / max brightness (${apply ? "measure and apply" : "measure"})`);
        try {
            await this.tv.set("min_brightness", 1);
            await this.tv.set("max_brightness", 100);
            for (const pct of CALIBRATION_STEPS) await this.step(pct, points);
            // A dropout at the bottom: find the first lit percent between the last unlit step and the first lit one.
            const lit = points.findIndex(([, w]) => w > 0);
            if (lit > 0 && points[lit - 1][1] <= 0) {
                for (let pct = points[lit - 1][0] + 1; pct < points[lit][0]; pct++) {
                    const w = await this.step(pct, points);
                    if (w !== undefined && w > 0) break;
                }
                points.sort((a, b) => a[0] - b[0]);
            }
            result = analyse(points);
            if (result) {
                dev.saveSetting(CALIBRATION_MIN_KEY, result.min);
                dev.saveSetting(CALIBRATION_MAX_KEY, result.max);
            }
        } catch (error) {
            failed = (error as Error)?.message ?? String(error);
        } finally {
            const min = apply && result ? result.min : saved.min;
            const max = apply && result ? result.max : saved.max;
            await this.restore(min, max, saved).catch((error) => dev.log.warning(`Control4 ${dev.name}: calibration restore failed: ${error}`));
        }
        const text = failed ? `failed: ${failed}` : summary(points, result);
        dev.log.info(`Control4 ${dev.name}: calibration ${text}`);
        dev.publish({
            [CALIBRATION_KEY]: text,
            [CALIBRATION_MIN_KEY]: result?.min ?? null,
            [CALIBRATION_MAX_KEY]: result?.max ?? null,
            ...(apply && result ? {min_brightness: result.min, max_brightness: result.max} : {}),
        });
    }

    private async restore(min: number, max: number, saved: {on: boolean; brightness?: number; last?: number}): Promise<void> {
        await this.tv.set("min_brightness", min);
        await this.tv.set("max_brightness", max);
        if (saved.on) await this.load.set({message: {state: "ON", brightness: saved.brightness, transition: 0}}, true);
        else await this.load.moveTo(0, 0);
        if (saved.last !== undefined) this.load.rememberLevel(saved.last);
    }
}
