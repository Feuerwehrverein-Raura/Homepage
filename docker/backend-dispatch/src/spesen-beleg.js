// Beleg einer Pingen-Spesenabrechnung als PDF statt Textdatei: eine
// Rechnung (A4) vom Aktuar, der das Pingen-Guthaben vorgestreckt hat, an den
// Verein in Giebenach - je Brief eine Position (Empfaenger, Sendung,
// Betrag), Total, und unten der Einzahlungsschein (QR-Rechnung) zum
// Auszahlen. Liegt als Beleg bei den Spesen (Mitglieder-App, Vorstand ->
// Spesen). Geht Chrome nicht, bleibt es beim Text (pingen-spesen.js).

const qrZahlung = require('./qr-zahlung');

const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Rechnungsempfaenger: der Verein (wie auf den Beitragsrechnungen). */
const VEREIN = { name: 'Feuerwehrverein Raura', strasse: 'Marksteinweg 12', plz: '4304', ort: 'Giebenach' };

/** Logo wie im Vereinsbrief (nachricht-layout.js). */
const LOGO = 'https://www.fwv-raura.ch/images/logo.png';

/** Bis hier passen die Positionen samt Einzahlungsschein auf eine Seite. */
const POSITIONEN_EINE_SEITE = 9;

const chf = (n) => Number(n).toFixed(2);

/**
 * HTML der Rechnung.
 * absender = { name, strasse, plz, ort } (wer vorgestreckt hat)
 * positionen = [{ datum, empfaenger, text, betrag }]
 * zahlung = { iban, name, strasse, plz, ort, betrag, mitteilung } fuer den
 *   Einzahlungsschein, oder null (ohne IBAN, oder schon bezahlt)
 */
function rechnungHtml({ titel, datum, absender, positionen, summe, zahlung }) {
    const von = absender
        ? [absender.name, absender.strasse, [absender.plz, absender.ort].filter(Boolean).join(' ')].filter(Boolean)
        : [];
    const an = [VEREIN.name, VEREIN.strasse, `${VEREIN.plz} ${VEREIN.ort}`];
    const mitSchein = zahlung && !qrZahlung.fehlt(zahlung);
    const schein = mitSchein ? qrZahlung.einzahlungsscheinHtml({ ...zahlung, zahler: VEREIN }) : '';
    // Viele Positionen: der Einzahlungsschein kommt auf eine eigene Seite
    // (SIX: immer am unteren Rand einer A4-Seite).
    const eigeneSeite = positionen.length > POSITIONEN_EINE_SEITE;
    const zeilen = positionen.map((p, i) => `<tr><td class="r">${i + 1}</td><td>${esc(p.datum || '')}</td>`
        + `<td>${esc(p.empfaenger || '')}</td><td>${esc(p.text || '')}</td><td class="r">${chf(p.betrag)}</td></tr>`)
        .join('');
    const zeilenHtml = (z) => z.map((t) => `${esc(t)}<br>`).join('');
    return `<!doctype html><html><head><meta charset="utf-8"><style>
        @page { size: A4; margin: 0; }
        * { box-sizing: border-box; }
        html, body { margin: 0; }
        body { color: #111; font-family: 'Liberation Sans', Arial, Helvetica, sans-serif; font-size: 10pt; }
        .seite { position: relative; width: 210mm; padding: 0 20mm 0 25mm; }
        .seite.fest { height: 296mm; overflow: hidden; }
        .kopf { position: relative; height: 84mm; margin-left: -25mm; margin-right: -20mm; }
        .kopf .logo { position: absolute; top: 12mm; left: 25mm; width: 35mm; }
        .kopf .logo img { width: 35mm; height: auto; display: block; }
        .kopf .verein { position: absolute; top: 12mm; left: 118mm; font-size: 20pt; font-weight: bold; line-height: 1.2; }
        .kopf .absender { position: absolute; top: 32mm; left: 118mm; font-size: 8pt; color: #333; }
        .fenster { position: absolute; left: 118mm; top: 50mm; width: 80mm; line-height: 1.35; }
        .kopf .von { position: absolute; left: 25mm; top: 50mm; width: 80mm; line-height: 1.35; }
        .kopf .von b { font-size: 10.5pt; }
        .kopf .datum { position: absolute; top: 76mm; right: 20mm; }
                h1 { font-size: 13pt; margin: 0 0 3mm; }
        p { margin: 0 0 3mm; line-height: 1.35; }
        table { width: 100%; border-collapse: collapse; font-size: 9pt; margin: 1mm 0 4mm; }
        th { text-align: left; border-bottom: 0.3mm solid #111; padding: 0.7mm 1.5mm; }
        td { border-bottom: 0.1mm solid #ccc; padding: 0.7mm 1.5mm; vertical-align: top; }
        .r { text-align: right; white-space: nowrap; }
        tr.total td { border-bottom: 0; border-top: 0.3mm solid #111; font-weight: bold; padding-top: 1.5mm; }
        tr { page-break-inside: avoid; }
        .schein { position: absolute; left: 0; bottom: 0; }
        .scheinseite { position: relative; width: 210mm; height: 296mm; page-break-before: always; }
    </style></head><body>
    <div class="seite${eigeneSeite ? '' : ' fest'}">
        <div class="kopf">
            <div class="logo"><img src="${LOGO}" alt="FWV Raura"></div>
            <div class="verein">Feuerwehrverein Raura<br>Kaiseraugst</div>
            ${von.length ? `<div class="absender">${esc([`${von[0]}, Aktuar`, ...von.slice(1)].join(' · '))}</div>` : ''}
            ${von.length ? `<div class="von"><b>${esc(von[0])}</b><br>Aktuar<br>${zeilenHtml(von.slice(1))}</div>` : ''}
            <div class="fenster">${zeilenHtml(an)}</div>
            <div class="datum">${esc([absender?.ort, datum].filter(Boolean).join(', '))}</div>
        </div>
        <h1>Rechnung Pingen-Porto${datum ? ` vom ${esc(datum)}` : ''}</h1>
        <p>Für den Briefversand des Vereins über Pingen habe ich das Guthaben vorgestreckt. Pingen hat diese Briefe
            belastet:</p>
        <table>
            <thead><tr><th class="r">Pos.</th><th>Datum</th><th>Empfänger</th><th>Sendung</th><th class="r">CHF</th></tr></thead>
            <tbody>${zeilen}<tr class="total"><td></td><td></td><td colspan="2">Total</td><td class="r">${chf(summe)}</td></tr></tbody>
        </table>
        <p>${!mitSchein ? 'Bitte auf mein Konto überweisen.' : eigeneSeite
            ? 'Bitte überweisen mit dem Einzahlungsschein auf der nächsten Seite.'
            : 'Bitte überweisen mit dem Einzahlungsschein unten.'}
            Preise je Brief laut Pingen (app.pingen.com).</p>
        ${von.length ? `<p>Freundliche Grüsse<br>${esc(von[0])}, Aktuar</p>` : ''}
        ${mitSchein && !eigeneSeite ? `<div class="schein">${schein}</div>` : ''}
    </div>
    ${mitSchein && eigeneSeite ? `<div class="scheinseite"><div class="schein">${schein}</div></div>` : ''}
    </body></html>`;
}

/** HTML -> PDF mit Chrome (puppeteer). */
async function pdfAusHtml(html) {
    const puppeteer = require('puppeteer');
    const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    try {
        const page = await browser.newPage();
        await page.setContent(html, { waitUntil: 'load' });
        return Buffer.from(await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true }));
    } finally {
        await browser.close();
    }
}

/**
 * Beleg als { inhalt, name, typ }: Rechnung als PDF, oder bei einem Fehler
 * mit Chrome der Text der Abrechnung. rendern ist in Tests ersetzbar.
 */
async function beleg({ titel, text, datum, absender, positionen, summe, zahlung },
    { rendern = pdfAusHtml, log = () => {} } = {}) {
    const dateiname = String(titel).replace(/[^\w.\- äöüÄÖÜ()]/g, '_').slice(0, 100);
    try {
        const pdf = await rendern(rechnungHtml({ titel, datum, absender, positionen, summe, zahlung }));
        return { inhalt: pdf, name: `${dateiname}.pdf`, typ: 'application/pdf' };
    } catch (e) {
        log('Spesenbeleg: PDF nicht erzeugt, Text statt dessen', { fehler: e.message });
        return {
            inhalt: Buffer.from(`${titel}\n\n${text || ''}`.trim() + '\n', 'utf8'),
            name: `${dateiname}.txt`,
            typ: 'text/plain',
        };
    }
}

module.exports = { VEREIN, POSITIONEN_EINE_SEITE, rechnungHtml, pdfAusHtml, beleg };
