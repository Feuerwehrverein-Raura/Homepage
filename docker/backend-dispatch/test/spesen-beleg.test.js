// Rechnung der Pingen-Spesen als PDF (src/spesen-beleg.js, pingen-spesen.js):
// Positionen je Brief, Einzahlungsschein mit dem Verein als Zahler, Text als
// Rueckfall, alte Textbelege umstellen.
const test = require('node:test');
const assert = require('node:assert/strict');
const B = require('../src/spesen-beleg');
const P = require('../src/pingen-spesen');
const Q = require('../src/qr-zahlung');

const aktuar = { id: 'a1', vorname: 'Stefan', nachname: 'Müller', iban: 'CH9300762011623852957',
    strasse: 'Rosenweg 9', plz: '4303', ort: 'Kaiseraugst' };
const zahlung = { iban: aktuar.iban, name: 'Stefan Müller', strasse: 'Rosenweg 9', plz: '4303',
    ort: 'Kaiseraugst', betrag: 3, mitteilung: 'Pingen' };
const pdfAttrappe = async (html) => Buffer.concat([Buffer.from('%PDF-'), Buffer.from(html)]);
const positionen = [
    { datum: '03.11.2026', empfaenger: 'Steve Aerni', text: 'Einladung: Preisjassen', betrag: 1.63 },
    { datum: '03.11.2026', empfaenger: 'Ursula Meyer', text: 'Einladung: Preisjassen', betrag: 1.37 },
];

test('Rechnung: Positionen, Total, Verein als Empfaenger und Zahler im Einzahlungsschein', async () => {
    const b = await B.beleg({ titel: 'Pingen 03.11.2026', datum: '03.11.2026', absender: { name: 'Stefan Müller',
        strasse: 'Rosenweg 9', plz: '4303', ort: 'Kaiseraugst' }, positionen, summe: 3, zahlung },
    { rendern: pdfAttrappe });
    assert.equal(b.typ, 'application/pdf');
    assert.match(b.name, /\.pdf$/);
    const html = b.inhalt.toString();
    assert.match(html, /Steve Aerni/);
    assert.match(html, /Ursula Meyer/);
    assert.match(html, /3\.00/);
    assert.match(html, /4304 Giebenach/);
    assert.match(html, /Empfangsschein/);
    assert.match(html, /Zahlbar durch<\/div><div class="w">Feuerwehrverein Raura/);
});

test('QR-Inhalt: Verein als Zahlungspflichtiger', () => {
    const z = Q.inhalt({ ...zahlung, zahler: B.VEREIN }).split('\n');
    assert.equal(z.length, 31);
    assert.deepEqual(z.slice(20, 27), ['S', 'Feuerwehrverein Raura', 'Marksteinweg', '12', '4304', 'Giebenach', 'CH']);
    assert.deepEqual(Q.inhalt(zahlung).split('\n').slice(20, 27), ['', '', '', '', '', '', '']);
});

test('Ohne Zahlung kein Einzahlungsschein', () => {
    const html = B.rechnungHtml({ titel: 'T', positionen, summe: 3, zahlung: null });
    assert.doesNotMatch(html, /Empfangsschein/);
});

test('Viele Positionen: Einzahlungsschein auf eigener Seite', () => {
    const viele = Array.from({ length: B.POSITIONEN_EINE_SEITE + 1 }, () => positionen[0]);
    assert.match(B.rechnungHtml({ titel: 'T', positionen: viele, summe: 1, zahlung }), /class="scheinseite"/);
    assert.doesNotMatch(B.rechnungHtml({ titel: 'T', positionen, summe: 1, zahlung }), /class="scheinseite"/);
});

test('Geht Chrome nicht, bleibt es beim Text', async () => {
    const b = await B.beleg({ titel: 'T', text: 'Zeile', positionen, summe: 3 },
        { rendern: async () => { throw new Error('kein Chrome'); } });
    assert.equal(b.typ, 'text/plain');
    assert.equal(b.inhalt.toString(), 'T\n\nZeile\n');
});

function db({ spesen = [], briefe = [] } = {}) {
    const eingefuegt = [];
    const geaendert = [];
    return { eingefuegt, geaendert, async query(sql, w) {
        if (sql.includes('WHERE spesen_id IS NULL')) return { rows: spesen };
        if (sql.includes("beleg_typ = 'text/plain'")) return { rows: spesen };
        if (sql.includes("'%aktuar%'")) return { rows: [aktuar] };
        if (sql.includes('FROM dispatch_log')) return { rows: briefe };
        if (sql.includes('INSERT INTO spesen')) { eingefuegt.push(w); return { rows: [{ id: 's1' }] }; }
        if (sql.startsWith('UPDATE spesen')) { geaendert.push(w); return { rows: [] }; }
        if (sql.startsWith('UPDATE pingen_abrechnungen')) return { rows: [] };
        throw new Error('unerwartet: ' + sql);
    } };
}

test('Neue Abrechnung kommt als Rechnung mit Positionen je Brief in die Spesen', async () => {
    const d = db({
        spesen: [{ id: 7, art: 'taeglich', titel: 'Spesenabrechnung Pingen', text: 'x', summe: '3.00',
            letter_ids: ['L1', 'L2'], erstellt_am: '2026-11-03T17:00:00Z' }],
        briefe: [
            { subject: 'Einladung', recipient_address: JSON.stringify({ name: 'Steve Aerni' }), kosten: '1.63',
                created_at: '2026-11-03T10:00:00Z' },
            { subject: 'Einladung', recipient_address: '{}', kosten: '1.37', created_at: '2026-11-03T10:00:00Z' },
        ],
    });
    assert.equal(await P.alsSpesenEintragen(d, () => {}, { rendern: pdfAttrappe }), 1);
    const [w] = d.eingefuegt;
    assert.equal(w[7], 'application/pdf');
    const html = w[5].toString();
    assert.match(html, /Steve Aerni/);
    assert.match(html, /\(ohne Name\)/);
    assert.match(html, /Empfangsschein/);
});

test('Alte Textbelege werden PDF, Einzahlungsschein nur wenn noch nicht bezahlt', async () => {
    const d = db({ spesen: [
        { id: 'offen', status: 'eingereicht', art: 'taeglich', letter_ids: [], titel: 'A', text: 'a', summe: '1.63',
            erstellt_am: '2026-11-04T17:00:00Z' },
        { id: 'bezahlt', status: 'bezahlt', art: 'nachtrag', letter_ids: [], titel: 'B', text: 'b', summe: '146.06',
            erstellt_am: '2026-11-03T15:50:00Z' },
    ] });
    assert.equal(await P.textBelegeAufPdf(d, () => {}, { rendern: pdfAttrappe }), 2);
    const [offen, bezahlt] = d.geaendert;
    assert.equal(offen[3], 'application/pdf');
    assert.match(offen[1].toString(), /Empfangsschein/);
    assert.doesNotMatch(bezahlt[1].toString(), /Empfangsschein/);
    assert.match(bezahlt[1].toString(), /Einladung Chilbi/);
});

test('Datum in Zuerich', () => {
    assert.equal(P.zuerichDatum('2026-11-03T23:30:00Z'), '04.11.2026');
});
