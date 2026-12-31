import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { RACE_WINDOW_END_ISO, RACE_WINDOW_START_ISO } from './config.mjs';
import { isFxSymbol } from './market-data.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const TAG_RE = /^mf1\.([0-9a-f]{8})\.(\d+)$/i;
const OPEN_STATUSES = new Set(['new', 'accepted', 'pending', 'pending_new', 'partially_filled', 'pending_cancel', 'pending_replace', 'held']);
const ACCEPTED_STATUSES = new Set(['new', 'accepted', 'pending', 'pending_new', 'partially_filled', 'filled', 'canceled', 'expired', 'done_for_day', 'replaced']);

export function createInitialState(commit8 = '00000000') {
  const c8 = String(commit8 ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(c8)) throw new Error(`Invalid commit8: ${commit8}`);
  return {
    version: 1,
    commit8: c8,
    orderCounter: 0,
    windowFills: 0,
    taggedAccepted: 0,
    totalAccepted: 0,
    outOfClassFills: 0,
    fxDay: '',
    dayStartEquityUsd: 0,
    dailyHalted: false,
    consecutiveLosses: 0,
    globalCooldownUntilMs: 0,
    lastOrderAtMs: 0,
    positions: {},
    pendingCloses: {},
    pairCooldownUntil: {},
    lastQuoteSnapshot: {},
    recentOrders: [],
  };
}

function fsyncDirSafe(dirPath) {
  let fd;
  try {
    fd = openSync(dirPath, 'r');
    fsyncSync(fd);
  } catch {
    // Ignore on filesystems disallowing dir fsync.
  } finally {
    if (fd != null) closeSync(fd);
  }
}

function writeAtomicSync(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  const fd = openSync(tmpPath, 'w', 0o600);
  try {
    const buf = Buffer.from(content, 'utf8');
    let written = 0;
    while (written < buf.length) {
      written += writeSync(fd, buf, written, buf.length - written);
    }
    fsyncSync(fd);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
  fsyncDirSafe(dir);
}

export function loadState(statePath, commit8) {
  const base = createInitialState(commit8);
  if (!existsSync(statePath)) return base;
  const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  return {
    ...base,
    ...parsed,
    commit8: base.commit8,
    positions: parsed.positions && typeof parsed.positions === 'object' ? parsed.positions : {},
    pendingCloses: parsed.pendingCloses && typeof parsed.pendingCloses === 'object' ? parsed.pendingCloses : {},
    pairCooldownUntil: parsed.pairCooldownUntil && typeof parsed.pairCooldownUntil === 'object' ? parsed.pairCooldownUntil : {},
    lastQuoteSnapshot: parsed.lastQuoteSnapshot && typeof parsed.lastQuoteSnapshot === 'object' ? parsed.lastQuoteSnapshot : {},
    recentOrders: Array.isArray(parsed.recentOrders) ? parsed.recentOrders : [],
  };
}

export function saveState(statePath, state) {
  writeAtomicSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

export function writeHeartbeat(heartbeatPath, payload) {
  writeAtomicSync(heartbeatPath, `${JSON.stringify(payload, null, 2)}\n`);
}

export function allocateClientOrderId(state, commit8, statePath) {
  const c8 = String(commit8 ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(c8)) throw new Error(`Invalid RACE_COMMIT8: ${commit8}`);
  state.commit8 = c8;
  state.orderCounter = Math.max(0, Number(state.orderCounter) || 0) + 1;
  if (statePath) saveState(statePath, state);
  return `mf1.${c8}.${state.orderCounter}`;
}

export function reconcileOrdersFromHistory(state, orders) {
  if (!Array.isArray(orders)) {
    throw new Error('reconcileOrdersFromHistory expected orders array');
  }
  const winStartMs = Date.parse(RACE_WINDOW_START_ISO);
  const winEndMs = Date.parse(RACE_WINDOW_END_ISO);
  let maxCounter = Math.max(0, Number(state.orderCounter) || 0);
  let fxFills = 0;
  let outOfClassFills = 0;
  let taggedAccepted = 0;
  let totalAccepted = 0;
  const pendingOrders = [];
  const ordersByClientId = new Map();

  for (const ord of orders) {
    const cid = String(ord?.client_order_id ?? '');
    if (cid.startsWith('mf1:')) continue;
    if (cid) ordersByClientId.set(cid, ord);

    const match = cid.match(TAG_RE);
    if (match) {
      const n = Number(match[2]);
      if (Number.isFinite(n) && n > maxCounter) maxCounter = n;
    }

    const status = String(ord?.status ?? '').toLowerCase();
    const tsRaw = ord?.accepted_at ?? ord?.created_at ?? '';
    const tsMs = tsRaw ? Date.parse(tsRaw) : NaN;
    const inWindow = Number.isFinite(tsMs) && tsMs >= winStartMs && tsMs <= winEndMs;

    if (inWindow && ACCEPTED_STATUSES.has(status)) {
      totalAccepted += 1;
      if (match && match[1].toLowerCase() === state.commit8) taggedAccepted += 1;
    }

    const filledQty = Number(ord?.filled_qty ?? 0);
    const totalQty = Number(ord?.qty ?? 0);
    const isFx = ord?.asset_class === 'fx' && isFxSymbol(ord?.symbol);
    if (filledQty > 0) {
      if (isFx && inWindow) fxFills += 1;
      else if (!isFx) outOfClassFills += 1;
    }

    const isOpenNotional = !Number.isFinite(totalQty) || totalQty <= 0 ? Number(ord?.notional ?? 0) > 0 : false;
    if (isFx && OPEN_STATUSES.has(status) && (totalQty > filledQty + 1e-9 || isOpenNotional)) {
      pendingOrders.push({
        id: ord?.id ?? null,
        client_order_id: cid,
        symbol: ord.symbol,
        side: String(ord?.side ?? '').toLowerCase(),
        remainingQty: totalQty > filledQty + 1e-9 ? totalQty - filledQty : 0,
        remainingNotionalUsd: isOpenNotional ? Number(ord?.notional ?? 0) : 0,
        status,
      });
    }
  }

  state.orderCounter = maxCounter;
  state.windowFills = fxFills;
  state.outOfClassFills = outOfClassFills;
  state.taggedAccepted = taggedAccepted;
  state.totalAccepted = totalAccepted;
  return { state, pendingOrders, ordersByClientId };
}

/** Atomic exclusive lockfile resisting empty-file creation races and ENOENT races. */
export function acquireLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, `${process.pid}\n`, 0, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          const cur = Number(readFileSync(lockPath, 'utf8').trim());
          if (cur === process.pid) unlinkSync(lockPath);
        } catch {
          // Already removed.
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let raw = '';
      let mtimeMs = Date.now();
      try {
        raw = readFileSync(lockPath, 'utf8').trim();
        mtimeMs = statSync(lockPath).mtimeMs;
      } catch {
        continue; // Holder exited between EEXIST and read.
      }
      if (!raw) {
        // Lockfile may be mid-write by another process; only clear if clearly stale (> 5s).
        if (Date.now() - mtimeMs < 5000) {
          throw new Error(`Lockfile ${lockPath} is being initialized by another instance`);
        }
      } else {
        const existingPid = Number(raw);
        if (Number.isInteger(existingPid) && existingPid > 0 && existingPid !== process.pid) {
          try {
            process.kill(existingPid, 0);
            throw new Error(`Another bot instance is running with PID ${existingPid}`);
          } catch (killErr) {
            if (killErr?.code !== 'ESRCH') throw killErr;
          }
        }
      }
      try { unlinkSync(lockPath); } catch { /* ignore race */ }
    }
  }
  throw new Error(`Failed to acquire lock at ${lockPath}`);
}
