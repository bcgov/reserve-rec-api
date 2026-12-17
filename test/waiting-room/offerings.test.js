'use strict';

const { admissionSatisfies } = require('../../src/handlers/waiting-room/utils/offerings');

const dayUseBooking = { activityType: 'dayuse', facilityKey: 'park#dayuse#1', startDate: '2026-07-01' };
const backcountryBooking = { activityType: 'backcountryCamp', facilityKey: 'park#backcountryCamp#1', startDate: '2026-07-01' };

const mode1Token = (fk, off) => ({ fk, dk: '2026-07-01', off, m: 1 });
const mode2Token = { fk: 'MODE2#global#1', dk: '', off: 'dayuse', m: 2 };
const legacyMode2Token = { fk: 'MODE2#global#1', dk: '' };

describe('admissionSatisfies', () => {
  it('refuses a backcountry token for a day-use booking', () => {
    const token = mode1Token('park#backcountryCamp#1', 'backcountry');
    expect(admissionSatisfies(token, { ...dayUseBooking, mode1Open: false }).code).toBe('OFFERING_MISMATCH');
  });

  it('refuses a day-use Mode 2 token for a backcountry booking', () => {
    expect(admissionSatisfies(mode2Token, { ...backcountryBooking, mode1Open: false }).code).toBe('OFFERING_MISMATCH');
  });

  it('counts an activityType no offering lists as day use', () => {
    const token = mode1Token('park#backcountryCamp#1', 'backcountry');
    const booking = { activityType: 'groupCamp', facilityKey: 'park#groupCamp#1', startDate: '2026-07-01', mode1Open: false };
    expect(admissionSatisfies(token, booking).code).toBe('OFFERING_MISMATCH');
    expect(admissionSatisfies(mode2Token, booking).ok).toBe(true);
  });

  it('reads a legacy Mode 2 token as day use', () => {
    expect(admissionSatisfies(legacyMode2Token, { ...dayUseBooking, mode1Open: false }).ok).toBe(true);
    expect(admissionSatisfies(legacyMode2Token, { ...backcountryBooking, mode1Open: false }).code).toBe('OFFERING_MISMATCH');
  });

  it('reads a legacy Mode 1 token from its facility key', () => {
    const legacy = { fk: 'park#backcountryCamp#1', dk: '2026-07-01' };
    expect(admissionSatisfies(legacy, { ...backcountryBooking, mode1Open: true }).ok).toBe(true);
  });

  it('refuses a Mode 2 token while the facility has an open Mode 1 queue', () => {
    expect(admissionSatisfies(mode2Token, { ...dayUseBooking, mode1Open: true }).code).toBe('MODE1_QUEUE_OPEN');
  });

  it("accepts a Mode 1 token for the open queue's facility and date", () => {
    const token = mode1Token('park#dayuse#1', 'dayuse');
    expect(admissionSatisfies(token, { ...dayUseBooking, mode1Open: true }).ok).toBe(true);
  });

  it.each([
    ['facility', { fk: 'park#dayuse#2' }, 'FACILITY_MISMATCH'],
    ['date', { dk: '2026-07-02' }, 'DATE_MISMATCH'],
  ])('refuses a Mode 1 token for another %s', (_, change, code) => {
    const token = { ...mode1Token('park#dayuse#1', 'dayuse'), ...change };
    expect(admissionSatisfies(token, { ...dayUseBooking, mode1Open: true }).code).toBe(code);
  });

  it("accepts a Mode 1 token for its own facility and date while Mode 2 holds the booking", () => {
    const token = mode1Token('park#dayuse#1', 'dayuse');
    expect(admissionSatisfies(token, { ...dayUseBooking, mode1Open: false })).toEqual({ ok: true });
  });

  it('refuses a Mode 1 token for another facility while only Mode 2 holds the booking', () => {
    const token = mode1Token('park#dayuse#2', 'dayuse');
    expect(admissionSatisfies(token, { ...dayUseBooking, mode1Open: false }).code).toBe('MODE2_REQUIRED');
  });
});
