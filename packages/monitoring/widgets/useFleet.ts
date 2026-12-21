// Reading many machines at once: one request per machine per round, paused while the page is hidden.
import { useEffect, useState } from "react";
import type { MetricHistory, MonitoringSnapshot } from "../src/contracts.ts";
import { api, endpoint } from "./format.ts";
import type { Machine } from "./model.ts";

export interface MachineReading<T> { value?: T; error?: string }
type Read<T> = (machine: Machine, signal: AbortSignal) => Promise<T>;

/**
 * Asks every machine in parallel, then again after `delayMs`. A machine that
 * stops answering keeps its last value next to the error, so a screen can say
 * when it was last seen instead of going blank.
 */
export function usePerMachine<T>(machines: readonly Machine[], active: boolean, read: Read<T>, delayMs: number, timeoutMs = 25_000): Map<string, MachineReading<T>> {
  const [readings, setReadings] = useState<Map<string, MachineReading<T>>>(new Map());
  const ids = machines.map((machine) => `${machine.id}:${machine.projectId}`).join("|");
  useEffect(() => {
    if (!active || !machines.length) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let boundary: AbortController | undefined;
    const run = async () => {
      if (document.visibilityState === "hidden") { timer = setTimeout(() => void run(), delayMs); return; }
      const controller = new AbortController();
      boundary = controller;
      const results = await Promise.all(machines.map(async (machine): Promise<[string, MachineReading<T> | undefined]> => {
        try {
          return [machine.id, { value: await read(machine, AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)])) }];
        } catch (cause) {
          return [machine.id, controller.signal.aborted ? undefined : { error: cause instanceof Error ? cause.message : String(cause) }];
        }
      }));
      if (disposed) return;
      setReadings((previous) => new Map(results.flatMap(([id, next]): Array<[string, MachineReading<T>]> => {
        if (!next) return [];
        const kept = next.error !== undefined ? previous.get(id)?.value : undefined;
        return [[id, kept !== undefined ? { value: kept, error: next.error! } : next]];
      })));
      timer = setTimeout(() => void run(), delayMs);
    };
    void run();
    return () => { disposed = true; boundary?.abort(); clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the machine set is identified by its ids
  }, [ids, active, delayMs]);
  return readings;
}

const readSnapshot: Read<MonitoringSnapshot> = (machine, signal) => api.get<MonitoringSnapshot>(endpoint("snapshot", machine.projectId), { signal });
const readHourHistory: Read<MetricHistory> = (machine, signal) => api.get<MetricHistory>(endpoint("history", machine.projectId, { range: "1h" }), { signal });

/** The latest snapshot of each machine. */
export const useFleetReadings = (machines: readonly Machine[], active: boolean, delayMs: number) =>
  usePerMachine(machines, active, readSnapshot, delayMs);

/** Each machine's last hour, for a sparkline: history moves slowly, so once a minute. */
export const useFleetHistory = (machines: readonly Machine[], active: boolean) =>
  usePerMachine(machines, active, readHourHistory, 60_000, 15_000);
