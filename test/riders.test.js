import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as riders from '../src/riders.js';

// 0.0001 degree of latitude is about 11 m.
const at = (metres) => ({ lat: 23.9 + metres / 111_320, lng: 90.3 });
const bus = (over = {}) => ({ busId: 1, name: 'Bus 1', online: true, trip: { id: 5 }, ...at(0), ...over });
const student = { id: 7, name: 'Rahim', email: 'rahim@example.com', profile: { studentId: '2630cse50466', faculty: false } };
const T0 = 1_000_000;

beforeEach(() => riders._reset());

test('a student far from every bus is only waiting', () => {
  const r = riders.update(student, at(500), [bus()], T0);
  assert.equal(r.state, 'waiting');
  assert.equal(riders.summary().waiting.count, 1);
});

test('within 100 ft for 10 seconds counts as on the bus', () => {
  riders.update(student, at(20), [bus()], T0);
  assert.equal(riders.update(student, at(20), [bus()], T0 + 9_000).state, 'waiting', 'not yet 10 s');
  const r = riders.update(student, at(20), [bus()], T0 + 10_000);
  assert.equal(r.state, 'onboard');
  assert.equal(r.busId, 1);
  const s = riders.summary();
  assert.equal(s.waiting.count, 0);
  assert.equal(s.onboard[1].count, 1);
});

test('just outside 100 ft never boards, and a break restarts the 10 seconds', () => {
  riders.update(student, at(40), [bus()], T0);
  assert.equal(riders.update(student, at(40), [bus()], T0 + 20_000).state, 'waiting');
  riders.update(student, at(10), [bus()], T0 + 30_000);
  riders.update(student, at(300), [bus()], T0 + 35_000); // walked away: the timer is reset
  assert.equal(riders.update(student, at(10), [bus()], T0 + 38_000).state, 'waiting');
});

test('a bus that is not running a trip cannot be boarded', () => {
  riders.update(student, at(5), [bus({ trip: null })], T0);
  assert.equal(riders.update(student, at(5), [bus({ trip: null })], T0 + 60_000).state, 'waiting');
  riders.update(student, at(5), [bus({ online: false })], T0 + 61_000);
  assert.equal(riders.update(student, at(5), [bus({ online: false })], T0 + 90_000).state, 'waiting');
});

test('staying with the bus keeps the student on it; moving away for 30 seconds gets them off', () => {
  riders.update(student, at(5), [bus()], T0);
  riders.update(student, at(5), [bus()], T0 + 10_000);
  const farBus = bus({ ...at(2_000) }); // the bus drove off
  assert.equal(riders.update(student, at(5), [farBus], T0 + 20_000).state, 'onboard', 'brief gap is ignored');
  assert.equal(riders.update(student, at(5), [farBus], T0 + 51_000).state, 'waiting');
});

test('when the trip ends the student is no longer on the bus', () => {
  riders.update(student, at(5), [bus()], T0);
  riders.update(student, at(5), [bus()], T0 + 10_000);
  assert.equal(riders.prune([bus({ trip: null })], T0 + 11_000), true);
  assert.equal(riders.summary().onboard[1], undefined);
});

test('a quiet phone is dropped after 3 minutes', () => {
  riders.update(student, at(500), [bus()], T0);
  assert.equal(riders.prune([bus()], T0 + 60_000), false);
  assert.equal(riders.prune([bus()], T0 + 181_000), true);
  assert.equal(riders.summary().waiting.count, 0);
});

test('public list shows name and ID, faculty first, and no e-mail or position', () => {
  riders.update({ ...student, id: 1, name: 'A Student' }, at(500), [bus()], T0);
  riders.update({ id: 2, name: 'B Faculty', email: 'f@example.com', profile: { studentId: 'FAC-001', faculty: true } }, at(600), [bus()], T0 + 1);
  const pub = riders.summary().waiting.people;
  assert.deepEqual(pub.map((p) => p.name), ['B Faculty', 'A Student']);
  assert.equal(pub[1].studentId, '2630CSE50466', 'IDs are tidied to capitals');
  assert.equal(JSON.stringify(riders.summary()).includes('example.com'), false);
  assert.equal(riders.detail()[0].email, 'f@example.com', 'the driver detail has it');
});

test('a bad student ID is not shown', () => {
  riders.update({ ...student, profile: { studentId: '<script>' } }, at(500), [bus()], T0);
  assert.equal(riders.summary().waiting.people[0].studentId, null);
});

test('stopping removes the student', () => {
  riders.update(student, at(500), [bus()], T0);
  riders.remove(7);
  assert.equal(riders.summary().waiting.count, 0);
});

test('watching without waiting: invisible until on a bus, then shown on it', () => {
  const quiet = { id: 9, name: 'Quiet', wants: false };
  riders.update(quiet, at(20), [bus()], T0);
  assert.equal(riders.summary().waiting.count, 0, 'not listed as waiting');
  assert.equal(riders.detail().length, 0, 'the driver does not see them either');
  riders.update(quiet, at(20), [bus()], T0 + 10_000);
  assert.equal(riders.summary().onboard[1].count, 1, 'but on the bus they count');
});

test('boarding takes them out of waiting, and getting off does not make them wait again', () => {
  riders.update(student, at(20), [bus()], T0);
  assert.equal(riders.summary().waiting.count, 1);
  riders.update(student, at(20), [bus()], T0 + 10_000);
  assert.equal(riders.summary().waiting.count, 0);
  assert.equal(riders.summary().onboard[1].count, 1);
  riders.update(student, at(500), [bus()], T0 + 20_000);
  riders.update(student, at(500), [bus()], T0 + 51_000); // away for 30 s: got off
  assert.equal(riders.summary().waiting.count, 0, 'arrived people are not in the waiting list');
  assert.equal(riders.summary().onboard[1], undefined);
});

test('"I missed this bus" takes them off, and that bus does not count them again for 5 minutes', () => {
  riders.update(student, at(20), [bus()], T0);
  riders.update(student, at(20), [bus()], T0 + 10_000);
  assert.equal(riders.missed(student.id, T0 + 11_000), true);
  assert.equal(riders.summary().onboard[1], undefined);
  assert.equal(riders.update(student, at(20), [bus()], T0 + 12_000).state, 'waiting');
  assert.equal(riders.update(student, at(20), [bus()], T0 + 30_000).state, 'waiting', 'still not counted on that bus');
  riders.update(student, at(20), [bus()], T0 + 11_000 + riders.MISSED_MS);
  assert.equal(riders.update(student, at(20), [bus()], T0 + 21_000 + riders.MISSED_MS).state, 'onboard', 'later it may count again');
});
