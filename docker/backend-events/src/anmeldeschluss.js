// Anmeldeschluss gilt bis Ende des Tages (Dezember 2026).
//
// "Anmeldeschluss 6.12." heisst fuer alle: am 6.12. kann man sich noch
// anmelden. Gespeichert wurde ohne Uhrzeit aber 6.12. 00:00 - die Anmeldung
// schloss damit einen Tag zu frueh (Weihnachtshock 2026). Darum: ohne
// Uhrzeit oder mit 00:00 gilt 23:59 jenes Tages; nur eine ausdruecklich
// andere Uhrzeit (z.B. 21:00) bleibt (Entscheid Stefan, 06.12.2026).

const STANDARD = '23:59';

/**
 * Wert zum Speichern: "2026-12-06" / "2026-12-06T00:00" / "2026-12-06 00:00:00"
 * -> "2026-12-06 23:59:00"; andere Uhrzeit bleibt; leer -> null; Unlesbares
 * unveraendert (die Datenbank meldet den Fehler wie bisher).
 */
function normal(wert) {
    if (wert === undefined) return undefined;
    if (wert === null || String(wert).trim() === '') return null;
    const m = String(wert).trim().match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/);
    if (!m) return wert;
    const ohneZeit = m[2] === undefined || (m[2] === '00' && m[3] === '00');
    return `${m[1]} ${ohneZeit ? STANDARD : `${m[2]}:${m[3]}`}:00`;
}

/** Im Body (falls vorhanden) normalisieren; gibt den Body zurueck. */
function imBody(body) {
    if (body && Object.prototype.hasOwnProperty.call(body, 'registration_deadline')) {
        body.registration_deadline = normal(body.registration_deadline);
    }
    return body;
}

module.exports = { STANDARD, normal, imBody };
