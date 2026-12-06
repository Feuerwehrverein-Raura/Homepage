// Helfer-Register (Dezember 2026).
//
// Helfer sind Nicht-Mitglieder, die bei einem Anlass in einer Arbeitsschicht
// geholfen haben. Als Dank sind sie zum naechsten Helferanlass eingeladen
// (Anlass mit helfer_einladen, z.B. Weihnachtshock, Sommerplausch): wer seit
// dem vorherigen Helferanlass geholfen hat - ohne vorherigen in den letzten
// 12 Monaten. Beispiel: Josua Sutter half an der Chilbi 2026, also ist er
// zum Weihnachtshock 2026 eingeladen.
//
// Geloescht wird 2 Jahre nach dem letzten Einsatz (alteLoeschen, taeglich).
//
// Ins Register kommt man von Hand (Vorstand, Organisatoren) oder
// automatisch, sobald eine Gast-Anmeldung mit Schicht bestaetigt ist. Wer
// Mitglied ist (Name oder Adresse), kommt nicht hinein - Mitglieder sind
// ohnehin eingeladen.

const { nameNormal, mitgliedZumNamen } = require('./begleitpersonen');

/** Helfer werden so lange nach ihrem letzten Einsatz geloescht. */
const AUFBEWAHRUNG_JAHRE = 2;

const SCHEMA_SQL = [
    `CREATE TABLE IF NOT EXISTS helfer (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        email TEXT,
        telefon TEXT,
        notiz TEXT,
        aktiv BOOLEAN NOT NULL DEFAULT TRUE,
        erstellt_von TEXT,
        erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        geaendert_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    'CREATE INDEX IF NOT EXISTS idx_helfer_email ON helfer (LOWER(email))',
    'ALTER TABLE registrations ADD COLUMN IF NOT EXISTS helfer_id UUID REFERENCES helfer(id) ON DELETE SET NULL',
    'CREATE INDEX IF NOT EXISTS idx_registrations_helfer ON registrations (helfer_id)',
    'ALTER TABLE events ADD COLUMN IF NOT EXISTS helfer_einladen BOOLEAN NOT NULL DEFAULT FALSE'
];

async function helferSchema(pool) {
    for (const sql of SCHEMA_SQL) await pool.query(sql);
}

/** Leer -> null, sonst getrimmt und gekuerzt. */
function text(v, max) {
    const t = String(v ?? '').trim();
    return t ? t.substring(0, max) : null;
}

/** Eingaben pruefen; { fehler } oder { werte: { name, email, telefon, notiz } }. */
function eingabe(body, { teilweise = false } = {}) {
    const werte = {};
    if (!teilweise || body.name !== undefined) {
        const name = text(body.name, 200);
        if (!name) return { fehler: 'Name fehlt.' };
        werte.name = name;
    }
    if (!teilweise || body.email !== undefined) {
        const email = text(body.email, 200);
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { fehler: 'E-Mail-Adresse ungültig.' };
        werte.email = email;
    }
    if (!teilweise || body.telefon !== undefined) werte.telefon = text(body.telefon, 50);
    if (!teilweise || body.notiz !== undefined) werte.notiz = text(body.notiz, 1000);
    return { werte };
}

/** Ist die Person Mitglied (Adresse oder eindeutiger Name)? Mitglied oder null. */
async function alsMitglied(db, { name, email }) {
    if (email) {
        const r = await db.query(
            `SELECT id, vorname, nachname FROM members
             WHERE LOWER(email) = LOWER($1) AND COALESCE(status, '') NOT IN ('Ausgetreten', 'Testkonto') LIMIT 1`,
            [email]);
        // Gleiche Adresse reicht nur mit gleichem Namen: Paare teilen sich
        // oft eine Adresse (Ursula Baumgartner mit der von Edi Grossenbacher).
        const m = r.rows[0];
        if (m && nameNormal(`${m.vorname} ${m.nachname}`) === nameNormal(name)) return m;
    }
    return name ? mitgliedZumNamen(db, name) : null;
}

/** Helfer zu Name/Adresse finden: zuerst Adresse, dann Name (auch umgedreht). */
async function finden(db, { name, email }) {
    if (email) {
        const r = await db.query('SELECT * FROM helfer WHERE LOWER(email) = LOWER($1) ORDER BY erstellt_am LIMIT 1', [email]);
        if (r.rows[0]) return r.rows[0];
    }
    const n = nameNormal(name);
    if (!n) return null;
    const umgedreht = n.split(' ').reverse().join(' ');
    const r = await db.query(
        `SELECT * FROM helfer WHERE LOWER(REGEXP_REPLACE(TRIM(name), '\\s+', ' ', 'g')) IN ($1, $2)
         ORDER BY erstellt_am LIMIT 1`, [n, umgedreht]);
    return r.rows[0] || null;
}

/**
 * Bestaetigte Gast-Anmeldung mit Schicht -> Helfer im Register (neu oder
 * gefunden) und an die Anmeldung haengen. Gibt den Helfer zurueck, sonst
 * null (Mitglied, ohne Schicht, nicht bestaetigt, schon verknuepft).
 */
async function ausAnmeldung(db, reg, { von = 'automatisch' } = {}) {
    if (!reg || reg.member_id || reg.helfer_id || reg.status !== 'approved') return null;
    if (!Array.isArray(reg.shift_ids) || reg.shift_ids.filter(Boolean).length === 0) return null;
    const name = text(reg.guest_name, 200);
    if (!name) return null;
    const email = text(reg.guest_email, 200);
    if (await alsMitglied(db, { name, email })) return null;
    let notes = {};
    try { notes = reg.notes && String(reg.notes).trim().startsWith('{') ? JSON.parse(reg.notes) : {}; } catch { /* Text */ }
    let helfer = await finden(db, { name, email });
    if (!helfer) {
        helfer = (await db.query(
            `INSERT INTO helfer (name, email, telefon, erstellt_von) VALUES ($1, $2, $3, $4) RETURNING *`,
            [name, email, text(notes.phone || reg.phone, 50), von])).rows[0];
    }
    await db.query('UPDATE registrations SET helfer_id = $2 WHERE id = $1 AND helfer_id IS NULL', [reg.id, helfer.id]);
    return helfer;
}

/**
 * Eingeladene Helfer zu einem Helferanlass: aktive Helfer mit bestaetigter
 * Schicht bei einem Anlass seit dem vorherigen Helferanlass (ohne einen:
 * 12 Monate vorher) und vor diesem. [{ id, name, email, telefon, anlaesse }].
 */
async function eingeladene(db, eventId) {
    const ev = (await db.query('SELECT id, start_date FROM events WHERE id = $1', [eventId])).rows[0];
    if (!ev) return null;
    const vorher = (await db.query(
        `SELECT MAX(start_date) AS ab FROM events
         WHERE helfer_einladen AND id <> $1 AND start_date < $2
           AND COALESCE(status, '') NOT IN ('cancelled', 'rejected', 'proposed')`,
        [ev.id, ev.start_date])).rows[0].ab;
    const r = await db.query(`
        SELECT h.id, h.name, h.email, h.telefon,
               ARRAY_AGG(DISTINCT e.title ORDER BY e.title) AS anlaesse
        FROM helfer h
        JOIN registrations r ON r.helfer_id = h.id
        JOIN events e ON e.id = r.event_id
        WHERE h.aktiv
          AND r.status = 'approved'
          AND COALESCE(cardinality(r.shift_ids), 0) > 0
          AND e.start_date < $1
          AND e.start_date > COALESCE($2, $1 - INTERVAL '12 months')
        GROUP BY h.id
        ORDER BY h.name`, [ev.start_date, vorher]);
    return r.rows;
}

/**
 * Datenschutz: Helfer 2 Jahre nach ihrem letzten Einsatz (Anlass mit
 * bestaetigter Schicht) loeschen; ohne Einsatz 2 Jahre nach der Erfassung
 * (Entscheid Stefan, 06.12.2026). Die Anmeldungen bleiben, nur ohne Verweis
 * (ON DELETE SET NULL). Gibt die geloeschten Namen zurueck.
 */
async function alteLoeschen(db, { jahre = AUFBEWAHRUNG_JAHRE } = {}) {
    const r = await db.query(`
        DELETE FROM helfer h
        WHERE COALESCE(
                (SELECT MAX(e.start_date) FROM registrations r JOIN events e ON e.id = r.event_id
                 WHERE r.helfer_id = h.id AND r.status = 'approved' AND COALESCE(cardinality(r.shift_ids), 0) > 0),
                h.erstellt_am
              ) < NOW() - make_interval(years => $1)
        RETURNING h.name`, [jahre]);
    return r.rows.map((x) => x.name);
}

/** Taeglich alte Helfer loeschen (erster Lauf nach 5 Minuten). */
function loeschenStarten(pool, log = console) {
    const lauf = () => alteLoeschen(pool)
        .then((namen) => { if (namen.length) log.log(`Helfer-Register: ${namen.length} nach 2 Jahren geloescht`); })
        .catch((e) => log.error('Helfer-Register: Loeschen fehlgeschlagen:', e.message));
    setTimeout(lauf, 5 * 60 * 1000);
    return setInterval(lauf, 24 * 60 * 60 * 1000);
}

module.exports = { SCHEMA_SQL, AUFBEWAHRUNG_JAHRE, helferSchema, eingabe, alsMitglied, finden, ausAnmeldung,
    eingeladene, alteLoeschen, loeschenStarten };
