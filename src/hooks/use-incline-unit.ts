import { useSyncExternalStore } from "react";
import type { InclineUnit } from "@/types";

const STORAGE_KEY = "overload_incline_unit";
const listeners = new Set<() => void>();
let current: InclineUnit | null = null;

function read(): InclineUnit {
  if (current) return current;
  try {
    current = localStorage.getItem(STORAGE_KEY) === "degrees" ? "degrees" : "percent";
  } catch {
    current = "percent";
  }
  return current;
}

export function setInclineUnit(unit: InclineUnit) {
  current = unit;
  try {
    localStorage.setItem(STORAGE_KEY, unit);
  } catch {
    // Still applies until the app is reloaded.
  }
  listeners.forEach((l) => l());
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

/** The lifter's last % / ° choice on this device. */
export function useInclineUnit(): InclineUnit {
  return useSyncExternalStore(subscribe, read, () => "percent");
}
