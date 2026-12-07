// Begleitpersonen als eigene Anmeldungen (src/begleitpersonen.js): Namen
// Pflicht, Mitglieder per Name erkannt, Gaeste einzeln, bestehende
// Anmeldungen aufgeteilt. Mit TEST_DATABASE_URL gegen echtes Postgres und
// den echten Server. ACHTUNG: die Datenbank wird geleert.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const b = require('../src/begleitpersonen');

const DB = process.env.TEST_DATABASE_URL;

test('fehlendeNamen: ab 2 Personen braucht jede weitere einen Namen', () => {
    assert.equal(b.fehlendeNamen(1, []), null);
    assert.equal(b.fehlendeNamen(undefined, undefined), null);
    assert.equal(b.fehlendeNamen(2, [{ name: 'Anna Muster' }]), null);
    assert.match(b.fehlendeNamen(2, []), /1 Name fehlt/);
    assert.match(b.fehlendeNamen(3, [{ name: 'Anna' }, { name: '  ' }]), /2 Namen fehlen, 1 angegeben/);
});

test('mitgliedMail: wer hat wen wofuer angemeldet', () => {
    const m = b.mitgliedMail({ mitglied: { vorname: 'Helen', nachname: 'Berg', email: 'helen@example.ch' },
        hauptName: 'Reiner Berg', anlass: 'Weihnachtshock', datum: '12.12.2026' });
    assert.equal(m.to, 'helen@example.ch');
    assert.equal(m.subject, 'Angemeldet: Weihnachtshock');
    assert.match(m.body, /^Hallo Helen Berg\n\nReiner Berg hat dich für «Weihnachtshock» am 12\.12\.2026 angemeldet\./);
});

test('nameNormal', () => {
    assert.equal(b.nameNormal('  Helen   BERG '), 'helen berg');
});

// ---------------------------------------------------------------------------
// Mit Datenbank

const id = (p, n) => `00000000-0000-0000-0000-${p}${String(n).padStart(12 - p.length, '0')}`;
const REINER = id('a', 1), HELEN = id('a', 2), ANNA1 = id('a', 3), ANNA2 = id('a', 4);
const E = (n) => id('e', n);

async function seed(pool) {
    await pool.query(`INSERT INTO members (id, vorname, nachname, email) VALUES
        ($1, 'Reiner', 'Berg', 'reiner@example.ch'), ($2, 'Helen', 'Berg', 'helen@example.ch'),
        ($3, 'Anna', 'Muster', 'anna1@example.ch'), ($4, 'Anna', 'Muster', 'anna2@example.ch')`,
    [REINER, HELEN, ANNA1, ANNA2]);
    for (const n of [1, 2, 3]) {
        await pool.query(`INSERT INTO events (id, slug, title, category, start_date, status, registration_required)
            VALUES ($1, $2, $3, 'Sonstiges', NOW() + INTERVAL '14 days', 'planned', true)`, [E(n), `a${n}`, `Anlass ${n}`]);
    }
}

test('Echte Datenbank: Mitglied erkannt, doppelte Namen -> Gast, schon angemeldet -> kein zweiter Eintrag',
    { skip: !DB && 'TEST_DATABASE_URL nicht gesetzt' }, async () => {
        const { Pool } = require('pg');
        const { schemaAufbauen } = require('./datenbank');
        const pool = new Pool({ connectionString: DB });
        try {
            await schemaAufbauen(pool);
            await seed(pool);
            assert.equal((await b.mitgliedZumNamen(pool, 'berg  helen'))?.id, HELEN);
            assert.equal(await b.mitgliedZumNamen(pool, 'Anna Muster'), null, 'zwei Mitglieder - unklar');
            assert.equal(await b.mitgliedZumNamen(pool, 'Helen'), null);

            const haupt = (await pool.query(`INSERT INTO registrations (event_id, member_id, guest_name, notes, status)
                VALUES ($1, $2, 'Reiner Berg', '{"participants":1}', 'approved') RETURNING *`, [E(1), REINER])).rows[0];
            const r = await b.begleitungAnlegen(pool, { eventId: E(1), haupt, hauptName: 'Reiner Berg',
                begleitung: [{ name: 'Helen Berg' }, { name: 'Anna Muster', email: 'gast@example.ch', phone: '079' },
                    { name: 'Reiner Berg' }] });
            assert.deepEqual(r.map((x) => [x.name, !!x.mitglied, x.schon]),
                [['Helen Berg', true, false], ['Anna Muster', false, false], ['Reiner Berg', true, true]]);
            const zeilen = (await pool.query(
                `SELECT member_id, guest_name, guest_email, notes, status FROM registrations WHERE event_id = $1
                 ORDER BY CASE guest_name WHEN 'Reiner Berg' THEN 0 WHEN 'Helen Berg' THEN 1 ELSE 2 END`,
                [E(1)])).rows;
            assert.equal(zeilen.length, 3);
            assert.equal(zeilen[1].member_id, HELEN);
            assert.equal(zeilen[1].guest_email, 'helen@example.ch');
            assert.equal(zeilen[2].member_id, null);
            assert.deepEqual(JSON.parse(zeilen[2].notes),
                { phone: '079', participants: 1, angemeldet_von: { registration_id: haupt.id, name: 'Reiner Berg' } });
            assert.equal(zeilen[2].status, 'pending');
        } finally {
            await pool.end();
        }
    });

test('Echte Datenbank: bestehende Anmeldungen werden aufgeteilt, Anzahl bleibt',
    { skip: !DB && 'TEST_DATABASE_URL nicht gesetzt' }, async () => {
        const { Pool } = require('pg');
        const { schemaAufbauen } = require('./datenbank');
        const pool = new Pool({ connectionString: DB });
        try {
            await schemaAufbauen(pool);
            await seed(pool);
            await pool.query(`INSERT INTO registrations (event_id, member_id, guest_name, notes, status) VALUES
                ($1, $2, 'Reiner Berg', $3, 'approved'),
                ($1, NULL, 'Ohne Namen', '{"participants":2,"companions":null}', 'pending')`,
            [E(2), REINER, JSON.stringify({ participants: 3, companions: [{ name: 'Helen Berg' }] })]);
            assert.equal(await b.bestehendeAufteilen(pool), 1);
            const zeilen = (await pool.query(`SELECT member_id, guest_name, notes, status FROM registrations
                WHERE event_id = $1 ORDER BY created_at, guest_name`, [E(2)])).rows;
            const personen = zeilen.reduce((s, z) => s + (JSON.parse(z.notes).participants || 1), 0);
            assert.equal(personen, 5, 'vorher 3 + 2 Personen');
            const helen = zeilen.find((z) => z.member_id === HELEN);
            assert.equal(helen.status, 'approved', 'Status der Hauptperson');
            const reiner = JSON.parse(zeilen.find((z) => z.member_id === REINER).notes);
            assert.equal(reiner.participants, 2, 'eine Person ohne Namen bleibt bei Reiner');
            assert.equal(reiner.companions, null);
            assert.equal(await b.bestehendeAufteilen(pool), 0, 'zweiter Lauf findet nichts');
        } finally {
            await pool.end();
        }
    });

test('Echter Server: Anmeldung mit Begleitung', { skip: !DB && 'TEST_DATABASE_URL nicht gesetzt' }, async (t) => {
    const { Pool } = require('pg');
    const jwt = require('jsonwebtoken');
    const { schemaAufbauen } = require('./datenbank');
    const PORT = 61905, DISPATCH_PORT = 61906, SECRET = 'test-geheim';
    const BASE = `http://127.0.0.1:${PORT}`;
    const pool = new Pool({ connectionString: DB });
    await schemaAufbauen(pool);
    await seed(pool);
    const mails = [];
    const dispatch = http.createServer((req, res) => {
        let roh = '';
        req.on('data', (c) => { roh += c; });
        req.on('end', () => {
            try { mails.push(JSON.parse(roh)); } catch (_) { /* egal */ }
            res.setHeader('Content-Type', 'application/json');
            res.end('{"success":true}');
        });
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
    const senden = async (pfad, body, token) => {
        const r = await fetch(BASE + pfad, { method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify(body) });
        return { status: r.status, json: await r.json() };
    };
    const reiner = jwt.sign({ type: 'member', sub: REINER, email: 'reiner@example.ch' }, SECRET);
    const basis = { type: 'participant', eventId: E(3), name: 'Reiner Berg', email: 'reiner@example.ch' };

    await t.test('2 Personen ohne Namen: 400', async () => {
        const a = await senden('/registrations/public', { ...basis, participants: 2 }, reiner);
        assert.equal(a.status, 400);
        assert.equal(a.json.code, 'namen_fehlen');
    });

    await t.test('3 Personen mit Namen: 3 Eintraege, Mitglied bekommt Mail', async () => {
        const a = await senden('/registrations/public', { ...basis, participants: 3,
            companions: [{ name: 'Helen Berg' }, { name: 'Gast Gross' }] }, reiner);
        assert.equal(a.status, 200, JSON.stringify(a.json));
        // Alle in derselben Transaktion: gleiche Zeit, darum nach Namen.
        const zeilen = (await pool.query(
            'SELECT member_id, guest_name, notes FROM registrations WHERE event_id = $1 ORDER BY guest_name', [E(3)])).rows;
        assert.deepEqual(zeilen.map((z) => [z.member_id, z.guest_name, JSON.parse(z.notes).participants]),
            [[null, 'Gast Gross', 1], [HELEN, 'Helen Berg', 1], [REINER, 'Reiner Berg', 1]]);
        assert.equal(JSON.parse(zeilen[2].notes).begleitung_ids.length, 2);
        await new Promise((r) => setTimeout(r, 300));
        const anHelen = mails.find((m) => m.to === 'helen@example.ch');
        assert.ok(anHelen, 'Helen bekommt eine Mail');
        assert.match(anHelen.body, /Reiner Berg hat dich für «Anlass 3»/);
    });

    await t.test('Schon angemeldet: weitere Personen werden nachgemeldet (nur eingeloggt)', async () => {
        const vorher = (await pool.query('SELECT count(*)::int n FROM registrations WHERE event_id = $1', [E(3)])).rows[0].n;
        const a = await senden('/registrations/public', { ...basis, participants: 2,
            companions: [{ name: 'Spaet Gast' }] }, reiner);
        assert.equal(a.status, 200, JSON.stringify(a.json));
        assert.equal(a.json.bereits_angemeldet, false);
        assert.deepEqual(a.json.nachgemeldet, ['Spaet Gast']);
        assert.match(a.json.message, /Neu dazu angemeldet: Spaet Gast/);
        const nachher = (await pool.query('SELECT count(*)::int n FROM registrations WHERE event_id = $1', [E(3)])).rows[0].n;
        assert.equal(nachher, vorher + 1);

        // Helen ist schon da: kein zweiter Eintrag, Hinweis im Text
        const b = await senden('/registrations/public', { ...basis, participants: 2,
            companions: [{ name: 'Helen Berg' }] }, reiner);
        assert.equal(b.json.bereits_angemeldet, true);
        assert.match(b.json.message, /Schon angemeldet waren: Helen Berg/);

        // ohne Token (nur Name + Adresse): wie bisher nichts anhaengen
        const c = await senden('/registrations/public', { ...basis, participants: 2,
            companions: [{ name: 'Fremd Gast' }] });
        assert.equal(c.json.bereits_angemeldet, true);
        const ende = (await pool.query('SELECT count(*)::int n FROM registrations WHERE event_id = $1', [E(3)])).rows[0].n;
        assert.equal(ende, vorher + 1);
    });

    await t.test('Organisator traegt ein: mit oder ohne Nachricht', async () => {
        const org = jwt.sign({ type: 'event-organizer', event_id: E(2) }, SECRET);
        const ohne = await senden('/events/my-event/registrations',
            { guest_name: 'Still Gast', guest_email: 'still@example.ch', benachrichtigen: false }, org);
        assert.equal(ohne.status, 200, JSON.stringify(ohne.json));
        const mit = await senden('/events/my-event/registrations',
            { guest_name: 'Laut Gast', guest_email: 'laut@example.ch' }, org);
        assert.equal(mit.status, 200);
        await new Promise((r) => setTimeout(r, 500));
        assert.ok(mails.some((m) => m.to === 'laut@example.ch'), 'ohne Angabe: Nachricht wie bisher');
        assert.ok(!mails.some((m) => m.to === 'still@example.ch'), 'benachrichtigen false: keine Mail');
    });

    await t.test('Mitglied darf die Nachricht nicht unterdruecken (POST /registrations)', async () => {
        const vorher = mails.filter((m) => m.to === 'helen@example.ch').length;
        const a = await senden('/registrations', { event_id: E(2), member_id: HELEN, benachrichtigen: false }, reiner);
        assert.ok([200, 201].includes(a.status), JSON.stringify(a.json));
        await new Promise((r) => setTimeout(r, 500));
        assert.ok(mails.filter((m) => m.to === 'helen@example.ch').length > vorher, 'Helen erfaehrt es trotzdem');
    });

    await t.test('Organisator: mehrere Personen in einem Eintrag abgelehnt', async () => {
        const org = jwt.sign({ type: 'event-organizer', event_id: E(2) }, SECRET);
        const a = await senden('/events/my-event/registrations', { guest_name: 'X Y', participants: 2 }, org);
        assert.equal(a.status, 400);
        assert.equal(a.json.code, 'einzeln_eintragen');
    });
});
