/** Effective statuses: what Infor/Tempo was seen to hold wins; otherwise what the PC believes. */
export function effectiveHcm(row) {
  if (!row) return null;
  if (row.hcm === 'pending') return { status: 'pending', verified: false };
  if (row.hcm_seen === 'filed' || row.hcm_seen === 'leave' || row.hcm_seen === 'office') return { status: 'done', verified: true };
  if (row.hcm_seen === 'missing') return { status: 'failed', verified: true };
  return { status: row.hcm, verified: false };
}

export function effectiveXm(row) {
  if (!row) return null;
  if (row.xm_seen === 'exists') return { status: 'done', verified: true };
  if (row.xm_seen === 'missing') return { status: 'failed', verified: true };
  return { status: row.xm, verified: false };
}

export function effectiveTempo(row) {
  if (!row) return null;
  if (typeof row.tempo_hours === 'number') return { status: row.tempo_hours >= 8 ? 'done' : 'failed', verified: true, hours: row.tempo_hours };
  return { status: row.tempo, verified: false, hours: null };
}
