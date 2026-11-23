// Asia/Manila is UTC+8 all year (no DST), so a fixed offset is exact.
const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;

/** Current Manila wall-clock time as a Date; read it with the getUTC* methods. */
export function manilaNow(nowMs = Date.now()) {
  return new Date(nowMs + MANILA_OFFSET_MS);
}

export function manilaDate(nowMs = Date.now()) {
  return manilaNow(nowMs).toISOString().slice(0, 10);
}

export function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 0 = Sunday .. 6 = Saturday */
export function weekday(iso) {
  return new Date(`${iso}T00:00:00Z`).getUTCDay();
}

export function isWorkday(iso) {
  const w = weekday(iso);
  return w >= 1 && w <= 5;
}

/** Sunday of the Sun-Sat XM week containing iso. */
export function weekStart(iso) {
  return addDays(iso, -weekday(iso));
}

/** Today if it is a workday and Manila time is 16:30 or later (filing time), else the previous workday. */
export function lastReportableWorkday(nowMs = Date.now()) {
  const now = manilaNow(nowMs);
  let d = now.toISOString().slice(0, 10);
  const afterFileTime = now.getUTCHours() * 60 + now.getUTCMinutes() >= 16 * 60 + 30;
  if (isWorkday(d) && afterFileTime) return d;
  do { d = addDays(d, -1); } while (!isWorkday(d));
  return d;
}
