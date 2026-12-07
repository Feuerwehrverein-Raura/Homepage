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

test('Brief ohne Vorstands-Gruss, wenn der Text schon einen hat (Informieren)', () => {
    const m = { vorname: 'Cornelia', nachname: 'Lengweiler', strasse: 'Auf der Wacht 14', plz: '4303', ort: 'Kaiseraugst' };
    const mit = L.briefHtml({ betreff: 'Info', text: 'Hallo zusammen', mitglied: m, absender: 'X' });
    const ohne = L.briefHtml({ betreff: 'Info', text: 'Hallo zusammen', mitglied: m, absender: 'X', schluss: false });
    assert.match(mit, /Der Vorstand/);
    assert.doesNotMatch(ohne, /Der Vorstand/);
    assert.match(ohne, /Hallo zusammen/);
});
