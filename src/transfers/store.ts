import { useSyncExternalStore } from 'react';

import { activeProfile, credentialsFor, profileName } from '@/session/servers';

export type TransferStatus = 'queued' | 'active' | 'done' | 'error' | 'cancelled' | 'paused';

export type Transfer = {
  id: string;
  kind: 'upload' | 'download';
  name: string;
  /** Where it comes from: "source:/path" for downloads; empty for uploads (this device). */
  from: string;
  /** Where it goes: "source:/dir/" for uploads, the device folder for downloads, "" for Open with. */
  target: string;
  status: TransferStatus;
  loaded: number;
  /** 0 when unknown (zip archives are built on the fly). */
  total: number;
  error?: string;
  /** Epoch ms. */
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** Smoothed transfer rate in bytes per second while active. */
  rate?: number;
  /** Whether retryTransfer() can run it again. */
  retryable: boolean;
  /** Server profile it belongs to; it keeps using that server after a switch. */
  serverId: string;
  /** That server's name when the transfer started, in case the server is removed later. */
  serverLabel: string;
};

type Internal = Transfer & {
  /** Batch it counts toward in the overall progress (see batchProgress). */
  batch: number;
  /** What it added to its batch's settled totals when it finished. */
  settled?: { loaded: number; total: number };
  cancel?: () => void;
  /** Pauses the current native task with resumable state (downloads); cancel() is the fallback. */
  pause?: () => void;
  restart?: () => void;
  /** Drops what it keeps for a retry (a partial download) once it leaves the list. */
  discard?: () => void;
  /** Id of the job run that owns the transfer; a job from an older run bails (see isStopped). */
  runId?: number;
  lastSampleAt?: number;
  lastSampleLoaded?: number;
};

const FINISHED: readonly TransferStatus[] = ['done', 'error', 'cancelled'];

export function isRunning(t: Pick<Transfer, 'status'>) {
  return t.status === 'queued' || t.status === 'active';
}

export function isPaused(t: Pick<Transfer, 'status'>) {
  return t.status === 'paused';
}

let runCounter = 0;

/** A fresh id for one queued run of a transfer's job (see isStopped). */
export function nextRunId() {
  return ++runCounter;
}

/**
 * Whether the job behind a transfer should stop: the transfer was cancelled or paused, or a
 * newer run replaced it (pause + resume queues a fresh job while the old one may still be
 * waking up from its cancel — the old one must exit instead of running beside the new one).
 */
export function isStopped(id: string, runId?: number) {
  const t = getTransfer(id);
  if (!t || t.status === 'cancelled' || t.status === 'paused') return true;
  return runId !== undefined && t.runId !== runId;
}

let transfers: Internal[] = [];
const listeners = new Set<() => void>();
let counter = 0;

/**
 * Transfers started while others were still running form one batch, so the overall
 * progress keeps counting files that finished instead of jumping back as they leave the
 * running list. A new batch starts once everything has settled.
 */
let batch = { id: 0, loaded: 0, total: 0 };

function joinBatch(): number {
  if (!transfers.some(isRunning)) batch = { id: batch.id + 1, loaded: 0, total: 0 };
  return batch.id;
}

function emit() {
  if (emitTimer) {
    clearTimeout(emitTimer);
    emitTimer = null;
  }
  lastEmitAt = Date.now();
  transfers = [...transfers];
  listeners.forEach((l) => l());
}

/**
 * Native tasks report progress hundreds of times a second; re-rendering on each one keeps
 * the JS thread so busy that taps (like Cancel) get lost. Byte counts publish at most every
 * PROGRESS_INTERVAL ms; status changes still publish at once.
 *
 * The progress events themselves publish once the interval has passed: React Native pauses
 * timers in the background, and the notification should keep up there too. The timer only
 * publishes the last update of a burst.
 */
const PROGRESS_INTERVAL = 250;
let emitTimer: ReturnType<typeof setTimeout> | null = null;
let lastEmitAt = 0;

function emitSoon() {
  const wait = lastEmitAt + PROGRESS_INTERVAL - Date.now();
  if (wait <= 0) emit();
  else emitTimer ??= setTimeout(emit, wait);
}

export function addTransfer(
  t: Omit<
    Transfer,
    'id' | 'status' | 'loaded' | 'createdAt' | 'retryable' | 'serverId' | 'serverLabel'
  >,
  restart?: () => void,
): string {
  counter += 1;
  const id = `${Date.now().toString(36)}-${counter}`;
  const profile = activeProfile();
  const batchId = joinBatch();
  transfers.push({
    ...t,
    id,
    batch: batchId,
    serverId: profile?.id ?? '',
    serverLabel: profile ? profileName(profile) : '',
    status: 'queued',
    loaded: 0,
    createdAt: Date.now(),
    retryable: !!restart,
    restart,
  });
  emit();
  return id;
}

/** Sets the job that retryTransfer() re-queues (when it isn't known at addTransfer time). */
export function setRestart(id: string, restart: () => void) {
  updateTransfer(id, { restart, retryable: true });
}

export function updateTransfer(id: string, patch: Partial<Internal>) {
  const idx = transfers.findIndex((t) => t.id === id);
  if (idx === -1) return;
  const prev = transfers[idx];
  const next: Internal = { ...prev, ...patch };
  const now = Date.now();
  if (patch.status === 'active' && !prev.startedAt) {
    next.startedAt = now;
    next.lastSampleAt = now;
    next.lastSampleLoaded = next.loaded;
  }
  if (patch.status && FINISHED.includes(patch.status)) {
    next.finishedAt = now;
    next.rate = undefined;
    if (isRunning(prev) && next.batch === batch.id) {
      // Done counts in full; a failed or cancelled one stops holding the bar back.
      const loaded = patch.status === 'done' ? next.total || next.loaded : next.loaded;
      next.settled = { loaded, total: patch.status === 'done' ? loaded : next.loaded };
      batch.loaded += next.settled.loaded;
      batch.total += next.settled.total;
    }
  } else if (patch.loaded !== undefined && next.lastSampleAt !== undefined) {
    // Rate over ~1 s windows, smoothed so the number doesn't jitter.
    const dt = now - next.lastSampleAt;
    if (dt >= 1000) {
      const instant = ((next.loaded - (next.lastSampleLoaded ?? 0)) * 1000) / dt;
      next.rate = prev.rate === undefined ? instant : prev.rate * 0.6 + instant * 0.4;
      next.lastSampleAt = now;
      next.lastSampleLoaded = next.loaded;
    }
  }
  transfers[idx] = next;
  const progressOnly = Object.keys(patch).every((k) => k === 'loaded' || k === 'total');
  if (progressOnly) emitSoon();
  else emit();
}

export function getTransfer(id: string): Internal | undefined {
  return transfers.find((t) => t.id === id);
}

/** Bytes still to send by uploads queued, running or paused into `source` on the active server. */
export function pendingUploadBytes(source: string): number {
  const serverId = activeProfile()?.id ?? '';
  return transfers
    .filter(
      (t) =>
        t.kind === 'upload' &&
        (isRunning(t) || isPaused(t)) &&
        t.serverId === serverId &&
        t.target.startsWith(`${source}:`),
    )
    .reduce((sum, t) => sum + Math.max(0, t.total - t.loaded), 0);
}

/** Base URL and auth header of the server a transfer belongs to (throws once signed out). */
export function transferCredentials(id: string) {
  return credentialsFor(getTransfer(id)?.serverId ?? '');
}

export function cancelTransfer(id: string) {
  const t = getTransfer(id);
  if (!t || (!isRunning(t) && !isPaused(t))) return;
  const cancel = t.cancel;
  updateTransfer(id, { status: 'cancelled' });
  cancel?.();
}

/**
 * Stops a transfer for now, keeping what it already has (partial download bytes in the cache,
 * chunks the server confirmed) so resumeTransfer() continues from where it stopped.
 */
export function pauseTransfer(id: string) {
  const t = getTransfer(id);
  if (!t || !isRunning(t) || !t.restart) return;
  const pause = t.pause;
  const cancel = t.cancel;
  updateTransfer(id, { status: 'paused', cancel: undefined, pause: undefined, rate: undefined });
  if (pause) pause();
  else cancel?.();
}

/** Re-queues a paused transfer; its job picks up from the bytes or chunks it left off at. */
export function resumeTransfer(id: string) {
  const t = getTransfer(id);
  if (!t || !isPaused(t) || !t.restart) return;
  updateTransfer(id, {
    batch: joinBatch(),
    status: 'queued',
    error: undefined,
    startedAt: undefined,
    finishedAt: undefined,
    rate: undefined,
    lastSampleAt: undefined,
    lastSampleLoaded: undefined,
    cancel: undefined,
  });
  t.restart();
}

/** Queues a failed or cancelled transfer again from the start. */
export function retryTransfer(id: string) {
  const t = getTransfer(id);
  if (!t?.restart || isRunning(t)) return;
  if (t.batch === batch.id && t.settled) {
    batch.loaded -= t.settled.loaded;
    batch.total -= t.settled.total;
  }
  updateTransfer(id, {
    batch: joinBatch(),
    settled: undefined,
    status: 'queued',
    loaded: 0,
    error: undefined,
    startedAt: undefined,
    finishedAt: undefined,
    rate: undefined,
    lastSampleAt: undefined,
    lastSampleLoaded: undefined,
    cancel: undefined,
  });
  t.restart();
}

export function clearFinished() {
  // Paused transfers are still in progress from the user's point of view; they stay.
  for (const t of transfers) if (!isRunning(t) && !isPaused(t)) t.discard?.();
  transfers = transfers.filter((t) => isRunning(t) || isPaused(t));
  emit();
}

/**
 * Overall progress of the current batch: what has settled plus what's still running.
 * `total` is 0 while any running transfer's size is unknown (zip archives).
 */
export function batchProgress(running: readonly Transfer[]) {
  let loaded = batch.loaded;
  let total = batch.total;
  let known = true;
  for (const x of running) {
    loaded += x.loaded;
    total += x.total;
    if (x.total <= 0) known = false;
  }
  return { loaded, total: known ? total : 0 };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const subscribeTransfers = subscribe;

export const getTransfers = () => transfers as readonly Transfer[];

export function useTransfers(): readonly Transfer[] {
  return useSyncExternalStore(subscribe, getTransfers);
}

/** Runs async jobs with a concurrency cap, in submission order. */
export function createQueue(limit: number) {
  const waiting: (() => Promise<void>)[] = [];
  let running = 0;
  const next = () => {
    while (running < limit && waiting.length > 0) {
      const job = waiting.shift()!;
      running += 1;
      void job().finally(() => {
        running -= 1;
        next();
      });
    }
  };
  return (job: () => Promise<void>) => {
    waiting.push(job);
    next();
  };
}
