// "Informieren" (notify-registrants): langsamer Versand antwortet trotzdem
// rasch (laeuft: true) und verschickt fertig; dieselbe Nachricht geht nur
// einmal raus (Weihnachtshock 2026: 57 s, App gab auf, alles doppelt).
// Mit TEST_DATABASE_URL gegen echtes Postgres und den echten Server.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DB = process.env.TEST_DATABASE_URL;
const id = (p, n) => `00000000-0000-0000-0000-${p}${String(n).padStart(12 - p.length, '0')}`;
const HOCK = id('e', 1);

test('Echter Server: langsamer Versand, Antwort mit Stand, keine Doppel', { skip: !DB && 'TEST_DATABASE_URL nicht gesetzt' }, async (t) => {
    const { Pool } = require('pg');
    const jwt = require('jsonwebtoken');
    const { schemaAufbauen } = require('./datenbank');
    const PORT = 61925, DISPATCH_PORT = 61926, SECRET = 'test-geheim';
    const BASE = `http://127.0.0.1:${PORT}`;
    const pool = new Pool({ connectionString: DB });
    await schemaAufbauen(pool);
    await pool.query(`INSERT INTO events (id, slug, title, category, start_date, status, registration_required)
        VALUES ($1, 'hock', 'Weihnachtshock', 'Ausflug mit Anmeldung', NOW() + INTERVAL '6 days', 'confirmed', true)`, [HOCK]);
    for (const n of [1, 2, 3, 4]) {
        await pool.query(`INSERT INTO registrations (event_id, guest_name, guest_email, status)
            VALUES ($1, $2, $3, 'approved')`, [HOCK, `Gast ${n}`, `gast${n}@example.ch`]);
    }
    const mails = [];
    const dispatch = http.createServer((req, res) => {
        let roh = '';
        req.on('data', (c) => { roh += c; });
        req.on('end', () => setTimeout(() => {
            try { mails.push(JSON.parse(roh)); } catch (_) { /* egal */ }
            res.setHeader('Content-Type', 'application/json');
            res.end('{"success":true}');
        }, 300));
    });
    await new Promise((r) => dispatch.listen(DISPATCH_PORT, '127.0.0.1', r));
    const server = spawn('node', [path.join(__dirname, '..', 'src', 'index.js')], {
        env: { ...process.env, PORT: String(PORT), DATABASE_URL: DB, JWT_SECRET: SECRET,
            DISPATCH_API_URL: `http://127.0.0.1:${DISPATCH_PORT}`, CONTACT_EMAIL: 'kontakt-test@example.ch',
            MEMBERS_API_URL: 'http://127.0.0.1:9', ARBEITSPLAN_REMINDER_ENABLED: 'false', NODE_ENV: 'test',
            MITTEILUNG_WARTEN_MS: '500' },
        stdio: 'ignore'
    });
    t.after(async () => { server.kill(); dispatch.close(); await pool.end(); });
    for (let i = 0; i < 50; i++) {
        try { if ((await fetch(`${BASE}/health`)).ok) break; } catch (_) { /* startet noch */ }
        await new Promise((r) => setTimeout(r, 200));
    }
    const vorstand = jwt.sign({ type: 'vorstand', email: 'vorstand@example.ch', groups: ['vorstand'] }, SECRET);
    const senden = async (body) => {
        const r = await fetch(`${BASE}/events/${HOCK}/notify-registrants`, { method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${vorstand}` }, body: JSON.stringify(body) });
        return { status: r.status, json: await r.json() };
    };
    const info = { subject: 'Veranstaltungsort: Weihnachtshock', message: 'Wir treffen uns im Roten Schopf.' };

    const zeitVorher = Date.now();
    const erst = await senden(info);
    assert.equal(erst.status, 200, JSON.stringify(erst.json));
    assert.ok(Date.now() - zeitVorher < 1500, 'antwortet nach ~0.5 s, nicht erst nach allen Mails');
    assert.equal(erst.json.laeuft, true);
    assert.ok(erst.json.emailed < 4, 'noch nicht alle verschickt');
    assert.match(erst.json.message, /Mitteilung, sobald alles raus ist/);

    // nochmals dasselbe (wie nach "Server nicht erreichbar"): nicht doppelt
    const nochmal = await senden(info);
    assert.equal(nochmal.status, 409);
    assert.equal(nochmal.json.code, 'schon_verschickt');
    assert.match(nochmal.json.error, /schon an diesen Anlass verschickt/);

    // im Hintergrund fertig: jede Adresse genau einmal
    for (let i = 0; i < 40 && mails.filter((m) => m.subject === info.subject).length < 4; i++) {
        await new Promise((r) => setTimeout(r, 100));
    }
    const an = mails.filter((m) => m.subject === info.subject).map((m) => m.to).sort();
    assert.deepEqual(an, ['gast1@example.ch', 'gast2@example.ch', 'gast3@example.ch', 'gast4@example.ch']);

    // Text genau so, wie geschrieben: keine zusaetzliche Anrede, kein Gruss
    assert.equal(mails.find((m) => m.subject === info.subject).body, info.message);

    // eine andere Nachricht geht
    const andere = await senden({ ...info, message: 'Nachtrag: Parkplatz beim Schopf.' });
    assert.equal(andere.status, 200);

    // ohne Nachricht: 400 wie bisher, keine Sperre
    const leer = await senden({ subject: 'x', message: ' ' });
    assert.equal(leer.status, 400);
});
