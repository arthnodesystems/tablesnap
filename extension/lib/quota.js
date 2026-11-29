/*
 * TableSnap Pro — free-tier daily export quota (v2.0.0)
 *
 * - 3 CSV/TSV exports per calendar day, key "YYYY-MM-DD" (local time).
 * - Written to chrome.storage.sync AND chrome.storage.local AND
 *   chrome.storage.session; the effective count is Math.max of all copies, so
 *   uninstall/reinstall (sync survives) or clearing one area does not reset it.
 * - Each record carries an integrity hash salted per install; an edited record
 *   counts as "limit reached" instead of "zero used".
 * - A date high-water mark defeats "set the clock back" resets.
 * - navigator.locks serialises check-and-increment across popups in several
 *   windows, so parallel exports cannot slip past the limit.
 */
import { DAILY_FREE_EXPORTS, KEYS } from "./config.js";
import { djb2Hex, randomHex } from "./hash.js";

const LOCK = "tablesnap-quota";

export function todayStr(d = new Date()) {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

const sign = (rec, salt) => djb2Hex(`${rec.date}|${rec.used}|${salt}|TSQ2`, 8);

const area = (name) => {
  try {
    return chrome.storage[name] || null;
  } catch (e) {
    return null;
  }
};
const AREAS = ["local", "sync", "session"];

async function readAll(keys) {
  const out = {};
  await Promise.all(
    AREAS.map(async (n) => {
      const a = area(n);
      if (!a) return;
      try {
        out[n] = await a.get(keys);
      } catch (e) {
        out[n] = {};
      }
    })
  );
  return out;
}

async function writeAll(obj) {
  await Promise.all(
    AREAS.map(async (n) => {
      const a = area(n);
      if (!a) return;
      try {
        await a.set(obj);
      } catch (e) {}
    })
  );
}

async function getSalts(data) {
  const salts = [];
  AREAS.forEach((n) => {
    const s = data[n] && data[n][KEYS.installSalt];
    if (s && !salts.includes(s)) salts.push(s);
  });
  if (!salts.length) {
    const s = randomHex(8);
    await writeAll({ [KEYS.installSalt]: s });
    salts.push(s);
  } else {
    // Each area keeps its own salt (records are verified against all of them,
    // so Chrome Sync propagation never makes an honest record look edited).
    // New records are signed with sync's salt when present; fill empty areas.
    const canonical = (data.sync && data.sync[KEYS.installSalt]) || salts[0];
    await Promise.all(
      AREAS.filter((n) => data[n] && !data[n][KEYS.installSalt]).map(async (n) => {
        try {
          await area(n).set({ [KEYS.installSalt]: canonical });
        } catch (e) {}
      })
    );
    salts.splice(salts.indexOf(canonical), 1);
    salts.unshift(canonical);
  }
  return salts;
}

async function readState() {
  const data = await readAll([KEYS.quota, KEYS.quotaHighWater, KEYS.installSalt]);
  const salts = await getSalts(data);
  const today = todayStr();
  let hw = today;
  AREAS.forEach((n) => {
    const v = data[n] && data[n][KEYS.quotaHighWater];
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && v > hw) hw = v;
  });
  // Clock moved backwards? Keep counting against the latest day we have seen.
  const effective = hw > today ? hw : today;

  let used = 0;
  AREAS.forEach((n) => {
    const rec = data[n] && data[n][KEYS.quota];
    if (!rec || rec.date !== effective) return;
    const n2 = Math.max(0, parseInt(rec.used, 10) || 0);
    if (rec.h === undefined) {
      used = Math.max(used, n2); // v1.3.0 record (no hash yet)
    } else if (salts.some((s) => rec.h === sign({ date: rec.date, used: n2 }, s))) {
      used = Math.max(used, n2);
    } else {
      used = Math.max(used, DAILY_FREE_EXPORTS); // edited by hand
    }
  });
  return { date: effective, used, salt: salts[0] };
}

async function writeState(date, used, salt) {
  const rec = { date, used, h: sign({ date, used }, salt) };
  await writeAll({ [KEYS.quota]: rec, [KEYS.quotaHighWater]: date });
}

const withLock = (fn) => (navigator.locks ? navigator.locks.request(LOCK, fn) : fn());

/** @returns {Promise<{used:number, left:number}>} */
export async function getQuota() {
  const s = await readState();
  return { used: s.used, left: Math.max(0, DAILY_FREE_EXPORTS - s.used) };
}

/** Atomically consume one export. @returns {Promise<{allowed:boolean, used:number, left:number}>} */
export function consumeExport() {
  return withLock(async () => {
    const s = await readState();
    if (s.used >= DAILY_FREE_EXPORTS) return { allowed: false, used: s.used, left: 0 };
    const used = s.used + 1;
    await writeState(s.date, used, s.salt);
    return { allowed: true, used, left: Math.max(0, DAILY_FREE_EXPORTS - used) };
  });
}

/** Give an export back when delivery failed (e.g. clipboard blocked). */
export function refundExport() {
  return withLock(async () => {
    const s = await readState();
    if (s.used > 0) await writeState(s.date, s.used - 1, s.salt);
  });
}
