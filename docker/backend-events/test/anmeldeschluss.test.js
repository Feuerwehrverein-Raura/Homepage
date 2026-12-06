// Anmeldeschluss bis Ende des Tages (src/anmeldeschluss.js, app-ansicht.js):
// ohne Uhrzeit oder 00:00 -> 23:59; eine andere Uhrzeit bleibt.
const test = require('node:test');
const assert = require('node:assert/strict');
const f = require('../src/anmeldeschluss');
const a = require('../src/app-ansicht');

test('normal: Tag ohne Uhrzeit gilt bis 23:59, andere Uhrzeit bleibt', () => {
    assert.equal(f.normal('2026-12-06'), '2026-12-06 23:59:00');
    assert.equal(f.normal('2026-12-06T00:00'), '2026-12-06 23:59:00');
    assert.equal(f.normal('2026-12-06 00:00:00'), '2026-12-06 23:59:00');
    assert.equal(f.normal('2026-12-06T21:00'), '2026-12-06 21:00:00');
    assert.equal(f.normal('2026-12-06 18:30:00'), '2026-12-06 18:30:00');
    assert.equal(f.normal(''), null);
    assert.equal(f.normal(null), null);
    assert.equal(f.normal(undefined), undefined);
    assert.equal(f.normal('kaputt'), 'kaputt');
});

test('imBody: nur wenn das Feld mitkommt', () => {
    assert.deepEqual(f.imBody({ title: 'x' }), { title: 'x' });
    assert.deepEqual(f.imBody({ registration_deadline: '2026-12-06' }), { registration_deadline: '2026-12-06 23:59:00' });
});

test('App: am Tag des Anmeldeschlusses noch offen, Text ohne 23:59', () => {
    const ev = { id: 'e', title: 'Weihnachtshock', category: 'Ausflug mit Anmeldung', registration_required: true,
        start_date: '2026-12-12 18:00:00', registration_deadline: '2026-12-06 00:00:00', shifts: [] };
    const mittag = new Date('2026-12-06T11:00:00Z');
    assert.equal(a.anlassAnsicht(ev, { zeit: mittag }).app.anmeldung.moeglich, true, 'alte 00:00-Werte: ganzer Tag');
    const spaet = { ...ev, registration_deadline: '2026-12-06 23:59:00' };
    assert.equal(a.anlassAnsicht(spaet, { zeit: mittag }).app.anmeldung.anmeldeschluss_text, 'Sonntag, 6. Dezember 2026');
    assert.equal(a.anlassAnsicht(spaet, { zeit: new Date('2026-12-06T23:30:00Z') }).app.anmeldung.moeglich, false,
        '00:30 Zuerich am 7.12.');
    const abends = { ...ev, registration_deadline: '2026-12-06 21:00:00' };
    assert.equal(a.anlassAnsicht(abends, { zeit: mittag }).app.anmeldung.anmeldeschluss_text, 'Sonntag, 6. Dezember 2026, 21:00 Uhr');
});
