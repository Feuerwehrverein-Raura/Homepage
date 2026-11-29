// Begleitpersonen als eigene Anmeldungen (November 2026).
//
// Bisher stand "3 Personen" in EINER Anmeldung, die Namen der anderen nur im
// notes-JSON (companions). Die Liste zeigte damit weniger Eintraege als
// Personen. Jetzt: Wer mehr als eine Person anmeldet, nennt jede weitere mit
// Namen, und jede wird eine eigene Anmeldung mit participants 1:
//   - Name passt genau zu EINEM Mitglied -> Anmeldung dieses Mitglieds
//     (es bekommt eine Mail "X hat dich angemeldet").
//   - sonst Gast (Name, E-Mail/Telefon falls angegeben).
// Ist das Mitglied schon angemeldet, gibt es keinen zweiten Eintrag.
// Meldet sich die Hauptperson ab, bleiben die anderen angemeldet (Entscheid
// Stefan, 29.11.2026) - notes.angemeldet_von haelt nur fest, wer es war.

const doppelteAnmeldung = require('./doppelte-anmeldung');

/** "  Hans  Muster " -> "hans muster" */
function nameNormal(s) {
    return String(s ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Fehlertext, wenn fuer mehr als eine Person nicht jede weitere einen Namen
 * hat, sonst null.
 */
function fehlendeNamen(personen, begleitung) {
    const n = Math.max(1, parseInt(personen, 10) || 1);
    const namen = (begleitung || []).filter((b) => nameNormal(b?.name)).length;
    if (n <= 1 || namen >= n - 1) return null;
    return `Bitte für jede weitere Person den Namen angeben (${n - 1} ${n - 1 === 1 ? 'Name fehlt' : 'Namen fehlen'}`
        + `${namen ? `, ${namen} angegeben` : ''}).`;
}

/**
 * Mitglied zum Namen ("Vorname Nachname" oder "Nachname Vorname"), nur wenn
 * genau eines passt; sonst null (dann Gast).
 */
async function mitgliedZumNamen(db, name) {
    const n = nameNormal(name);
    if (!n.includes(' ')) return null;
    const r = await db.query(`
        SELECT id, vorname, nachname, email FROM members
        WHERE COALESCE(status, '') <> 'Testkonto'
          AND ($1 = LOWER(TRIM(CONCAT(vorname, ' ', nachname)))
               OR $1 = LOWER(TRIM(CONCAT(nachname, ' ', vorname))))
        LIMIT 2`, [n]);
    return r.rows.length === 1 ? r.rows[0] : null;
}

/**
 * Legt fuer jede Begleitperson eine eigene Anmeldung an ([db]: Pool oder
 * Transaktions-Client). haupt = eingefuegte Zeile der Hauptperson, name =
 * ihr Name. Gibt [{ name, mitglied, reg, schon }] zurueck (schon: Mitglied
 * war bereits angemeldet, nichts eingefuegt).
 */
async function begleitungAnlegen(db, { eventId, haupt, hauptName, begleitung, status = 'pending' }) {
    const ergebnis = [];
    for (const b of begleitung || []) {
        const name = String(b?.name || '').trim().substring(0, 100);
        if (!name) continue;
        const mitglied = await mitgliedZumNamen(db, name);
        const vollName = mitglied ? [mitglied.vorname, mitglied.nachname].filter(Boolean).join(' ') : name;
        const email = mitglied ? (mitglied.email || null) : (String(b.email || '').trim() || null);
        const bestehend = await doppelteAnmeldung.bestehendeTeilnahme(db, {
            eventId, memberId: mitglied?.id || null, email: email || '', name: vollName
        });
        if (bestehend) {
            ergebnis.push({ name: vollName, mitglied, reg: bestehend, schon: true });
            continue;
        }
        const r = await db.query(`
            INSERT INTO registrations (event_id, member_id, guest_name, guest_email, notes, status)
            VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [eventId, mitglied?.id || null, vollName, email,
            JSON.stringify({
                phone: String(b.phone || '').trim() || null,
                participants: 1,
                angemeldet_von: { registration_id: haupt.id, name: hauptName || null }
            }), status]);
        ergebnis.push({ name: vollName, mitglied, reg: r.rows[0], schon: false });
    }
    return ergebnis;
}

/** Text der Mail an ein Mitglied, das jemand anders angemeldet hat. */
function mitgliedMail({ mitglied, hauptName, anlass, datum }) {
    const name = [mitglied.vorname, mitglied.nachname].filter(Boolean).join(' ');
    return {
        to: mitglied.email,
        subject: `Angemeldet: ${anlass}`,
        body: [
            `Hallo ${name}`,
            '',
            `${hauptName || 'Jemand'} hat dich für «${anlass}»${datum ? ` am ${datum}` : ''} angemeldet.`,
            '',
            'Kannst du nicht teilnehmen, melde dich bitte in der Mitglieder-App ab oder gib dem Organisator Bescheid.',
            '',
            'Freundliche Grüsse',
            'Feuerwehrverein Raura'
        ].join('\n')
    };
}

/**
 * Bestehende Anmeldungen kommender Anlaesse mit mehreren Personen und
 * Namen aufteilen (einmal beim Start, danach findet es nichts mehr). Die
 * Hauptzeile behaelt die Personen ohne Namen. Keine Mails.
 */
async function bestehendeAufteilen(pool, log = () => {}) {
    const zeilen = (await pool.query(`
        SELECT r.*, e.id AS anlass_id,
               COALESCE(NULLIF(TRIM(r.guest_name), ''), TRIM(CONCAT(m.vorname, ' ', m.nachname))) AS person_name
        FROM registrations r
        JOIN events e ON e.id = r.event_id
        LEFT JOIN members m ON m.id = r.member_id
        WHERE r.status IN ('approved', 'pending')
          AND COALESCE(cardinality(r.shift_ids), 0) = 0
          AND e.start_date >= NOW() - INTERVAL '1 day'
          AND r.notes ~ '^\\s*\\{'
          AND CASE WHEN jsonb_typeof(r.notes::jsonb -> 'companions') = 'array'
                   THEN jsonb_array_length(r.notes::jsonb -> 'companions') ELSE 0 END > 0`)).rows;
    let neu = 0;
    for (const z of zeilen) {
        const notes = JSON.parse(z.notes);
        const begleitung = notes.companions.map((c) => (typeof c === 'string' ? { name: c } : c));
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const angelegt = await begleitungAnlegen(client, {
                eventId: z.anlass_id, haupt: z, hauptName: z.person_name, begleitung, status: z.status
            });
            const rest = Math.max(1, (parseInt(notes.participants, 10) || 1) - begleitung.length);
            const neueNotes = { ...notes, participants: rest, companions: null,
                begleitung_ids: angelegt.map((a) => a.reg.id) };
            await client.query('UPDATE registrations SET notes = $2 WHERE id = $1', [z.id, JSON.stringify(neueNotes)]);
            await client.query('COMMIT');
            neu += angelegt.filter((a) => !a.schon).length;
        } catch (e) {
            await client.query('ROLLBACK');
            log('Begleitpersonen: Aufteilen fehlgeschlagen', { id: z.id, fehler: e.message });
        } finally {
            client.release();
        }
    }
    if (zeilen.length) log('Begleitpersonen: bestehende Anmeldungen aufgeteilt', { anmeldungen: zeilen.length, neu });
    return neu;
}

module.exports = { nameNormal, fehlendeNamen, mitgliedZumNamen, begleitungAnlegen, mitgliedMail, bestehendeAufteilen };
