/**
 * What one Coach project shares with the REMATCH app: its paired phones, the
 * phone's last snapshot and catalogue, and the workouts the coach published.
 * One file beside the project's store, the person's own like it.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  REMATCH_LIMITS, rematchError, type RematchAck, type RematchCatalog, type RematchStats, type RematchSync,
} from "./rematchWire.ts";
import type { RematchDraft } from "./rematchWorkout.ts";

export const REMATCH_TOKEN = /^rmt_[A-Za-z0-9_-]{43}$/;
export const rematchHash = (secret: string): string => createHash("sha256").update(secret).digest("hex");

export interface RematchDevice {
  id: string; tokenHash: string; name: string; platform: string; appVersion: string; createdAt: number; lastSeenAt: number;
  /** The newest `seq` whose stats were taken, and the newest whose reports were. */
  seq: number; reportSeq: number;
}
export interface RematchWorkout extends RematchDraft { id: string; revision: number; publishedAt: number }
export interface RematchPublished { workout: RematchWorkout; sent?: true; withdrawnAt?: number; ack?: Omit<RematchAck, "id"> & { at: number } }
export interface RematchSnapshot { seq: number; receivedAt: number; timeZone: string; locale: string; appVersion: string; stats: RematchStats }
export interface RematchState {
  version: 1; devices: RematchDevice[]; snapshot?: RematchSnapshot; catalog?: RematchCatalog; workouts: RematchPublished[];
}
export interface RematchReply { accepted: boolean; seq: number; needCatalog: boolean; workouts: RematchWorkout[]; withdrawn: string[] }

export interface RematchStore {
  read(): RematchState;
  pair(device: { name: string; platform: string; appVersion: string }): { token: string; deviceId: string };
  deviceOf(tokenHash: string): RematchDevice | undefined;
  revoke(deviceId: string): boolean;
  /** `undefined` when the token is no longer known. */
  sync(tokenHash: string, input: RematchSync): RematchReply | undefined;
  publish(draft: RematchDraft, id?: string): RematchWorkout;
  withdraw(id: string): void;
}

/** The phone put it away at this revision: nothing is owed to it until the next one. */
const putAway = ({ workout, ack }: RematchPublished): boolean => ack?.state === "archived" && ack.revision >= workout.revision;
export const isLiveWorkout = (one: RematchPublished): boolean => one.withdrawnAt === undefined && !putAway(one);

const MAX_DEVICES = 10;
const MAX_KEPT = 100;

export function openRematch(file: string, now: () => number = Date.now): RematchStore {
  // A file that cannot be read throws: overwriting it would lose the pairing and what was published.
  const read = (): RematchState => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as RematchState : { version: 1, devices: [], workouts: [] });
  // ponytail: the whole file is rewritten on every sync (under ~1 MB, one phone); a table when that is felt.
  const save = (state: RematchState): void => {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    const fd = openSync(tmp, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
  };

  return {
    read,
    pair(device) {
      const state = read();
      const token = `rmt_${randomBytes(32).toString("base64url")}`;
      const deviceId = `d_${randomUUID()}`;
      const at = now();
      const kept = state.devices.sort((a, b) => b.lastSeenAt - a.lastSeenAt).slice(0, MAX_DEVICES - 1);
      save({ ...state, devices: [{ id: deviceId, tokenHash: rematchHash(token), ...device, createdAt: at, lastSeenAt: at, seq: 0, reportSeq: 0 }, ...kept] });
      return { token, deviceId };
    },
    deviceOf: (tokenHash) => read().devices.find((device) => device.tokenHash === tokenHash),
    revoke(deviceId) {
      const state = read();
      const devices = state.devices.filter(({ id }) => id !== deviceId);
      if (devices.length === state.devices.length) return false;
      save({ ...state, devices });
      return true;
    },
    sync(tokenHash, input) {
      const state = read();
      const device = state.devices.find((one) => one.tokenHash === tokenHash);
      if (!device) return undefined;
      const at = now();
      device.lastSeenAt = at;
      device.appVersion = input.app.version;
      if (input.catalog) state.catalog = input.catalog;
      const accepted = !input.stats || input.seq >= device.seq;
      if (input.stats && accepted) {
        device.seq = input.seq;
        state.snapshot = { seq: input.seq, receivedAt: at, timeZone: input.timeZone, locale: input.locale, appVersion: input.app.version, stats: input.stats };
      }
      const reported = new Map(input.acks.map((ack) => [ack.id, ack]));
      if (input.seq >= device.reportSeq) {
        device.reportSeq = input.seq;
        for (const one of state.workouts) {
          const ack = reported.get(one.workout.id);
          if (ack) one.ack = { revision: ack.revision, state: ack.state, ...(ack.error ? { error: ack.error } : {}), at };
        }
      }
      // What to send follows from what THIS phone says it has, so a reinstalled app gets everything again.
      const workouts = state.workouts
        .filter((one) => isLiveWorkout(one) && !((reported.get(one.workout.id)?.revision ?? 0) >= one.workout.revision))
        .slice(0, REMATCH_LIMITS.liveWorkouts);
      for (const one of workouts) one.sent = true;
      const withdrawn = state.workouts.flatMap((one) => {
        const state = (reported.get(one.workout.id) ?? one.ack)?.state;
        return one.withdrawnAt !== undefined && state !== "archived" ? [one.workout.id] : [];
      });
      save(state);
      return {
        accepted, seq: device.seq, needCatalog: state.catalog?.version !== input.app.catalogVersion,
        workouts: workouts.map(({ workout }) => workout), withdrawn,
      };
    },
    publish(draft, id) {
      const state = read();
      const earlier = id === undefined ? undefined : state.workouts.find((one) => one.workout.id === id);
      if (id !== undefined && !earlier) throw rematchError("not-found", `There is no published workout ${id}; read section "published", or leave id out for a new one.`);
      if (earlier?.withdrawnAt !== undefined) throw rematchError("conflict", "That workout was withdrawn. Leave id out to publish it as a new one.");
      if (!(earlier && isLiveWorkout(earlier)) && state.workouts.filter(isLiveWorkout).length >= REMATCH_LIMITS.liveWorkouts) {
        throw rematchError("conflict", `The app already has ${REMATCH_LIMITS.liveWorkouts} workouts from the coach. Agree with the person which one to withdraw first.`);
      }
      const workout: RematchWorkout = { ...draft, id: id ?? `coach-${randomUUID()}`, revision: (earlier?.workout.revision ?? 0) + 1, publishedAt: now() };
      if (earlier) earlier.workout = workout;
      else state.workouts.unshift({ workout });
      let kept = 0;
      state.workouts = state.workouts.filter((one) => isLiveWorkout(one) || ++kept <= MAX_KEPT);
      save(state);
      return workout;
    },
    withdraw(id) {
      const state = read();
      const one = state.workouts.find(({ workout }) => workout.id === id);
      if (!one || one.withdrawnAt !== undefined) throw rematchError("not-found", `There is no published workout ${id}.`);
      // Never handed to a phone: there is nothing to take back.
      if (one.sent) one.withdrawnAt = now();
      else state.workouts = state.workouts.filter((other) => other !== one);
      save(state);
    },
  };
}
