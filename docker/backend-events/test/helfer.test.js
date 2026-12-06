// Helfer-Register (src/helfer.js): Eingaben, Uebernahme aus bestaetigten
// Gast-Schichten, Einladung zum naechsten Helferanlass, Rechte und Routen.
// Mit TEST_DATABASE_URL gegen echtes Postgres und den echten Server.
// ACHTUNG: die Datenbank wird geleert.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const h = require('../src/helfer');

const DB = process.env.TEST_DATABASE_URL;

test('eingabe: Name Pflicht, E-Mail geprueft, teilweise', () => {
    assert.equal(h.eingabe({}).fehler, 'Name fehlt.');
    assert.equal(h.eingabe({ name: 'A', email: 'kaputt' }).fehler, 'E-Mail-Adresse ungültig.');
    assert.deepEqual(h.eingabe({ name: ' Josua Sutter ', telefon: ' ', notiz: 'Bar' }).werte,
        { name: 'Josua Sutter', email: null, telefon: null, notiz: 'Bar' });
    assert.deepEqual(h.eingabe({ notiz: 'nur Bar' }, { teilweise: true }).werte, { notiz: 'nur Bar' });
});

// ---------------------------------------------------------------------------
// Mit Datenbank

const id = (p, n) => `00000000-0000-0000-0000-${p}${String(n).padStart(12 - p.length, '0')}`;
const EDI = id('a', 1), STELLA = id('a', 2), VORSTAND = id('a', 3);
const CHILBI = id('e', 1), FASNACHT = id('e', 2), HOCK = id('e', 3), SOMMER = id('e', 4), ALT = id('e', 5);
const SCHICHT = id('5', 1);

async function seed(pool) {
    await pool.query(`INSERT INTO members (id, vorname, nachname, email, status) VALUES
        ($1, 'Edi', 'Grossenbacher', 'edi@example.ch', 'Aktivmitglied'),
        ($2, 'Stella', 'Yilmaz', 'stella@example.ch', 'Aktivmitglied'),
        ($3, 'Vera', 'Vorstand', 'vorstand@example.ch', 'Aktivmitglied')`, [EDI, STELLA, VORSTAND]);
    const ev = (i, titel, datum, einladen = false) => pool.query(
        `INSERT INTO events (id, slug, title, category, start_date, status, helfer_einladen)
         VALUES ($1, $2, $3, 'Dorffest', $4, 'planned', $5)`, [i, titel.toLowerCase().replace(/\W+/g, '-'), titel, datum, einladen]);
    await ev(ALT, 'Fasnacht 2025', '2025-02-20 18:00');
    await ev(FASNACHT, 'Fasnacht 2026', '2026-02-20 18:00');
    await ev(SOMMER, 'Sommerplausch 2026', '2026-07-01 18:00', true);
    await ev(CHILBI, 'Chilbi 2026', '2026-10-10 10:00');
    await ev(HOCK, 'Weihnachtshock 2026', '2026-12-12 18:00', true);
    await pool.query(`INSERT INTO shifts (id, event_id, name, date, start_time, end_time, needed)
        VALUES ($1, $2, 'Bar', '2026-10-10', '10:00', '14:00', 4)`, [SCHICHT, CHILBI]);
}

const gast = (pool, eventId, name, email, status = 'approved', schicht = true) => pool.query(
    `INSERT INTO registrations (event_id, guest_name, guest_email, shift_ids, notes, status)
     VALUES ($1, $2, $3, $4, '{"phone":"079 111 22 33","participants":1}', $5) RETURNING *`,
    [eventId, name, email, schicht ? [SCHICHT] : null, status]).then((r) => r.rows[0]);

test('Echte Datenbank: Uebernahme aus Gast-Schichten und Einladung zum naechsten Helferanlass',
    { skip: !DB && 'TEST_DATABASE_URL nicht gesetzt' }, async () => {
        const { Pool } = require('pg');
        const { schemaAufbauen } = require('./datenbank');
        const pool = new Pool({ connectionString: DB });
        try {
            await schemaAufbauen(pool);
            await h.helferSchema(pool);
            await seed(pool);

            // Josua half an der Chilbi -> ins Register, Telefon aus der Anmeldung
            const josua = await h.ausAnmeldung(pool, await gast(pool, CHILBI, 'Josua Sutter', null));
            assert.equal(josua.name, 'Josua Sutter');
            assert.equal(josua.telefon, '079 111 22 33');
            // derselbe nochmals (Name umgedreht) -> derselbe Eintrag
            const nochmal = await h.ausAnmeldung(pool, await gast(pool, CHILBI, 'Sutter Josua', null));
            assert.equal(nochmal.id, josua.id);
            // Mitglied (Name) -> nicht ins Register
            assert.equal(await h.ausAnmeldung(pool, await gast(pool, CHILBI, 'Yilmaz Stella', 'stella@example.ch')), null);
            // Adresse eines Mitglieds, aber anderer Name (Paar) -> doch Helferin
            const ursula = await h.ausAnmeldung(pool, await gast(pool, CHILBI, 'Ursula Baumgartner', 'edi@example.ch'));
            assert.equal(ursula.name, 'Ursula Baumgartner');
            // ohne Schicht, nicht bestaetigt -> nichts
            assert.equal(await h.ausAnmeldung(pool, await gast(pool, CHILBI, 'Nur Gast', null, 'approved', false)), null);
            assert.equal(await h.ausAnmeldung(pool, await gast(pool, CHILBI, 'Offen Gast', null, 'pending')), null);
            // Fasnacht 2026 (vor dem Sommerplausch) und 2025
            await h.ausAnmeldung(pool, await gast(pool, FASNACHT, 'Fritz Fasnacht', null));
            await h.ausAnmeldung(pool, await gast(pool, ALT, 'Alt Helfer', null));

            const hock = (await h.eingeladene(pool, HOCK)).map((x) => x.name);
            assert.deepEqual(hock, ['Josua Sutter', 'Ursula Baumgartner'],
                'Weihnachtshock: wer seit dem Sommerplausch geholfen hat');
            const sommer = (await h.eingeladene(pool, SOMMER)).map((x) => x.name);
            assert.deepEqual(sommer, ['Fritz Fasnacht'], 'Sommerplausch: ohne vorherigen Helferanlass 12 Monate');
            // Loeschen nach 2 Jahren: "Alt Helfer" (Einsatz 2025) bleibt mit
            // 2 Jahren, faellt mit 1 Jahr; ohne Einsatz zaehlt die Erfassung.
            await pool.query(`INSERT INTO helfer (name, erstellt_am) VALUES ('Nie Eingesetzt', NOW() - INTERVAL '3 years')`);
            assert.deepEqual(await h.alteLoeschen(pool), ['Nie Eingesetzt']);
            assert.deepEqual(await h.alteLoeschen(pool, { jahre: 1 }), ['Alt Helfer']);
            const reg = (await pool.query(`SELECT helfer_id FROM registrations WHERE guest_name = 'Alt Helfer'`)).rows[0];
            assert.equal(reg.helfer_id, null, 'Anmeldung bleibt, nur ohne Verweis');

            // inaktiv -> nicht eingeladen
            await pool.query('UPDATE helfer SET aktiv = false WHERE id = $1', [ursula.id]);
            assert.deepEqual((await h.eingeladene(pool, HOCK)).map((x) => x.name), ['Josua Sutter']);
        } finally {
            await pool.end();
        }
    });

test('Echter Server: Register-Routen, Rechte, Eintragen aus dem Register, Bestaetigen',
    { skip: !DB && 'TEST_DATABASE_URL nicht gesetzt' }, async (t) => {
        const { Pool } = require('pg');
        const jwt = require('jsonwebtoken');
        const { schemaAufbauen } = require('./datenbank');
        const PORT = 61915, DISPATCH_PORT = 61916, SECRET = 'test-geheim';
        const BASE = `http://127.0.0.1:${PORT}`;
        const pool = new Pool({ connectionString: DB });
        await schemaAufbauen(pool);
        await h.helferSchema(pool);
        await seed(pool);
        const dispatch = http.createServer((req, res) => {
            req.resume();
            req.on('end', () => { res.setHeader('Content-Type', 'application/json'); res.end('{"success":true}'); });
        });
        await new Promise((r) => dispatch.listen(DISPATCH_PORT, '127.0.0.1', r));
        const server = spawn('node', [path.join(__dirname, '..', 'src', 'index.js')], {
            env: { ...process.env, PORT: String(PORT), DATABASE_URL: DB, JWT_SECRET: SECRET,
                DISPATCH_API_URL: `http://127.0.0.1:${DISPATCH_PORT}`, CONTACT_EMAIL: 'kontakt-test@example.ch',
                MEMBERS_API_URL: 'http://127.0.0.1:9', ARBEITSPLAN_REMINDER_ENABLED: 'false', NODE_ENV: 'test' },
            stdio: 'ignore'
        });
        t.after(async () => { server.kill(); dispatch.close(); await pool.end(); });
        for (let i = 0; i < 50; i++) {
            try { if ((await fetch(`${BASE}/health`)).ok) break; } catch (_) { /* startet noch */ }
            await new Promise((r) => setTimeout(r, 200));
        }
        const anfrage = async (methode, pfad, token, body) => {
            const r = await fetch(BASE + pfad, { method: methode,
                headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
                body: body ? JSON.stringify(body) : undefined });
            return { status: r.status, json: await r.json() };
        };
        const vorstand = jwt.sign({ type: 'vorstand', email: 'vorstand@example.ch', groups: ['vorstand'] }, SECRET);
        const mitglied = jwt.sign({ type: 'member', sub: STELLA, email: 'stella@example.ch' }, SECRET);
        const organisator = jwt.sign({ type: 'event-organizer', event_id: CHILBI }, SECRET);

        await t.test('Mitglied ohne Anlass: kein Zugang', async () => {
            assert.equal((await anfrage('GET', '/helfer', mitglied)).status, 403);
        });

        let josua;
        await t.test('Organisator legt an, Mitglieder und Doppel abgewiesen', async () => {
            const a = await anfrage('POST', '/helfer', organisator, { name: 'Josua Sutter', notiz: 'Bar' });
            assert.equal(a.status, 201, JSON.stringify(a.json));
            josua = a.json;
            const doppelt = await anfrage('POST', '/helfer', vorstand, { name: 'sutter josua' });
            assert.equal(doppelt.json.code, 'schon_im_register');
            const mitgl = await anfrage('POST', '/helfer', vorstand, { name: 'Stella Yilmaz' });
            assert.equal(mitgl.json.code, 'ist_mitglied');
            const liste = await anfrage('GET', '/helfer', organisator);
            assert.deepEqual(liste.json.map((x) => [x.name, x.einsaetze]), [['Josua Sutter', 0]]);
        });

        await t.test('Aendern: Organisator ja, Entfernen nur Vorstand', async () => {
            const a = await anfrage('PUT', `/helfer/${josua.id}`, organisator, { telefon: '079 000 00 00' });
            assert.equal(a.json.telefon, '079 000 00 00');
            assert.equal((await anfrage('DELETE', `/helfer/${josua.id}`, organisator)).status, 403);
        });

        await t.test('Eintragen aus dem Register: Name und Verweis', async () => {
            // Chilbi ist vorbei: der Organisator-Login gilt nicht mehr, darum der Vorstand.
            const a = await anfrage('POST', `/events/${CHILBI}/registrations-as-organizer`, vorstand,
                { helfer_id: josua.id, shift_ids: [SCHICHT], benachrichtigen: false });
            assert.equal(a.status, 200, JSON.stringify(a.json));
            assert.equal(a.json.registration.guest_name, 'Josua Sutter');
            assert.equal(a.json.registration.helfer_id, josua.id);
            const liste = await anfrage('GET', '/helfer', vorstand);
            assert.equal(liste.json[0].einsaetze, 1);
            const eingeladen = await anfrage('GET', `/events/${HOCK}/helfer-eingeladen`, vorstand);
            assert.equal(eingeladen.json.helferanlass, true);
            assert.deepEqual(eingeladen.json.helfer.map((x) => x.name), ['Josua Sutter']);
        });

        await t.test('Gast bestaetigt -> automatisch im Register', async () => {
            const reg = await gast(pool, CHILBI, 'Neu Helferin', 'neu@example.ch', 'pending');
            const a = await anfrage('POST', `/registrations/${reg.id}/approve`, vorstand);
            assert.equal(a.status, 200, JSON.stringify(a.json));
            await new Promise((r) => setTimeout(r, 300));
            const liste = await anfrage('GET', '/helfer', vorstand);
            assert.ok(liste.json.some((x) => x.name === 'Neu Helferin' && x.email === 'neu@example.ch'));
        });

        await t.test('Anlass als Helferanlass markieren', async () => {
            const a = await anfrage('PUT', `/events/${CHILBI}`, vorstand, { helfer_einladen: true });
            assert.equal(a.status, 200, JSON.stringify(a.json));
            const ev = (await pool.query('SELECT helfer_einladen FROM events WHERE id = $1', [CHILBI])).rows[0];
            assert.equal(ev.helfer_einladen, true);
        });
    });
