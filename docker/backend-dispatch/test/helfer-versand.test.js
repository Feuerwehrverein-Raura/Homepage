// Versand an Helfer (src/helfer-versand.js): Empfaenger wie ein Mitglied,
// ohne Adresse gesondert, Platzhalter funktionieren.
const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../src/helfer-versand');
const L = require('../src/nachricht-layout');

test('alsEmpfaenger: Vor- und Nachname, nur E-Mail', () => {
    const e = V.alsEmpfaenger({ id: 'h1', name: ' Ursula  van Baum ', email: 'u@example.ch' });
    assert.deepEqual([e.vorname, e.nachname, e.email, e.id, e.helfer_id], ['Ursula', 'van Baum', 'u@example.ch', null, 'h1']);
    assert.equal(L.hatPostadresse(e), false);
    assert.equal(L.platzhalterErsetzen('Liebe {{vorname}}', e), 'Liebe Ursula');
});

test('aufteilen: wer keine Adresse hat, kommt zurueck', () => {
    const r = V.aufteilen([{ id: 1, name: 'Josua Sutter', email: null }, { id: 2, name: 'Ursula', email: 'u@example.ch' }]);
    assert.deepEqual(r.ohneEmail, ['Josua Sutter']);
    assert.deepEqual(r.mitEmail.map((h) => h.id), [2]);
});

test('laden: ohne IDs keine Abfrage', async () => {
    const pool = { query: async () => { throw new Error('darf nicht fragen'); } };
    assert.deepEqual(await V.laden(pool, []), []);
});
