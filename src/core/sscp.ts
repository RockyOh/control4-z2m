/**
 * SSCP: the network settings a Control4 controller broadcasts to its devices.
 *
 * Captured from a Control4 Core5 (zserver/zap debug logs, 2026-12-06): profile
 * 0xC25D, cluster 0x0001, endpoint 0xC4 -> 0xC4, a broadcast ZCL Write
 * Attributes No Response:
 *
 *   10 <tsn> 05 | 0300 20 01 | 0200 21 2c01 | 0100 21 2301 | 0c00 20 18
 *
 * = attribute 0x0003 (uint8) controller count 1, 0x0002 (uint16) route refresh
 * (MTORR) period 300 s, 0x0001 (uint16) announce window 291 s, 0x000C (uint8)
 * channel. The Core5 sends it at start (first with announce window 31 s, then
 * 291 s twice) and again when a device reports other values in its settings
 * report (attributes 0x0001, 0x0002 and 0x000C in a network-profile Report
 * Attributes). A device that never got it - every device paired to Zigbee2MQTT
 * - checks in about once a minute instead of about every 6 minutes.
 */

import type {ZclValue} from "./protocol";
import type {OutFrame} from "./transport";

export const SSCP_PROFILE = 0xc25d;
export const SSCP_CLUSTER = 0x0001;
export const SSCP_ENDPOINT = 0xc4;
/** Every device that is always on (routers): the Core5 capture does not show its address, 0xFFFD covers every router. */
export const SSCP_BROADCAST = 0xfffd;

export const ATTR_ANNOUNCE_WINDOW = 0x0001;
export const ATTR_MTORR_PERIOD = 0x0002;
export const ATTR_CONTROLLER_COUNT = 0x0003;
export const ATTR_SSCP_CHANNEL = 0x000c;

/** What the Core5 sends once it has settled (seconds). */
export const SSCP_ANNOUNCE_WINDOW = 291;
export const SSCP_MTORR_PERIOD = 300;
export const SSCP_CONTROLLER_COUNT = 1;

/** First broadcast after the start (plus up to SSCP_START_JITTER), when the network is up. */
export const SSCP_START_DELAY = 30_000;
const SSCP_START_JITTER = 10_000;
/** The Core5 sends each broadcast twice, about 0.1 s apart; we send the second a second later. */
const SSCP_REPEAT_GAP = 1_000;
/** While the network's channel is not known yet: try again this often. */
const SSCP_CHANNEL_RETRY = 30_000;
/** A device reporting other settings asks for a new broadcast at most this often. */
export const SSCP_RESEND_GAP = 10 * 60_000;

export interface SscpSettings {
    announceWindow: number;
    mtorrPeriod: number;
    channel: number;
}

/** The SSCP Write Attributes No Response, exactly as the Core5 builds it. */
export function buildSscpFrame(tsn: number, channel: number, announceWindow = SSCP_ANNOUNCE_WINDOW, mtorrPeriod = SSCP_MTORR_PERIOD): Buffer {
    return Buffer.from([
        0x10,
        tsn & 0xff,
        0x05,
        ATTR_CONTROLLER_COUNT & 0xff,
        ATTR_CONTROLLER_COUNT >> 8,
        0x20,
        SSCP_CONTROLLER_COUNT,
        ATTR_MTORR_PERIOD & 0xff,
        ATTR_MTORR_PERIOD >> 8,
        0x21,
        mtorrPeriod & 0xff,
        (mtorrPeriod >> 8) & 0xff,
        ATTR_ANNOUNCE_WINDOW & 0xff,
        ATTR_ANNOUNCE_WINDOW >> 8,
        0x21,
        announceWindow & 0xff,
        (announceWindow >> 8) & 0xff,
        ATTR_SSCP_CHANNEL & 0xff,
        ATTR_SSCP_CHANNEL >> 8,
        0x20,
        channel & 0xff,
    ]);
}

export function sscpOutFrame(tsn: number, channel: number): OutFrame {
    return {profile: SSCP_PROFILE, cluster: SSCP_CLUSTER, srcEp: SSCP_ENDPOINT, dstEp: SSCP_ENDPOINT, data: buildSscpFrame(tsn, channel)};
}

/** A device's settings report (announce window, route refresh period, channel); undefined for any other report. */
export function sscpReport(attrs: Map<number, ZclValue>): SscpSettings | undefined {
    const aw = attrs.get(ATTR_ANNOUNCE_WINDOW);
    const mtorr = attrs.get(ATTR_MTORR_PERIOD);
    const channel = attrs.get(ATTR_SSCP_CHANNEL);
    if (typeof aw !== "number" || typeof mtorr !== "number" || typeof channel !== "number") return undefined;
    return {announceWindow: aw, mtorrPeriod: mtorr, channel};
}

export interface SscpHost {
    log: {debug(m: string): void; info(m: string): void};
    now(): number;
    /** The network's channel; undefined while not known. */
    channel(): number | undefined;
    /** Broadcast the frame; false when this radio cannot broadcast. */
    broadcast(frame: OutFrame): Promise<boolean>;
    /** Whether SSCP is on (a global option; default on). */
    enabled(): boolean;
    friendlyName(ieee: string): string;
}

/** Sends SSCP at start, and again (rate limited) when a device reports other settings. */
export class Sscp {
    private tsn = 0;
    private timer: NodeJS.Timeout | undefined;
    private stopped = false;
    private lastSent = Number.NEGATIVE_INFINITY;
    private pending = false;
    sent = 0;
    /** Devices whose last settings report differed from what we broadcast. */
    readonly mismatched = new Set<string>();

    constructor(private readonly host: SscpHost) {}

    start(): void {
        this.stopped = false;
        this.schedule(SSCP_START_DELAY + Math.random() * SSCP_START_JITTER, "start");
    }

    stop(): void {
        this.stopped = true;
        clearTimeout(this.timer);
        this.timer = undefined;
    }

    /** A device's settings report: a device that got other values asks for a new broadcast. */
    onReport(ieee: string, got: SscpSettings): void {
        const channel = this.host.channel();
        const ok = got.announceWindow === SSCP_ANNOUNCE_WINDOW && got.mtorrPeriod === SSCP_MTORR_PERIOD && (channel === undefined || got.channel === channel);
        if (ok) {
            this.mismatched.delete(ieee);
            return;
        }
        this.mismatched.add(ieee);
        if (!this.host.enabled() || this.pending) return;
        const wait = this.lastSent + SSCP_RESEND_GAP - this.host.now();
        this.host.log.info(
            `Control4: ${this.host.friendlyName(ieee)} reports announce window ${got.announceWindow} s, route refresh ${got.mtorrPeriod} s, channel ${got.channel} - broadcasting the network settings again${wait > 0 ? ` in ${Math.ceil(wait / 60_000)} min` : ""}`,
        );
        this.schedule(Math.max(0, wait), "device report");
    }

    private schedule(ms: number, why: string): void {
        if (this.stopped) return;
        this.pending = true;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.send(why), ms);
        this.timer.unref?.();
    }

    private async send(why: string): Promise<void> {
        this.pending = false;
        if (this.stopped || !this.host.enabled()) return;
        const channel = this.host.channel();
        if (channel === undefined) {
            this.host.log.debug("Control4: network settings (SSCP) wait for the network's channel");
            this.schedule(SSCP_CHANNEL_RETRY, why);
            return;
        }
        this.lastSent = this.host.now();
        for (let i = 0; i < 2; i++) {
            if (i)
                await new Promise<void>((r) => {
                    const t = setTimeout(r, SSCP_REPEAT_GAP);
                    t.unref?.();
                });
            if (this.stopped) return;
            this.tsn = (this.tsn + 1) & 0xff;
            const ok = await this.host.broadcast(sscpOutFrame(this.tsn, channel)).catch((error: unknown) => {
                this.host.log.debug(`Control4: network settings broadcast failed: ${error}`);
                return false;
            });
            if (!ok) return;
            this.sent++;
        }
        this.host.log.info(
            `Control4: broadcast the network settings (${why}): check in within ${SSCP_ANNOUNCE_WINDOW} s, route refresh every ${SSCP_MTORR_PERIOD} s, channel ${channel}`,
        );
    }
}
