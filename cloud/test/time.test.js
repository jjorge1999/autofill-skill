import { describe, it, expect } from 'vitest';
import { manilaDate, addDays, weekday, isWorkday, weekStart, lastReportableWorkday } from '../src/time.js';

const at = (iso) => Date.parse(iso);

describe('time helpers (Asia/Manila, UTC+8)', () => {
  it('manilaDate rolls over at 16:00 UTC', () => {
    expect(manilaDate(at('2026-11-27T15:59:00Z'))).toBe('2026-11-27');
    expect(manilaDate(at('2026-11-27T16:00:00Z'))).toBe('2026-11-28');
  });
  it('addDays crosses months', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2026-12-01', -1)).toBe('2026-11-30');
  });
  it('weekday / isWorkday / weekStart', () => {
    expect(weekday('2026-11-27')).toBe(5); // Friday
    expect(isWorkday('2026-11-27')).toBe(true);
    expect(isWorkday('2026-11-28')).toBe(false); // Saturday
    expect(weekStart('2026-11-27')).toBe('2026-11-22');
    expect(weekStart('2026-11-22')).toBe('2026-11-22');
  });
  it('lastReportableWorkday: today only from 16:30 Manila', () => {
    expect(lastReportableWorkday(at('2026-11-27T08:29:00Z'))).toBe('2026-11-26'); // Fri 16:29
    expect(lastReportableWorkday(at('2026-11-27T08:30:00Z'))).toBe('2026-11-27'); // Fri 16:30
    expect(lastReportableWorkday(at('2026-11-28T04:00:00Z'))).toBe('2026-11-27'); // Sat noon
    expect(lastReportableWorkday(at('2026-11-30T01:00:00Z'))).toBe('2026-11-27'); // Mon 09:00
  });
});
