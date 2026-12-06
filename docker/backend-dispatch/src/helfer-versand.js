// Versand an Helfer aus dem Helfer-Register (api-events src/helfer.js,
// Dezember 2026): Einladung zum Helferanlass oder Anfrage. Helfer sind keine
// Mitglieder - /email/bulk kennt nur member_ids. Hier werden sie zu einem
// mitgliedsaehnlichen Empfaenger, damit Layout und Platzhalter ({{vorname}})
// gleich funktionieren wie bei Mitgliedern. Nur E-Mail: das Register kennt
// keine Postadressen; wer keine Adresse hat, kommt in ohne_email zurueck.

/** "Josua Sutter" -> { vorname: 'Josua', nachname: 'Sutter', ... } */
function alsEmpfaenger(h) {
    const teile = String(h.name || '').trim().split(/\s+/).filter(Boolean);
    return {
        id: null,
        helfer_id: h.id,
        vorname: teile[0] || '',
        nachname: teile.slice(1).join(' '),
        email: h.email || null,
        strasse: null, plz: null, ort: null,
        zustellung_email: true,
        zustellung_post: false
    };
}

/** Helfer zu den IDs laden (nur aktive), Reihenfolge nach Name. */
async function laden(pool, ids) {
    const liste = (ids || []).map(String).filter(Boolean);
    if (!liste.length) return [];
    const r = await pool.query(
        'SELECT id, name, email FROM helfer WHERE id::text = ANY($1::text[]) AND aktiv ORDER BY LOWER(name)', [liste]);
    return r.rows;
}

/** Aufteilen in mit und ohne E-Mail-Adresse. */
function aufteilen(helfer) {
    return {
        mitEmail: helfer.filter((h) => h.email),
        ohneEmail: helfer.filter((h) => !h.email).map((h) => h.name)
    };
}

module.exports = { alsEmpfaenger, laden, aufteilen };
