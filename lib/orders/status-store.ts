"use client";

import { useSyncExternalStore } from "react";
import { tenantBase } from "@/lib/tenant-client";
import type { OrderStatus, StatusEntry, StatusMap } from "./types";

const EMPTY_MAP: StatusMap = Object.freeze({});
let confirmed = EMPTY_MAP;
let visible = EMPTY_MAP;
let error: string | null = null;
let generation = 0;

// A new snapshot must not undo a tap still on its way to the server.
// Serialize writes per ticket so Ready cannot arrive after Done.
const pending = new Map<string, { entry: StatusEntry; done: Promise<void> }>();
const listeners = new Set<() => void>();
type WriteListener = (id: string, failed: boolean) => void;
const writeListeners = new Set<WriteListener>();

function emit() {
  visible = { ...confirmed };
  for (const [id, { entry }] of pending) visible[id] = entry;
  for (const listener of listeners) listener();
}

function subscribe(callback: () => void) {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}

export function onStatusWrite(callback: WriteListener) {
  writeListeners.add(callback);
  return () => { writeListeners.delete(callback); };
}

export function getStatusSnapshot() {
  return visible;
}

export function getStatusError() {
  return error;
}

export function useStatusMap() {
  return useSyncExternalStore(subscribe, getStatusSnapshot, () => EMPTY_MAP);
}

export function useStatusError() {
  return useSyncExternalStore(subscribe, getStatusError, () => null);
}

export function dismissStatusError() {
  error = null;
  emit();
}

export function applyStatusSnapshot(
  map: StatusMap,
  capturedAt: string | null,
  changed?: Set<string>,
) {
  const next = { ...map };
  // A socket's first snapshot may have been captured before an HTTP write
  // finished. Square's order timestamp alone cannot order these status edits.
  for (const [id, entry] of Object.entries(confirmed)) {
    const incoming = next[id];
    const keep = incoming
      ? entry.updatedAt > incoming.updatedAt
      : changed?.has(id) || (capturedAt && entry.updatedAt > capturedAt);
    if (keep) next[id] = entry;
  }
  confirmed = next;
  emit();
}

export function applyStatusEvent(
  orderId: string,
  status: OrderStatus,
  updatedAt: string,
) {
  if (confirmed[orderId]?.updatedAt > updatedAt) return;
  confirmed = { ...confirmed, [orderId]: { status, updatedAt } };
  emit();
}

export function applyStatusReset() {
  generation++;
  pending.clear();
  confirmed = EMPTY_MAP;
  error = null;
  emit();
}

export function setOrderStatus(
  orderId: string,
  status: OrderStatus,
  createdAt?: string,
): Promise<void> {
  const base = tenantBase();
  const scope = generation;
  const previous = pending.get(orderId);
  const entry = { status, updatedAt: new Date(Date.now()).toISOString() };

  async function save() {
    if (previous) await previous.done;
    if (generation !== scope) return;
    let failed = false;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(`${base}/api/orders/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId, status, createdAt }),
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error("Status update failed");
      const result: StatusEntry = await response.json();
      if (!result.updatedAt || result.status !== status) throw new Error("Invalid status");
      if (generation === scope) {
        applyStatusEvent(orderId, result.status, result.updatedAt);
      }
    } catch {
      if (generation !== scope) return;
      failed = true;
      error = "Could not confirm an order update. Check the ticket and try again.";
    } finally {
      window.clearTimeout(timeout);
      if (generation === scope) {
        if (pending.get(orderId)?.entry === entry) pending.delete(orderId);
        emit();
        for (const callback of writeListeners) callback(orderId, failed);
      }
    }
  }

  const done = save();
  pending.set(orderId, { entry, done });
  emit();
  return done;
}

export async function clearAllStatuses() {
  const scope = generation;
  try {
    const response = await fetch(`${tenantBase()}/api/orders/status`, {
      method: "DELETE",
      cache: "no-store",
    });
    if (!response.ok) throw new Error("Status reset failed");
    if (scope === generation) applyStatusReset();
  } catch {
    if (scope !== generation) return;
    error = "Could not reset the orders. Check the board and try again.";
    emit();
  }
}
