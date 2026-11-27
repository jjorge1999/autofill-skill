import { describe, it, expect } from 'vitest';
import { effectiveHcm, effectiveXm, effectiveTempo } from '../src/status.js';

describe('effectiveHcm', () => {
  it('no row', () => expect(effectiveHcm(undefined)).toBeNull());
  it('pending wins over seen', () => expect(effectiveHcm({ hcm: 'pending', hcm_seen: 'filed' })).toEqual({ status: 'pending', verified: false }));
  for (const s of ['filed', 'leave', 'office']) {
    it(`${s} -> done verified`, () => expect(effectiveHcm({ hcm: 'failed', hcm_seen: s })).toEqual({ status: 'done', verified: true }));
  }
  it('missing -> failed verified even if PC says done', () => expect(effectiveHcm({ hcm: 'done', hcm_seen: 'missing' })).toEqual({ status: 'failed', verified: true }));
  it('unknown -> PC status', () => expect(effectiveHcm({ hcm: 'done', hcm_seen: 'unknown' })).toEqual({ status: 'done', verified: false }));
  it('null -> PC status', () => expect(effectiveHcm({ hcm: 'failed', hcm_seen: null })).toEqual({ status: 'failed', verified: false }));
});
describe('effectiveXm', () => {
  it('no row', () => expect(effectiveXm(null)).toBeNull());
  it('exists', () => expect(effectiveXm({ xm: 'failed', xm_seen: 'exists' })).toEqual({ status: 'done', verified: true }));
  it('missing', () => expect(effectiveXm({ xm: 'done', xm_seen: 'missing' })).toEqual({ status: 'failed', verified: true }));
  it('unknown', () => expect(effectiveXm({ xm: 'done', xm_seen: 'unknown' })).toEqual({ status: 'done', verified: false }));
});
describe('effectiveTempo', () => {
  it('8h done', () => expect(effectiveTempo({ tempo: 'failed', tempo_hours: 8 })).toEqual({ status: 'done', verified: true, hours: 8 }));
  it('7.5h failed', () => expect(effectiveTempo({ tempo: 'done', tempo_hours: 7.5 })).toEqual({ status: 'failed', verified: true, hours: 7.5 }));
  it('null -> PC', () => expect(effectiveTempo({ tempo: 'done', tempo_hours: null })).toEqual({ status: 'done', verified: false, hours: null }));
});
