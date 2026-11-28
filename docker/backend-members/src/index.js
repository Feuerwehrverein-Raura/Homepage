// DEUTSCH: Bibliotheken importieren
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const crypto = require('crypto');
const { Pool, types } = require('pg');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { ImapFlow } = require('imapflow');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const https = require('https');   // DEUTSCH: fuer den Bondrucker (ePOS ueber HTTPS)
const PDFDocument = require('pdfkit');
const admin = require('firebase-admin');
const webpush = require('web-push');
const { pushVersand: pushVersandBauen, pushSchema } = require('./push-versand');
// DEUTSCH: Authentifizierungs-Middleware importieren (Token-Prüfung, Rollen-Prüfung)
const { authenticateToken, authenticateAny, authenticateVorstand, requireRole } = require('./auth-middleware');
const { syncVorstandToVaultwarden } = require('./vaultwarden-sync');
const { gruppenAbfrage, memberJwtInhalt, mitgliedTokenPruefen, pruefAntwort } = require('./member-gruppen');
const { vorstandsRollen } = require('./vorstand-rolle');
const { roterSchopf, hatRoterSchopfZugang, VORGABE: ROTER_SCHOPF_VORGABE } = require('./roter-schopf');
const { schopfVerlauf, grenzenAus } = require('./schopf-verlauf');
const { hoerFreigabe, hoerFreigabeGueltig, kioskFernbedienung, dateienGroesse, sammlungListe } = require('./kiosk-musik');
const { kioskZeileSaeubern, kioskKandidat, kioskAbgleichen } = require('./kiosk-abgleich');
const { schichtZugang, alleAktiven, wer } = require('./schicht-zugang');
const { schopfMelder, fernFreigabePruefen } = require('./schopf-melder');
const { gruppenVerwaltung, gruppenAnsicht, darfGruppenVerwalten } = require('./authentik-gruppen');
const { logoNachtrag } = require('./sender-logo');
const { vorstandMelder, fcmNachricht, ABSCHALT_ART: VORSTAND_ABSCHALT_ART, ARTEN: VORSTAND_ARTEN } = require('./vorstand-melder');
const { fcmDaten, vorlageZiel } = require('./push-daten');
const { appGeraete, geraetAusEingabe, geraetAusFcmEingabe } = require('./app-geraete');
const { mitgliedErneuerung, ZUGANG_DAUER: MITGLIED_ZUGANG_DAUER, ZUGANG_SEKUNDEN: MITGLIED_ZUGANG_SEKUNDEN } = require('./mitglied-erneuerung');

// DEUTSCH: Firebase Admin SDK initialisieren — fuer FCM-Push-Notifications.
// Kein Crash bei fehlender Config; ohne Credentials werden Pushes uebersprungen.
let fcmInitialized = false;
/** Wer einen Push "an alle" bekommt. */
const PUSH_AN_ALLE_STATUS = ['Aktivmitglied', 'Ehrenmitglied', 'Passivmitglied'];
try {
    const credPath = process.env.FIREBASE_ADMIN_CREDENTIALS_PATH;
    const credJson = process.env.FIREBASE_ADMIN_JSON;
    let serviceAccount = null;
    if (credPath && fs.existsSync(credPath)) {
        serviceAccount = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    } else if (credJson) {
        serviceAccount = JSON.parse(credJson);
    }
    if (serviceAccount) {
        admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
        fcmInitialized = true;
        console.log('Firebase Admin SDK initialized (project:', serviceAccount.project_id + ')');
    } else {
        console.warn('Firebase Admin SDK NOT initialized — FIREBASE_ADMIN_CREDENTIALS_PATH/FIREBASE_ADMIN_JSON not set; pushes disabled');
    }
} catch (err) {
    console.error('Firebase Admin init failed:', err.message);
}

/**
 * DEUTSCH: Push-Benachrichtigung an alle Geraete eines Mitglieds senden.
 * Respektiert notification_preferences (wenn dieser Typ disabled ist, kein Push).
 * Putzt ungueltige Tokens automatisch aus der DB.
 *
 * @param {string} memberId         UUID des Mitglieds
 * @param {string} notificationType 'event_update' | 'shift_reminder' | 'newsletter' | 'general'
 * @param {string} title            Notification-Titel
 * @param {string} body             Notification-Body
 * @param {object} data             Optionale Key/Value-Strings fuer App-Routing
 *                                  (ziel, eventId - siehe src/push-daten.js)
 */
async function sendPushToMember(memberId, notificationType, title, body, data = {}) {
    try {
        const pref = await pool.query(
            'SELECT enabled FROM notification_preferences WHERE member_id=$1 AND notification_type=$2',
            [memberId, notificationType]
        );
        if (pref.rows.length > 0 && pref.rows[0].enabled === false) {
            return; // User hat diesen Typ deaktiviert
        }
        const tokens = await pool.query(
            'SELECT token, platform FROM fcm_tokens WHERE member_id=$1',
            [memberId]
        );
        if (tokens.rows.length === 0) return;
        const r = await pushVersand.senden(tokens.rows, {
            notification: { title, body },
            data: fcmDaten(notificationType, data)
        });
        console.log(`Push to member ${memberId} (${notificationType}): ${r.gesendet}/${tokens.rows.length} delivered`);
    } catch (err) {
        console.error('sendPushToMember failed:', err.message);
    }
}

/**
 * Tiefkuehler-Alarm als Push. Apps mit Knopf (fcm_tokens.alarm_knopf) bekommen
 * einen reinen Daten-Push mit hoher Prioritaet und bauen die Mitteilung samt
 * "Ich gehe schauen" selbst; aeltere Apps die gewohnte Mitteilung.
 */
async function sendAlarmPush(memberId, title, body, data = {}) {
    try {
        const pref = await pool.query(
            "SELECT enabled FROM notification_preferences WHERE member_id=$1 AND notification_type='general'", [memberId]);
        if (pref.rows[0]?.enabled === false) return;
        await pool.query('ALTER TABLE fcm_tokens ADD COLUMN IF NOT EXISTS alarm_knopf BOOLEAN NOT NULL DEFAULT false');
        const tokens = (await pool.query('SELECT token, platform, alarm_knopf FROM fcm_tokens WHERE member_id=$1', [memberId])).rows;
        const stringData = fcmDaten('kuehler_alarm', { ...data, title, body });
        for (const knopf of [true, false]) {
            const t = tokens.filter(r => r.alarm_knopf === knopf);
            if (!t.length) continue;
            await pushVersand.senden(t, knopf
                ? { data: stringData, android: { priority: 'high' } }
                : { notification: { title, body }, data: stringData });
        }
    } catch (err) {
        console.error('sendAlarmPush failed:', err.message);
    }
}

// Configure pg to return dates/timestamps as strings (not JS Date objects)
// This prevents timezone conversion issues
// DEUTSCH: Datums- und Zeitwerte als Strings zurückgeben, um Zeitzonen-Probleme zu vermeiden
types.setTypeParser(1082, val => val); // DATE
types.setTypeParser(1083, val => val); // TIME
types.setTypeParser(1114, val => val); // TIMESTAMP
types.setTypeParser(1184, val => val); // TIMESTAMPTZ

// Configure multer for photo uploads
// DEUTSCH: Multer-Konfiguration für Foto-Uploads (Speicherort, Dateiname, max. 5MB, nur Bilder)
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const uploadDir = '/app/uploads';
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, 'photo-' + uniqueSuffix + path.extname(file.originalname));
    }
});

const upload = multer({
    storage: storage,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
    fileFilter: (req, file, cb) => {
        const allowedTypes = /jpeg|jpg|png|gif|webp/;
        const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
        const mimetype = allowedTypes.test(file.mimetype);
        if (extname && mimetype) {
            return cb(null, true);
        }
        cb(new Error('Only image files are allowed'));
    }
});

const app = express();

// DEUTSCH: Axios-Interceptor — fügt automatisch den API-Key bei Dispatch-Calls hinzu
const DISPATCH_API_BASE = process.env.DISPATCH_API_URL || 'http://api-dispatch:3000';
axios.interceptors.request.use((config) => {
    if (config.url && config.url.includes('api-dispatch') && process.env.API_KEY) {
        config.headers = config.headers || {};
        config.headers['x-api-key'] = process.env.API_KEY;
    }
    return config;
});

// Helper function to fetch active layout template from dispatch API
// DEUTSCH: Holt das aktive PDF-Layout-Template vom Dispatch-API für PDF-Generierung
async function getLayoutTemplate() {
    try {
        const dispatchUrl = process.env.DISPATCH_API_URL || 'http://api-dispatch:3000';
        const response = await axios.get(`${dispatchUrl}/pdf-templates/layout/active`);
        if (response.data && response.data.template) {
            return response.data;
        }
        return null;
    } catch (error) {
        console.log('No layout template found, using defaults:', error.message);
        return null;
    }
}

// Default layout settings
// DEUTSCH: Standard-PDF-Layout-Einstellungen (Kopf-/Fusszeile, Farben, Schrift, Vereinsname)
const defaultLayoutSettings = {
    headerHeight: 60,
    footerHeight: 22,
    contentMarginLeft: 40,
    contentMarginRight: 40,
    primaryColor: '#cc0000',
    fontFamily: 'Helvetica',
    tableFontSize: 9,
    tableHeaderBold: true,
    organisationName: 'Feuerwehrverein Raura',
    footerText: 'Feuerwehrverein Raura | www.fwv-raura.ch | info@fwv-raura.ch'
};
const PORT = process.env.PORT || 3000;
const SERVICE_NAME = 'api-members';

// ===========================================
// LOGGING UTILITIES
// DEUTSCH: Strukturierte JSON-Logging-Funktionen (Info, Warn, Error, Debug)
// ===========================================
function log(level, message, data = {}) {
    const timestamp = new Date().toISOString();
    const logEntry = {
        timestamp,
        service: SERVICE_NAME,
        level,
        message,
        ...data
    };
    console.log(JSON.stringify(logEntry));
}

function logInfo(message, data = {}) { log('INFO', message, data); }
function logWarn(message, data = {}) { log('WARN', message, data); }
function logError(message, data = {}) { log('ERROR', message, data); }
function logDebug(message, data = {}) {
    if (process.env.DEBUG === 'true') log('DEBUG', message, data);
}

// ===========================================
// ENCRYPTION UTILITIES FOR SHARED PASSWORDS
// DEUTSCH: AES-256-GCM Verschlüsselung für geteilte Passwörter (z.B. IMAP-Passwörter)
// ===========================================
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');
const ENCRYPTION_ALGORITHM = 'aes-256-gcm';

// DEUTSCH: Passwort verschlüsseln, gibt Format iv:authTag:verschlüsselteDaten zurück
function encryptPassword(password) {
    const iv = crypto.randomBytes(16);
    const key = Buffer.from(ENCRYPTION_KEY.slice(0, 64), 'hex');
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, key, iv);

    let encrypted = cipher.update(password, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');

    // Format: iv:authTag:encryptedData
    return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

// DEUTSCH: Verschlüsseltes Passwort entschlüsseln
function decryptPassword(encryptedData) {
    try {
        const [ivHex, authTagHex, encrypted] = encryptedData.split(':');
        const iv = Buffer.from(ivHex, 'hex');
        const authTag = Buffer.from(authTagHex, 'hex');
        const key = Buffer.from(ENCRYPTION_KEY.slice(0, 64), 'hex');

        const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, key, iv);
        decipher.setAuthTag(authTag);

        let decrypted = decipher.update(encrypted, 'hex', 'utf8');
        decrypted += decipher.final('utf8');
        return decrypted;
    } catch (error) {
        console.error('Decryption failed:', error.message);
        return null;
    }
}

// Trust proxy for correct client IP behind Traefik
app.set('trust proxy', true);

// Helper to get real client IP from proxy headers
// DEUTSCH: Ermittelt die echte Client-IP hinter Traefik/Cloudflare Proxies
function getClientIp(req) {
    // Debug logging for IP detection
    console.log('IP Detection Headers:', {
        'x-forwarded-for': req.headers['x-forwarded-for'],
        'x-real-ip': req.headers['x-real-ip'],
        'cf-connecting-ip': req.headers['cf-connecting-ip'],
        'req.ip': req.ip,
        'req.connection.remoteAddress': req.connection?.remoteAddress
    });

    // Cloudflare sets CF-Connecting-IP
    if (req.headers['cf-connecting-ip']) {
        return req.headers['cf-connecting-ip'];
    }
    // X-Forwarded-For can contain multiple IPs, take the first (original client)
    const forwardedFor = req.headers['x-forwarded-for'];
    if (forwardedFor) {
        const ips = forwardedFor.split(',').map(ip => ip.trim());
        return ips[0];
    }
    // X-Real-IP is set by some proxies
    if (req.headers['x-real-ip']) {
        return req.headers['x-real-ip'];
    }
    // Fallback to req.ip (which should now work with trust proxy)
    return req.ip;
}

// Database
// DEUTSCH: PostgreSQL-Verbindungspool
const pool = new Pool({
    connectionString: process.env.DATABASE_URL
});
// Erneuern der Mitglieder-Anmeldungen ohne Authentik (src/mitglied-erneuerung.js)
const mitgliedAnmeldung = mitgliedErneuerung(pool);
// Alle Pushs gehen hierueber: Handy (FCM), Browser (Web-Push), Desktop
// (Postfach). Siehe src/push-versand.js.
const pushVersand = pushVersandBauen({ pool, fcm: () => (fcmInitialized ? admin.messaging() : null), webpush });
if (process.env.NODE_ENV !== 'test') pushSchema(pool).catch(e => console.error('[PUSH] Schema:', e.message));

// Middleware - CORS must be before helmet
// DEUTSCH: CORS erlaubt nur *.fwv-raura.ch Subdomains und localhost
const corsOptions = {
    origin: function (origin, callback) {
        // Allow requests with no origin (mobile apps, curl, etc.)
        if (!origin) return callback(null, true);
        // Allow all fwv-raura.ch subdomains and localhost for dev
        const allowed = /^https:\/\/([a-z0-9-]+\.)?fwv-raura\.ch$/.test(origin) ||
                        origin === 'http://localhost:3000' ||
                        origin === 'http://localhost:8080';
        callback(null, allowed);
    },
    // PATCH: Spesen bezahlt/abgelehnt (PATCH /members/spesen/:id) - ohne
    // scheiterte im Browser schon die Vorabfrage, der Knopf tat nichts.
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
    credentials: true,
    optionsSuccessStatus: 200
};
app.use(cors(corsOptions));

// Explicit preflight handling for all routes
app.options('*', cors(corsOptions));
app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' }
}));
// Die Musikbibliothek des Kiosk-Laptops ist gut 200 KB gross und scheitert
// am Standardlimit von express.json (100 KB). Statt das Limit fuer jeden
// Endpunkt zu lockern, wird genau dieser eine Pfad ausgenommen und bekommt
// weiter unten einen eigenen Parser mit hoeherem Limit.
const jsonKoerper = express.json();
app.use((req, res, next) => {
    if (req.path === '/kiosk/bibliothek') return next();
    // Spesen mit Beleg (bis 10 MB) - eigener Parser in src/spesen.js.
    if (req.method === 'POST' && req.path === '/members/me/spesen') return next();
    return jsonKoerper(req, res, next);
});

// ===========================================
// REQUEST LOGGING MIDDLEWARE
// DEUTSCH: Protokolliert alle eingehenden Anfragen und Antworten (ausser Health-Checks)
// ===========================================
app.use((req, res, next) => {
    // Skip health checks for cleaner logs
    if (req.path === '/health') return next();

    const startTime = Date.now();
    const requestId = Math.random().toString(36).substring(7);
    req.requestId = requestId;

    // Log request
    logInfo('REQUEST', {
        requestId,
        method: req.method,
        path: req.path,
        // Die Hoer-Freigabe (?t=) gehoert nicht ins Log.
        query: Object.keys(req.query).length > 0
            ? (req.query.t ? { ...req.query, t: '[Freigabe]' } : req.query)
            : undefined,
        ip: getClientIp(req),
        userAgent: req.headers['user-agent']?.substring(0, 100)
    });

    // Log response when finished
    res.on('finish', () => {
        const duration = Date.now() - startTime;
        const logFn = res.statusCode >= 400 ? logWarn : logInfo;
        logFn('RESPONSE', {
            requestId,
            method: req.method,
            path: req.path,
            statusCode: res.statusCode,
            duration: `${duration}ms`,
            user: req.user?.email
        });
    });

    next();
});

// Serve uploaded photos statically
// DEUTSCH: Hochgeladene Fotos als statische Dateien bereitstellen
app.use('/uploads', express.static('/app/uploads'));

// Health Check
// DEUTSCH: Gesundheits-Check-Endpunkt für Docker/Monitoring
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        service: 'api-members',
        version: process.env.APP_VERSION || '0.0.0'
    });
});

// ============================================
// AVATAR — Initialen-Avatar als SVG
// ============================================

// DEUTSCH: Generiert ein SVG-Bild mit farbigem Kreis und weissen Initialen.
// Wird als Platzhalter fuer Mitglieder ohne Profilfoto verwendet.
// Deterministisch: gleicher Name = immer gleiche Farbe.
// Kein Auth noetig — der Name ist kein sensibles Datum.
const AVATAR_COLORS = [
    '#E53935', '#8E24AA', '#3949AB', '#039BE5',
    '#00897B', '#43A047', '#F4511E', '#6D4C41'
];

function hashCode(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash) + str.charCodeAt(i);
        hash |= 0; // Convert to 32bit integer
    }
    return Math.abs(hash);
}

app.get('/avatar/:name', (req, res) => {
    const name = decodeURIComponent(req.params.name).trim();
    if (!name) {
        return res.status(400).send('Name required');
    }

    // Initialen: Erste Buchstaben der ersten 2 Woerter (max 2 Zeichen)
    const parts = name.split(/\s+/).filter(p => p.length > 0);
    const initials = parts.slice(0, 2).map(p => p.charAt(0).toUpperCase()).join('');

    // Farbe deterministisch aus dem Namen ableiten
    const color = AVATAR_COLORS[hashCode(name) % AVATAR_COLORS.length];

    // SVG generieren (128x128 Pixel)
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128">
  <circle cx="64" cy="64" r="64" fill="${color}"/>
  <text x="64" y="64" text-anchor="middle" dominant-baseline="central"
        fill="white" font-size="48" font-family="Arial,Helvetica,sans-serif"
        font-weight="bold">${initials}</text>
</svg>`;

    res.set('Content-Type', 'image/svg+xml');
    res.set('Cache-Control', 'public, max-age=86400'); // 1 Tag Cache
    res.send(svg);
});

// ============================================
// AUTH INFO (Authentik handles actual auth)
// ============================================

// Get current user info from Authentik token
// DEUTSCH: Gibt die Benutzer-Info aus dem Authentik-Token zurück
app.get('/auth/me', authenticateToken, (req, res) => {
    res.json(req.user);
});

// Token-Pruefung fuer andere Backends (z.B. das Inventar), die das
// JWT_SECRET nicht kennen: Der Aufrufer reicht das Mitglieder-Token
// (HS256, type 'member') weiter, das er selbst bekommen hat, und erfaehrt,
// ob es gilt und welche Gruppen das Mitglied JETZT hat (Authentik, 60 s
// zwischengespeichert; ohne Konto bzw. bei Fehler die Gruppen aus dem Token).
// Auskunft gibt es nur ueber das mitgeschickte Token selbst — nie ueber
// jemand anderen. Authentik- und Vorstand-Tokens sind hier nicht gemeint.
app.get('/auth/member/pruefen', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const auth = req.headers['authorization'] || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const inhalt = mitgliedTokenPruefen(token, process.env.JWT_SECRET);
    if (!inhalt) return res.status(401).json({ valid: false });
    try {
        const r = await pool.query(
            'SELECT id, email, benutzername, vorname, nachname, authentik_user_id FROM members WHERE id = $1',
            [inhalt.sub || inhalt.member_id]);
        const m = r.rows[0];
        // Mitglied geloescht -> das Token gilt nicht mehr.
        if (!m) return res.status(401).json({ valid: false });
        const gruppen = m.authentik_user_id ? await authentikGruppenFuer(m.authentik_user_id) : null;
        res.json(pruefAntwort(inhalt, m, gruppen));
    } catch (e) {
        console.error('GET /auth/member/pruefen:', e.message);
        res.status(500).json({ valid: false, error: 'Pruefung fehlgeschlagen' });
    }
});

// Redirect to Authentik for login
// DEUTSCH: Leitet zur Authentik-Login-Seite weiter (OAuth2 Authorization Code Flow)
app.get('/auth/login', (req, res) => {
    const returnUrl = req.query.return || '/';
    res.redirect(`${process.env.AUTHENTIK_URL}/application/o/authorize/?client_id=${process.env.AUTHENTIK_CLIENT_ID}&redirect_uri=${encodeURIComponent(returnUrl)}&response_type=code&scope=openid%20profile%20email`);
});

// ============================================
// VORSTAND IMAP LOGIN
// ============================================

// IMAP-based authentication for Vorstand members (with admin fallback)
// DEUTSCH: Vorstand-Login via IMAP-Authentifizierung (oder Admin-Passwort-Fallback). Erzeugt JWT-Token (8h) und Cookie.
app.post('/auth/vorstand/login', async (req, res) => {
    const { email, password } = req.body;
    const clientIp = getClientIp(req);

    if (!email || !password) {
        return res.status(400).json({ error: 'Email and password required' });
    }

    const emailLower = email.toLowerCase();

    // Check for admin user (doesn't depend on IMAP)
    const adminEmail = (process.env.ADMIN_EMAIL || 'admin@fwv-raura.ch').toLowerCase();
    const adminPassword = process.env.ADMIN_PASSWORD;

    if (adminPassword && emailLower === adminEmail && password === adminPassword) {
        // Admin login successful
        const token = jwt.sign(
            {
                email: emailLower,
                role: 'admin',
                groups: ['vorstand', 'admin'],
                type: 'vorstand'
            },
            process.env.JWT_SECRET || 'fwv-raura-secret-key',
            { expiresIn: '30d' }
        );

        await logAudit(pool, 'LOGIN_SUCCESS', null, emailLower, clientIp, { role: 'admin', method: 'password' });

        // Set cookie for cross-subdomain auth
        res.cookie('vorstand_token', token, {
            domain: '.fwv-raura.ch',
            httpOnly: false, // Allow JS access for API calls
            secure: true,
            sameSite: 'lax',
            maxAge: 30 * 24 * 60 * 60 * 1000 // 30 days
        });

        return res.json({
            success: true,
            token: token,
            user: {
                email: emailLower,
                role: 'admin',
                name: 'Administrator'
            }
        });
    }

    // Validate email domain and allowed addresses for IMAP login
    const allowedEmails = (process.env.VORSTAND_EMAILS || 'praesident@fwv-raura.ch,aktuar@fwv-raura.ch,kassier@fwv-raura.ch,materialwart@fwv-raura.ch,beisitzer@fwv-raura.ch').split(',').map(e => e.trim().toLowerCase());

    if (!allowedEmails.includes(emailLower)) {
        // Log failed attempt
        await logAudit(pool, 'LOGIN_FAILED', null, email, clientIp, { reason: 'Email not in allowed list' });
        return res.status(403).json({ error: 'Unauthorized email address' });
    }

    try {
        // Try to authenticate via IMAP
        const imapConfig = {
            host: process.env.IMAP_HOST || 'mail.test.juroct.net',
            port: parseInt(process.env.IMAP_PORT || '993'),
            secure: true,
            auth: {
                user: email,
                pass: password
            },
            logger: false
        };

        const client = new ImapFlow(imapConfig);

        try {
            // Connect and authenticate
            await client.connect();

            // If we get here, authentication succeeded
            await client.logout();

            // Determine role from email prefix
            const emailPrefix = emailLower.split('@')[0];
            let role = emailPrefix; // praesident, aktuar, kassier, etc.
            let groups = ['vorstand'];
            let memberName = getRoleName(role);

            // Check if member has Admin function in database. Nur das Mitglied mit
            // genau dieser Adresse - frueher stand hier "OR funktion ILIKE '%Admin%'":
            // Dann bekam JEDE Vorstands-Anmeldung Admin-Rechte und den Namen der
            // Admin-Person, sobald irgendein Mitglied die Funktion Admin hatte.
            try {
                const memberResult = await pool.query(
                    "SELECT vorname, nachname, funktion FROM members WHERE LOWER(email) = $1",
                    [emailLower]
                );
                if (memberResult.rows.length > 0) {
                    const member = memberResult.rows[0];
                    memberName = `${member.vorname} ${member.nachname}`;
                    // Check if member has Admin function
                    if (member.funktion && member.funktion.toLowerCase().includes('admin')) {
                        role = 'admin';
                        groups = ['vorstand', 'admin'];
                    }
                }
            } catch (dbError) {
                console.error('Error checking member function:', dbError.message);
            }

            // Generate JWT token
            const token = jwt.sign(
                {
                    email: emailLower,
                    role: role,
                    groups: groups,
                    type: 'vorstand'
                },
                process.env.JWT_SECRET || 'fwv-raura-secret-key',
                { expiresIn: '30d' }
            );

            // Log successful login
            await logAudit(pool, 'LOGIN_SUCCESS', null, emailLower, clientIp, { role });

            // Refresh-Token fuer die Vorstand-App ausgeben (7 Tage rolling).
            // Web-Login schickt den Refresh-Token zwar auch mit, nutzt ihn aber nicht aktiv.
            const refreshToken = 'fwv-vr-' + crypto.randomBytes(32).toString('base64url');
            const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
            await pool.query(
                `INSERT INTO vorstand_refresh_tokens (email, token, expires_at)
                 VALUES ($1, $2, $3)`,
                [emailLower, refreshToken, expiresAt]
            );

            // Set cookie for cross-subdomain auth
            res.cookie('vorstand_token', token, {
                domain: '.fwv-raura.ch',
                httpOnly: false, // Allow JS access for API calls
                secure: true,
                sameSite: 'lax',
                maxAge: 30 * 24 * 60 * 60 * 1000 // 30 days
            });

            res.json({
                success: true,
                token: token,
                refresh_token: refreshToken,
                user: {
                    email: emailLower,
                    role: role,
                    name: memberName
                }
            });

        } catch (imapError) {
            // Authentication failed
            console.error('IMAP auth failed:', imapError.message);
            await logAudit(pool, 'LOGIN_FAILED', null, email, clientIp, { reason: 'Invalid credentials' });
            return res.status(401).json({ error: 'Invalid credentials' });
        }

    } catch (error) {
        console.error('Vorstand login error:', error);
        await logAudit(pool, 'LOGIN_ERROR', null, email, clientIp, { error: error.message });
        res.status(500).json({ error: 'Authentication service error' });
    }
});

// DEUTSCH: Refresh-Token gegen einen neuen JWT tauschen (Rolling-Refresh).
// Beim Erfolg: alter Refresh-Token wird invalidiert, neuer wird ausgestellt
// (mit 7 Tagen Lebensdauer ab jetzt). So bleibt der User eingeloggt solange
// die App spaetestens alle 7 Tage einmal benutzt wird.
app.post('/auth/vorstand/refresh', async (req, res) => {
    const clientIp = getClientIp(req);
    try {
        const { refresh_token } = req.body || {};
        if (!refresh_token || typeof refresh_token !== 'string') {
            return res.status(400).json({ error: 'refresh_token fehlt' });
        }

        const tokenRow = await pool.query(
            `SELECT id, email, expires_at FROM vorstand_refresh_tokens
             WHERE token = $1 AND revoked_at IS NULL`,
            [refresh_token]
        );
        if (tokenRow.rows.length === 0) {
            await logAudit(pool, 'VORSTAND_REFRESH_FAILED', null, null, clientIp, { reason: 'unknown_token' });
            return res.status(401).json({ error: 'Refresh-Token ungueltig' });
        }
        const row = tokenRow.rows[0];
        if (new Date(row.expires_at).getTime() < Date.now()) {
            await pool.query('UPDATE vorstand_refresh_tokens SET revoked_at = NOW() WHERE id = $1', [row.id]);
            await logAudit(pool, 'VORSTAND_REFRESH_FAILED', null, row.email, clientIp, { reason: 'expired' });
            return res.status(401).json({ error: 'Refresh-Token abgelaufen' });
        }

        const emailLower = row.email.toLowerCase();
        const emailPrefix = emailLower.split('@')[0];
        let role = emailPrefix;
        let groups = ['vorstand'];
        let memberName = getRoleName(role);
        try {
            const memberResult = await pool.query(
                "SELECT vorname, nachname, funktion FROM members WHERE LOWER(email) = $1",
                [emailLower]
            );
            if (memberResult.rows.length > 0) {
                const m = memberResult.rows[0];
                memberName = `${m.vorname} ${m.nachname}`;
                if (m.funktion && m.funktion.toLowerCase().includes('admin')) {
                    role = 'admin';
                    groups = ['vorstand', 'admin'];
                }
            }
        } catch (_) {}

        const newJwt = jwt.sign(
            { email: emailLower, role, groups, type: 'vorstand' },
            process.env.JWT_SECRET || 'fwv-raura-secret-key',
            { expiresIn: '30d' }
        );

        // Alten Refresh-Token invalidieren, neuen ausstellen (rolling)
        const newRefresh = 'fwv-vr-' + crypto.randomBytes(32).toString('base64url');
        const newExpires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        await pool.query(
            `UPDATE vorstand_refresh_tokens SET revoked_at = NOW(), used_at = NOW() WHERE id = $1`,
            [row.id]
        );
        await pool.query(
            `INSERT INTO vorstand_refresh_tokens (email, token, expires_at) VALUES ($1, $2, $3)`,
            [emailLower, newRefresh, newExpires]
        );

        await logAudit(pool, 'VORSTAND_REFRESH_SUCCESS', null, emailLower, clientIp, { role });

        res.json({
            success: true,
            token: newJwt,
            refresh_token: newRefresh,
            user: { email: emailLower, role, name: memberName }
        });
    } catch (error) {
        console.error('Vorstand refresh error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Get Vorstand user info
// DEUTSCH: Gibt die Benutzer-Info des eingeloggten Vorstandsmitglieds zurück
app.get('/auth/vorstand/me', authenticateVorstand, async (req, res) => {
    // Persoenliches Login (Authentik): Rolle aus der Funktion des Mitglieds.
    let rolle = req.user.role || null;
    let rollen = rolle ? [rolle] : [];
    let person = null;
    if (!rolle) {
        try {
            const m = await wer(pool, req.user);
            if (m) {
                const r = await pool.query('SELECT vorname, nachname, funktion FROM members WHERE id = $1', [m.id]);
                if (r.rows[0]) {
                    rollen = vorstandsRollen(r.rows[0].funktion);
                    rolle = rollen[0] || null;
                    person = `${r.rows[0].vorname || ''} ${r.rows[0].nachname || ''}`.trim() || null;
                }
            }
        } catch (error) {
            console.error('GET /auth/vorstand/me (Rolle):', error.message);
        }
    }
    res.json({
        email: req.user.email,
        role: rolle,
        rollen,
        name: rolle ? getRoleName(rolle) : 'Vorstand',
        person,
        groups: req.user.groups
    });
});

// Helper function to get role display name
// DEUTSCH: Gibt den deutschen Anzeigenamen für eine Vorstandsrolle zurück
function getRoleName(role) {
    const names = {
        'praesident': 'Präsident',
        'aktuar': 'Aktuar',
        'kassier': 'Kassier',
        'materialwart': 'Materialwart',
        'beisitzer': 'Beisitzer'
    };
    return names[role] || role.charAt(0).toUpperCase() + role.slice(1);
}

// ============================================
// VORSTAND APP-TOKEN (QR-Login fuer Android-App)
// DEUTSCH: Persistente Login-Tokens fuer die Vorstand-Android-App. Ein Token wird
// einmal im Web generiert, als QR ausgedruckt und dauerhaft per Scan verwendet.
// ============================================

// DEUTSCH: Liste aller App-Tokens (jedes Vorstandsmitglied sieht alle, da der Vorstand
// gemeinschaftlich entscheidet, fuer wen ein Zugang erstellt wird).
app.get('/auth/vorstand/app-tokens', authenticateVorstand, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, email, description, created_at, last_used_at
             FROM vorstand_app_tokens
             WHERE revoked_at IS NULL
             ORDER BY email, created_at DESC`
        );
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DEUTSCH: Neuen App-Token erstellen. Jedes Vorstandsmitglied darf fuer beliebige
// Vorstand-E-Mail einen Token generieren (z.B. um aelteren Mitgliedern einen
// ausgedruckten QR zu uebergeben). Audit-Log dokumentiert wer den Token erstellt hat.
app.post('/auth/vorstand/app-tokens', authenticateVorstand, async (req, res) => {
    try {
        const { description, email: targetEmail } = req.body;
        const allowedEmails = (process.env.VORSTAND_EMAILS || 'praesident@fwv-raura.ch,aktuar@fwv-raura.ch,kassier@fwv-raura.ch,materialwart@fwv-raura.ch,beisitzer@fwv-raura.ch')
            .split(',').map(e => e.trim().toLowerCase());

        const email = (targetEmail || req.user.email).toLowerCase();
        if (!allowedEmails.includes(email)) {
            return res.status(400).json({ error: 'E-Mail-Adresse ist kein gueltiger Vorstand-Account' });
        }

        const token = 'fwv-app-' + crypto.randomBytes(32).toString('base64url');
        const result = await pool.query(
            `INSERT INTO vorstand_app_tokens (email, token, description)
             VALUES ($1, $2, $3)
             RETURNING id, email, description, created_at`,
            [email, token, (description || '').substring(0, 200) || null]
        );
        await logAudit(pool, 'APP_TOKEN_CREATED', null, req.user.email, getClientIp(req), {
            token_id: result.rows[0].id, target_email: email, description: result.rows[0].description
        });
        res.status(201).json({ ...result.rows[0], token });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DEUTSCH: App-Token widerrufen. Jedes Vorstandsmitglied darf alle widerrufen.
app.delete('/auth/vorstand/app-tokens/:id', authenticateVorstand, async (req, res) => {
    try {
        const result = await pool.query(
            `UPDATE vorstand_app_tokens SET revoked_at = NOW()
             WHERE id = $1 AND revoked_at IS NULL
             RETURNING id, email`,
            [req.params.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Token nicht gefunden' });
        }
        await logAudit(pool, 'APP_TOKEN_REVOKED', null, req.user.email, getClientIp(req), {
            token_id: req.params.id, target_email: result.rows[0].email
        });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// MEMBER APP-TOKEN (QR-Login fuer Mitglieder-Android-App)
// DEUTSCH: Wie Vorstand-App-Token, aber fuer einzelne Mitglieder ohne Authentik-Account
// (z.B. aeltere Mitglieder die keine E-Mail nutzen). Token wird im Vorstand erstellt
// und als QR ausgedruckt; bei Scan loggt sich die App per Member-JWT ein.
// ============================================

// DEUTSCH: Liste aller Member-App-Tokens. Vorstand sieht alle.
app.get('/auth/member/app-tokens', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS member_app_tokens (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                member_id UUID NOT NULL REFERENCES members(id) ON DELETE CASCADE,
                token TEXT NOT NULL UNIQUE,
                description VARCHAR(200),
                created_at TIMESTAMP DEFAULT NOW(),
                created_by VARCHAR(200),
                last_used_at TIMESTAMP,
                revoked_at TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_member_app_tokens_member ON member_app_tokens(member_id);
        `);
        const result = await pool.query(`
            SELECT t.id, t.member_id, t.description, t.created_at, t.created_by, t.last_used_at,
                   m.vorname, m.nachname, m.email
            FROM member_app_tokens t
            JOIN members m ON t.member_id = m.id
            WHERE t.revoked_at IS NULL
            ORDER BY m.nachname, m.vorname, t.created_at DESC
        `);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DEUTSCH: Neuen Member-App-Token erstellen (nur Vorstand). Ein Token gilt fuer ein Mitglied.
app.post('/auth/member/app-tokens', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { member_id, description } = req.body || {};
        if (!member_id) return res.status(400).json({ error: 'member_id erforderlich' });

        const m = await pool.query('SELECT id, email, vorname, nachname FROM members WHERE id = $1', [member_id]);
        if (m.rows.length === 0) return res.status(404).json({ error: 'Mitglied nicht gefunden' });

        await pool.query(`
            CREATE TABLE IF NOT EXISTS member_app_tokens (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                member_id UUID NOT NULL REFERENCES members(id) ON DELETE CASCADE,
                token TEXT NOT NULL UNIQUE,
                description VARCHAR(200),
                created_at TIMESTAMP DEFAULT NOW(),
                created_by VARCHAR(200),
                last_used_at TIMESTAMP,
                revoked_at TIMESTAMP
            );
        `);
        const token = 'fwv-member-' + crypto.randomBytes(32).toString('base64url');
        const result = await pool.query(
            `INSERT INTO member_app_tokens (member_id, token, description, created_by)
             VALUES ($1, $2, $3, $4)
             RETURNING id, member_id, description, created_at`,
            [member_id, token, (description || '').substring(0, 200) || null, req.user.email || null]
        );
        await logAudit(pool, 'MEMBER_APP_TOKEN_CREATED', null, req.user.email, getClientIp(req), {
            token_id: result.rows[0].id, member_id, description: result.rows[0].description
        });
        res.status(201).json({ ...result.rows[0], token, member: m.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DEUTSCH: Member-App-Token widerrufen (nur Vorstand).
app.delete('/auth/member/app-tokens/:id', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const result = await pool.query(
            `UPDATE member_app_tokens SET revoked_at = NOW()
             WHERE id = $1 AND revoked_at IS NULL
             RETURNING id, member_id`,
            [req.params.id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Token nicht gefunden' });
        await logAudit(pool, 'MEMBER_APP_TOKEN_REVOKED', null, req.user.email, getClientIp(req), {
            token_id: req.params.id, member_id: result.rows[0].member_id
        });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DEUTSCH: QR-Login Mitglied — tauscht Token gegen Member-JWT (HS256, type='member', 8h gueltig).
app.post('/auth/member/qr-login', async (req, res) => {
    const clientIp = getClientIp(req);
    try {
        const { token } = req.body || {};
        if (!token || typeof token !== 'string') {
            return res.status(400).json({ error: 'Token fehlt' });
        }
        const result = await pool.query(`
            SELECT t.id, t.member_id, m.email, m.benutzername, m.vorname, m.nachname
            FROM member_app_tokens t
            JOIN members m ON t.member_id = m.id
            WHERE t.token = $1 AND t.revoked_at IS NULL
        `, [token]);
        if (result.rows.length === 0) {
            await logAudit(pool, 'MEMBER_QR_LOGIN_FAILED', null, null, clientIp, { reason: 'Invalid token' });
            return res.status(401).json({ error: 'Ungueltiger oder widerrufener Token' });
        }
        const { id: tokenId, member_id, email, benutzername, vorname, nachname } = result.rows[0];
        await pool.query('UPDATE member_app_tokens SET last_used_at = NOW() WHERE id = $1', [tokenId]);

        // Gleiches Token wie die anderen Mitglieder-Logins, mit den
        // Authentik-Gruppen des Mitglieds (issueMemberJwt).
        const jwtToken = await issueMemberJwt(
            member_id, email, `${vorname || ''} ${nachname || ''}`.trim(), benutzername);
        // Neue Apps (mit_erneuerung) bekommen ein Erneuerungs-Token wie bei
        // Authentik, statt sich spaeter still mit dem QR-Code neu anzumelden.
        const refreshToken = req.body?.mit_erneuerung === true
            ? await mitgliedAnmeldung.ausstellen({ memberId: member_id, quelle: 'qr', qrTokenId: tokenId })
            : undefined;
        await logAudit(pool, 'MEMBER_QR_LOGIN_SUCCESS', member_id, email, clientIp, { token_id: tokenId });
        res.json({
            success: true,
            token: jwtToken,
            refresh_token: refreshToken,
            user: { id: member_id, email, name: `${vorname || ''} ${nachname || ''}`.trim() }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================================
// App-nativer Login + Passwort-Reset fuer die Mitglieder-App.
// Passwort = das echte Authentik-Passwort (Web + App identisch): beim Reset via
// Authentik-API gesetzt UND lokal als bcrypt-Hash gespeichert (schnelle Login-
// Pruefung ohne Browser/OIDC). Ausgestellt wird dasselbe Member-JWT wie beim QR-
// Login (type='member', 8h) — vom Events-Backend seit dem QR-Fix akzeptiert.
// ============================================================

// DEUTSCH: Setzt das Passwort im Authentik (fuer den Web-Login) via Admin-API.
async function setAuthentikPassword(authentikUserId, password) {
    const url = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const token = process.env.AUTHENTIK_API_TOKEN;
    if (!token || !authentikUserId) return false;
    try {
        await axios.post(
            `${url}/api/v3/core/users/${authentikUserId}/set_password/`,
            { password },
            { headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' }, timeout: 8000 }
        );
        return true;
    } catch (e) {
        console.error('setAuthentikPassword failed:', e.response?.status, e.message);
        return false;
    }
}

// DEUTSCH: Prueft E-Mail+Passwort DIREKT gegen Authentik (OAuth2 password grant /
// ROPC). So funktioniert das bestehende Authentik-Passwort im App-Login sofort —
// ohne vorherigen Reset. Authentik matcht die E-Mail (user_fields = email,username).
async function verifyAuthentikPassword(email, password) {
    const BASE = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const cid = process.env.AUTHENTIK_CLIENT_ID, csec = process.env.AUTHENTIK_CLIENT_SECRET;
    if (!cid || !csec || !email || !password) return false;
    try {
        const form = new URLSearchParams({
            grant_type: 'password', username: email, password,
            client_id: cid, client_secret: csec, scope: 'openid'
        });
        const r = await axios.post(`${BASE}/application/o/token/`, form.toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 8000,
            validateStatus: s => s === 200 || s === 400 || s === 401 || s === 403
        });
        return r.status === 200 && !!r.data?.access_token;
    } catch (e) {
        console.error('verifyAuthentikPassword error:', e.response?.status, e.message);
        return false;
    }
}

// DEUTSCH: Stellt ein Member-JWT aus (identisch zum QR-Login: type=member, 8h).
// ---------------------------------------------------------------------------
// Benutzername als Kennung neben der E-Mail
//
// Der Mitgliederbereich sucht das Mitglied bisher ueber die E-Mail-Adresse.
// Sieben von einundsechzig Mitgliedern haben keine — ausgerechnet die
// aeltere Haelfte, fuer die der QR-Login und der Anmeldebon ueberhaupt
// gedacht sind. Fuer sie war der Mitgliederbereich nicht erreichbar.
//
// Jedes Mitglied bekommt deshalb einen Benutzernamen aus Vor- und
// Nachname ("stefan.mueller"). Er ist eindeutig, aendert sich nicht, und
// man kann ihn jemandem sagen, ohne dass er ihn buchstabieren muss.
// ---------------------------------------------------------------------------

// Aus "Müller" wird "mueller", aus "D'Angelo" wird "dangelo": Was man nicht
// ohne Nachfrage eintippen kann, hat in einem Anmeldenamen nichts verloren.
function benutzernameAus(vorname, nachname) {
    const sauber = (t) => String(t || '')
        .toLowerCase()
        .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
        .replace(/ß/g, 'ss')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9]+/g, '')
        .trim();
    const v = sauber(vorname);
    const n = sauber(nachname);
    if (!v && !n) return null;
    return [v, n].filter(Boolean).join('.');
}

// Legt die Spalte an und fuellt sie. Laeuft beim Start, nicht bei jedem
// Zugriff: Eine Spalte anzulegen ist keine Sache, die in einen
// Anfrage-Pfad gehoert.
async function benutzernamenSicherstellen() {
    try {
        await pool.query(`
            ALTER TABLE members ADD COLUMN IF NOT EXISTS benutzername VARCHAR(120);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_members_benutzername
                ON members (LOWER(benutzername)) WHERE benutzername IS NOT NULL;
        `);

        const offen = await pool.query(
            'SELECT id, vorname, nachname FROM members WHERE benutzername IS NULL'
        );
        if (!offen.rows.length) return;

        const vergeben = new Set(
            (await pool.query('SELECT LOWER(benutzername) AS b FROM members WHERE benutzername IS NOT NULL'))
                .rows.map(r => r.b)
        );

        let gesetzt = 0;
        for (const m of offen.rows) {
            const basis = benutzernameAus(m.vorname, m.nachname);
            if (!basis) continue;
            // Zwei Leute mit demselben Namen bekommen eine Nummer. Lieber
            // "hans.meier2" als eine stille Kollision.
            let name = basis, n = 1;
            while (vergeben.has(name)) { n += 1; name = basis + n; }
            vergeben.add(name);
            await pool.query('UPDATE members SET benutzername = $1 WHERE id = $2', [name, m.id]);
            gesetzt += 1;
        }
        console.log(`Benutzernamen vergeben: ${gesetzt}`);
    } catch (e) {
        console.error('Benutzernamen konnten nicht angelegt werden:', e.message);
    }
}

// Das Mitglied zur aktuellen Anmeldung finden.
//
// Drei Wege, in dieser Reihenfolge: die Kennung aus dem Token (bei
// Mitglieder-Token die UUID), die E-Mail, der Benutzername. Die UUID zuerst,
// weil sie die einzige ist, die sich nie aendert — E-Mail und Benutzername
// koennen korrigiert werden.
async function mitgliedZurAnmeldung(req) {
    const kennung = req.user?.id;
    const email = req.user?.email;
    const benutzername = req.user?.benutzername;

    const istUuid = typeof kennung === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(kennung);

    if (istUuid) {
        const r = await pool.query('SELECT * FROM members WHERE id = $1', [kennung]);
        if (r.rows.length) return r.rows[0];
    }
    if (email) {
        const r = await pool.query('SELECT * FROM members WHERE LOWER(email) = LOWER($1)', [email]);
        if (r.rows.length) return r.rows[0];
    }
    if (benutzername) {
        const r = await pool.query(
            'SELECT * FROM members WHERE LOWER(benutzername) = LOWER($1)', [benutzername]);
        if (r.rows.length) return r.rows[0];
    }
    return null;
}

// Authentik-Gruppen (Namen) eines Mitglieds, 60 s zwischengespeichert —
// src/member-gruppen.js. Dieselbe Admin-API wie syncMemberAuthentikGroups.
const authentikGruppenFuer = gruppenAbfrage({
    authentikUrl: process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch',
    apiToken: process.env.AUTHENTIK_API_TOKEN
});

// Aktuelle Authentik-Gruppen eines Mitglieds (per Mitglieds-UUID), oder null,
// wenn es kein Authentik-Konto hat bzw. Authentik nicht antwortet.
async function mitgliedGruppen(memberId) {
    try {
        const r = await pool.query('SELECT authentik_user_id FROM members WHERE id = $1', [memberId]);
        const akId = r.rows[0]?.authentik_user_id;
        if (!akId) {
            console.log(`Mitglieder-Token fuer ${memberId}: kein Authentik-Konto — ohne Gruppen`);
            return null;
        }
        return await authentikGruppenFuer(akId);
    } catch (e) {
        console.error(`Gruppen fuer Mitglied ${memberId} nicht ermittelbar:`, e.message);
        return null;
    }
}

// Stellt das Mitglieder-Token aus — fuer ALLE Mitglieder-Logins (QR-Code,
// Anmeldebon, App-Passwort, Passwort-Reset). `groups` sind die aktuellen
// Authentik-Gruppen, damit diese Anmeldung dieselben Rechte hat wie die
// ueber Authentik (Lager, Vorstand, admin, ...). Ohne Authentik-Konto oder
// bei Fehler: leer wie frueher. Die Gruppen gelten bis zum Ablauf des Tokens;
// GET /auth/member/pruefen liefert jeweils die aktuellen.
async function issueMemberJwt(memberId, email, name, benutzername, dauer) {
    const gruppen = await mitgliedGruppen(memberId);
    return jwt.sign(
        memberJwtInhalt({ memberId, email, name, benutzername }, gruppen),
        process.env.JWT_SECRET,
        { expiresIn: dauer || '8h' }
    );
}

// DEUTSCH: App-Login mit E-Mail + Passwort ohne Browser — abgeschaltet (11.10.2026).
// Keine App nutzte ihn (Anmeldung laeuft ueber Authentik im Browser oder den
// QR-Code), er war aber offen und ohne Begrenzung der Versuche: man haette
// darueber Authentik-Passwoerter von Mitgliedern durchprobieren koennen.
app.post('/auth/member/login', (req, res) => {
    res.status(410).json({
        error: 'Die Anmeldung mit Passwort direkt in der App gibt es nicht mehr. Bitte über «Anmelden» (Authentik) oder mit dem QR-Code anmelden.'
    });
});

// DEUTSCH: Passwort vergessen -> 6-stelliger Code per E-Mail (15 Min gueltig).
// Antwortet immer generisch (keine Existenz-Auskunft).
app.post('/auth/member/request-reset', async (req, res) => {
    const clientIp = getClientIp(req);
    try {
        const { email } = req.body || {};
        if (!email) return res.status(400).json({ error: 'E-Mail erforderlich' });
        // ALLE Mitglieder mit dieser Adresse: Ehepaare teilen sich hier
        // Adressen. Frueher traf LIMIT 1 immer dieselbe Person - forderte
        // Margrit einen Code an, bekam sie einen fuer Franz' Konto, und ihr
        // eigenes Passwort liess sich ueber die App nie zuruecksetzen.
        // Jetzt bekommt jede Person einen eigenen Code, alle in EINER Mail,
        // jeder mit Name und Benutzername. Der Code bestimmt beim Einloesen,
        // wessen Passwort gesetzt wird.
        const r = await pool.query(
            `SELECT id, email, vorname, nachname, benutzername FROM members
             WHERE LOWER(TRIM(email)) = LOWER(TRIM($1)) ORDER BY vorname`, [email]);
        if (r.rows.length > 0) {
            const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
            const codes = [];
            for (const m of r.rows) {
                const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
                await pool.query(
                    `INSERT INTO member_password_resets (member_id, code_hash, attempts, expires_at)
                     VALUES ($1, $2, 0, $3)
                     ON CONFLICT (member_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, attempts = 0, expires_at = EXCLUDED.expires_at, created_at = NOW()`,
                    [m.id, await bcrypt.hash(code, 10), expiresAt]
                );
                codes.push({ m, code });
            }
            const DISPATCH_API = process.env.DISPATCH_API_URL || 'http://api-dispatch:3000';
            const wer = ({ m }) => `${m.vorname || ''} ${m.nachname || ''}`.trim() + (m.benutzername ? ` (Benutzer ${m.benutzername})` : '');
            const body = codes.length === 1
                ? `Guten Tag ${codes[0].m.vorname || ''},\n\ndein Code zum Setzen eines neuen Passworts für die FWV-App:\n\n    ${codes[0].code}\n\nDer Code gilt für das Konto von ${wer(codes[0])}.\n\nGültig für 15 Minuten. Falls du das nicht angefordert hast, ignoriere diese E-Mail.\n\nMit freundlichen Grüssen\nFeuerwehrverein Raura`.trim()
                : `Guten Tag,\n\nan diese E-Mail-Adresse sind mehrere Mitglieder gebunden. Darum steht hier für jede Person ein eigener Code zum Setzen eines neuen Passworts für die FWV-App. Bitte nur den eigenen Code verwenden - er setzt genau dieses Konto zurück:\n\n${codes.map(c => `    ${wer(c)}:  ${c.code}`).join('\n')}\n\nGültig für 15 Minuten. Falls das niemand angefordert hat, ignoriere diese E-Mail.\n\nMit freundlichen Grüssen\nFeuerwehrverein Raura`.trim();
            const subject = codes.length === 1
                ? `Dein Code für die FWV-App – ${`${codes[0].m.vorname || ''} ${codes[0].m.nachname || ''}`.trim()}`
                : 'Codes für die FWV-App';
            try {
                await axios.post(`${DISPATCH_API}/email/send`, { to: codes[0].m.email, subject, body });
            } catch (e) { console.error('Reset-Code-Mail fehlgeschlagen:', e.message); }
            for (const { m } of codes) await logAudit(pool, 'MEMBER_RESET_REQUESTED', m.id, m.email, clientIp, {});
        }
        res.json({ success: true, message: 'Falls die E-Mail bei uns registriert ist, wurde ein Code verschickt.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DEUTSCH: Reset abschliessen — E-Mail + Code + neues Passwort. Setzt das Passwort
// im Authentik (Web) UND lokal (App) und loggt direkt ein (Member-JWT zurueck).
app.post('/auth/member/reset', async (req, res) => {
    const clientIp = getClientIp(req);
    try {
        const { email, code, new_password } = req.body || {};
        if (!email || !code || !new_password) return res.status(400).json({ error: 'E-Mail, Code und neues Passwort erforderlich' });
        if (String(new_password).length < 8) return res.status(400).json({ error: 'Das Passwort muss mindestens 8 Zeichen haben.' });
        // Alle Mitglieder mit dieser Adresse, die einen offenen Code haben;
        // der Code entscheidet, welches Konto gemeint ist (siehe request-reset).
        const kandidaten = (await pool.query(`
            SELECT m.id, m.email, m.benutzername, m.vorname, m.nachname, m.authentik_user_id,
                   r.code_hash, r.attempts, r.expires_at
            FROM members m JOIN member_password_resets r ON r.member_id = m.id
            WHERE LOWER(TRIM(m.email)) = LOWER(TRIM($1))`, [email])).rows;
        if (kandidaten.length === 0) return res.status(400).json({ error: 'Kein gültiger Reset angefordert. Bitte „Passwort vergessen" erneut nutzen.' });
        const jetzt = new Date();
        const gueltig = [];
        for (const k of kandidaten) {
            if (new Date(k.expires_at) < jetzt || k.attempts >= 5) {
                await pool.query('DELETE FROM member_password_resets WHERE member_id = $1', [k.id]);
            } else {
                gueltig.push(k);
            }
        }
        if (gueltig.length === 0) {
            const zuOft = kandidaten.some(k => k.attempts >= 5);
            return res.status(zuOft ? 429 : 400).json({ error: zuOft
                ? 'Zu viele Fehlversuche. Bitte fordere einen neuen Code an.'
                : 'Der Code ist abgelaufen. Bitte fordere einen neuen an.' });
        }
        let m = null;
        for (const k of gueltig) {
            if (await bcrypt.compare(String(code), k.code_hash)) { m = k; break; }
        }
        if (!m) {
            // Fehlversuch zaehlt fuer alle Konten dieser Adresse.
            await pool.query('UPDATE member_password_resets SET attempts = attempts + 1 WHERE member_id = ANY($1::uuid[])', [gueltig.map(k => k.id)]);
            return res.status(400).json({ error: 'Der Code ist falsch.' });
        }
        // Passwort im Authentik setzen (Web-Login) — bei vorhandenem Authentik-Konto Pflicht.
        if (m.authentik_user_id) {
            const okAk = await setAuthentikPassword(m.authentik_user_id, String(new_password));
            if (!okAk) return res.status(502).json({ error: 'Passwort konnte nicht gesetzt werden. Bitte später erneut versuchen.' });
        }
        await pool.query('DELETE FROM member_password_resets WHERE member_id = $1', [m.id]);
        const name = `${m.vorname || ''} ${m.nachname || ''}`.trim();
        const token = await issueMemberJwt(m.id, m.email, name, m.benutzername);
        const refreshToken = req.body?.mit_erneuerung === true
            ? await mitgliedAnmeldung.ausstellen({ memberId: m.id, quelle: 'reset' })
            : undefined;
        await logAudit(pool, 'MEMBER_RESET_SUCCESS', m.id, m.email, clientIp, {});
        res.json({ success: true, token, refresh_token: refreshToken, user: { id: m.id, email: m.email, name } });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DEUTSCH: QR-Login: tauscht Token gegen JWT (kein Auth-Header noetig - der Token IST die Auth)
app.post('/auth/vorstand/qr-login', async (req, res) => {
    const clientIp = getClientIp(req);
    try {
        const { token } = req.body;
        if (!token || typeof token !== 'string') {
            return res.status(400).json({ error: 'Token fehlt' });
        }
        const result = await pool.query(
            `SELECT id, email FROM vorstand_app_tokens
             WHERE token = $1 AND revoked_at IS NULL`,
            [token]
        );
        if (result.rows.length === 0) {
            await logAudit(pool, 'QR_LOGIN_FAILED', null, null, clientIp, { reason: 'Invalid token' });
            return res.status(401).json({ error: 'Ungueltiger oder widerrufener Token' });
        }
        const { id: tokenId, email } = result.rows[0];

        // last_used_at aktualisieren
        await pool.query('UPDATE vorstand_app_tokens SET last_used_at = NOW() WHERE id = $1', [tokenId]);

        // Rolle/Gruppen analog zum normalen Vorstand-Login bestimmen
        const emailLower = email.toLowerCase();
        const emailPrefix = emailLower.split('@')[0];
        let role = emailPrefix;
        let groups = ['vorstand'];
        let memberName = getRoleName(role);
        try {
            const memberResult = await pool.query(
                "SELECT vorname, nachname, funktion FROM members WHERE LOWER(email) = $1",
                [emailLower]
            );
            if (memberResult.rows.length > 0) {
                const member = memberResult.rows[0];
                memberName = `${member.vorname} ${member.nachname}`;
                if (member.funktion && member.funktion.toLowerCase().includes('admin')) {
                    role = 'admin';
                    groups = ['vorstand', 'admin'];
                }
            }
        } catch (_) {}

        const jwtToken = jwt.sign(
            { email: emailLower, role, groups, type: 'vorstand' },
            process.env.JWT_SECRET || 'fwv-raura-secret-key',
            { expiresIn: '30d' }
        );

        // Refresh-Token (7 Tage rolling) auch beim QR-Login, damit die App
        // den User nach 8h JWT-Ablauf nicht ausloggt.
        const refreshToken = 'fwv-vr-' + crypto.randomBytes(32).toString('base64url');
        const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        await pool.query(
            `INSERT INTO vorstand_refresh_tokens (email, token, expires_at)
             VALUES ($1, $2, $3)`,
            [emailLower, refreshToken, expiresAt]
        );

        await logAudit(pool, 'QR_LOGIN_SUCCESS', null, emailLower, clientIp, { token_id: tokenId, role });

        res.json({
            success: true,
            token: jwtToken,
            refresh_token: refreshToken,
            user: { email: emailLower, role, name: memberName }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// AUTHENTIK AUTO-SYNC HELPERS
// DEUTSCH: Hilfsfunktionen zur automatischen Synchronisierung von Mitgliedern mit Authentik (SSO)
// ============================================

// DEUTSCH: Erstellt einen neuen Benutzer in Authentik mit zufälligem Passwort und fügt ihn zur Mitglieder-Gruppe hinzu
async function createAuthentikUser(member) {
    const AUTHENTIK_API_URL = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const AUTHENTIK_API_TOKEN = process.env.AUTHENTIK_API_TOKEN;
    const MITGLIEDER_GROUP_PK = process.env.AUTHENTIK_MITGLIEDER_GROUP || '248db02d-6592-4571-9050-2ccc0fdf0b7e';

    if (!AUTHENTIK_API_TOKEN) {
        console.warn('AUTHENTIK_API_TOKEN not configured - skipping user creation');
        return null;
    }

    // Frueher wurde hier abgebrochen, wenn ein Mitglied keine E-Mail-Adresse
    // hat. Authentik braucht aber keine — es identifiziert ueber den
    // Benutzernamen. Die Folge war, dass sieben Mitglieder gar kein Konto
    // hatten und damit von Nextcloud bis Kasse ausgesperrt waren.
    //
    // Ohne E-Mail funktioniert lediglich die Passwort-Wiederherstellung per
    // Mail nicht. Die brauchen wir hier nicht: Der Anmeldebon erzeugt den
    // Wiederherstellungs-Link direkt ueber die API.

    try {
        // DEUTSCH: Benutzername aus dem NAMEN, nicht aus der Adresse.
        //
        // Frueher stand hier der Teil vor dem @. Bei Ehepaaren mit gemeinsamer
        // Adresse hiess das Konto danach nach der einen Person, gehoerte aber
        // der anderen — so entstanden "franz.kaeslin" fuer Margrit,
        // "reinerberg47" fuer Helen, "martin.gisela" fuer Gisela. Und das
        // zweite Konto liess sich gar nicht anlegen, weil der Benutzername
        // schon vergeben war; der Fehler blieb unbemerkt.
        // Den Anmeldenamen aus der Mitgliederdatenbank nehmen, wenn es ihn
        // gibt: Sonst hiesse dasselbe Mitglied im Portal anders als in
        // Authentik, und man muesste beim Helfen wissen, welcher Name wo gilt.
        const username = member.benutzername || await freierBenutzername(
            member, AUTHENTIK_API_URL, {
                'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}`,
                'Content-Type': 'application/json'
            });

        const userData = {
            username: username,
            name: `${member.vorname} ${member.nachname}`,
            // Leer statt null: Authentik nimmt beides, aber ein leeres Feld
            // ist in der Oberflaeche unmissverstaendlich.
            email: member.email || '',
            is_active: true,
            path: 'users',
            type: 'internal',
            groups: [MITGLIEDER_GROUP_PK],  // Add to Mitglieder group
            attributes: {
                settings: {
                    locale: 'de_CH'  // German (Switzerland) as default
                },
                organisation: 'Feuerwehrverein Raura',
                role: getPrimaryRole(member.funktion),
                phone: member.telefon || '',
                mobile: member.mobile || '',
                street: member.strasse || '',
                postal_code: member.plz || '',
                city: member.ort || ''
            }
        };

        const response = await axios.post(
            `${AUTHENTIK_API_URL}/api/v3/core/users/`,
            userData,
            {
                headers: {
                    'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        const authentikUser = response.data;
        console.log(`Created Authentik user: ${username} (pk=${authentikUser.pk})`);

        // Set a random initial password (user will need to reset)
        const tempPassword = `FWV${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
        await axios.post(
            `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUser.pk}/set_password/`,
            { password: tempPassword },
            {
                headers: {
                    'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        return {
            pk: authentikUser.pk,
            username: username,
            tempPassword: tempPassword
        };

    } catch (error) {
        // Check if user already exists
        if (error.response?.status === 400 && error.response?.data?.username) {
            console.warn(`Authentik user might already exist for ${member.email}`);
            return null;
        }
        console.error(`Failed to create Authentik user for ${member.email}:`, error.response?.data || error.message);
        return null;
    }
}

// DEUTSCH: Erzeugt einen Passwort-Setzen-Link (Authentik Recovery-Flow) für einen
// User. Damit kann ein neues Mitglied sein Passwort selbst setzen, ohne dass ein
// temporäres Passwort weitergegeben werden muss.
async function getAuthentikRecoveryLink(authentikUserId) {
    const AUTHENTIK_API_URL = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const AUTHENTIK_API_TOKEN = process.env.AUTHENTIK_API_TOKEN;
    if (!AUTHENTIK_API_TOKEN || !authentikUserId) return null;
    try {
        const response = await axios.post(
            `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUserId}/recovery/`,
            {},
            { headers: { 'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}` } }
        );
        return response.data?.link || null;
    } catch (error) {
        console.error('Failed to create Authentik recovery link:', error.response?.data || error.message);
        return null;
    }
}

// DEUTSCH: Löscht einen Benutzer aus Authentik anhand seiner Authentik-ID
async function deleteAuthentikUser(authentikUserId) {
    const AUTHENTIK_API_URL = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const AUTHENTIK_API_TOKEN = process.env.AUTHENTIK_API_TOKEN;

    if (!AUTHENTIK_API_TOKEN || !authentikUserId) {
        return false;
    }

    try {
        await axios.delete(
            `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUserId}/`,
            {
                headers: {
                    'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}`
                }
            }
        );
        console.log(`Deleted Authentik user: pk=${authentikUserId}`);
        return true;
    } catch (error) {
        console.error(`Failed to delete Authentik user ${authentikUserId}:`, error.response?.data || error.message);
        return false;
    }
}

// Authentik group constants (used for group membership management)
// DEUTSCH: Authentik-Gruppen-IDs (Vorstand, Social Media, Mitglieder, Admin)
const VORSTAND_GROUP = process.env.AUTHENTIK_VORSTAND_GROUP || '2e5db41b-b867-43e4-af75-e0241f06fb95';
const SOCIAL_MEDIA_GROUP = process.env.AUTHENTIK_SOCIAL_MEDIA_GROUP || '494ef740-41d3-40c3-9e68-8a1e5d3b4ad9';
const MITGLIEDER_GROUP = process.env.AUTHENTIK_MITGLIEDER_GROUP || '248db02d-6592-4571-9050-2ccc0fdf0b7e';
const ADMIN_GROUP = process.env.AUTHENTIK_ADMIN_GROUP || '2d29d683-b42d-406e-8d24-e5e39a80f3b3';

// Nextcloud configuration for GroupFolders API
// DEUTSCH: Nextcloud-Konfiguration für Gruppenordner-Verwaltung
const NEXTCLOUD_URL = process.env.NEXTCLOUD_URL || 'https://nextcloud.fwv-raura.ch';
const NEXTCLOUD_USER = process.env.NEXTCLOUD_USER || 'admin';
const NEXTCLOUD_PASSWORD = process.env.NEXTCLOUD_PASSWORD;

// Map Authentik groups to Nextcloud group names
const AUTHENTIK_TO_NEXTCLOUD_GROUP = {
    [VORSTAND_GROUP]: 'vorstand',
    [SOCIAL_MEDIA_GROUP]: 'social-media',
    [MITGLIEDER_GROUP]: 'mitglieder',
    [ADMIN_GROUP]: 'admin'
};

// Authentik group membership management
// DEUTSCH: Benutzer zu einer Authentik-Gruppe hinzufügen
async function addUserToAuthentikGroup(authentikUserId, groupId) {
    const AUTHENTIK_API_URL = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const AUTHENTIK_API_TOKEN = process.env.AUTHENTIK_API_TOKEN;

    if (!AUTHENTIK_API_TOKEN || !authentikUserId) {
        console.warn('Missing AUTHENTIK_API_TOKEN or user ID');
        return false;
    }

    try {
        // First get current user groups
        const userResponse = await axios.get(
            `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUserId}/`,
            {
                headers: { 'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}` }
            }
        );

        const currentGroups = userResponse.data.groups || [];
        if (currentGroups.includes(groupId)) {
            console.log(`User ${authentikUserId} already in group ${groupId}`);
            return true;
        }

        // Add the new group
        const updatedGroups = [...currentGroups, groupId];
        await axios.patch(
            `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUserId}/`,
            { groups: updatedGroups },
            {
                headers: {
                    'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}`,
                    'Content-Type': 'application/json'
                }
            }
        );
        console.log(`Added user ${authentikUserId} to group ${groupId}`);
        return true;
    } catch (error) {
        console.error(`Failed to add user ${authentikUserId} to group ${groupId}:`, error.response?.data || error.message);
        return false;
    }
}

// DEUTSCH: Benutzer aus einer Authentik-Gruppe entfernen
async function removeUserFromAuthentikGroup(authentikUserId, groupId) {
    const AUTHENTIK_API_URL = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const AUTHENTIK_API_TOKEN = process.env.AUTHENTIK_API_TOKEN;

    if (!AUTHENTIK_API_TOKEN || !authentikUserId) {
        console.warn('Missing AUTHENTIK_API_TOKEN or user ID');
        return false;
    }

    try {
        // First get current user groups
        const userResponse = await axios.get(
            `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUserId}/`,
            {
                headers: { 'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}` }
            }
        );

        const currentGroups = userResponse.data.groups || [];
        if (!currentGroups.includes(groupId)) {
            console.log(`User ${authentikUserId} not in group ${groupId}`);
            return true;
        }

        // Remove the group
        const updatedGroups = currentGroups.filter(g => g !== groupId);
        await axios.patch(
            `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUserId}/`,
            { groups: updatedGroups },
            {
                headers: {
                    'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}`,
                    'Content-Type': 'application/json'
                }
            }
        );
        console.log(`Removed user ${authentikUserId} from group ${groupId}`);
        return true;
    } catch (error) {
        console.error(`Failed to remove user ${authentikUserId} from group ${groupId}:`, error.response?.data || error.message);
        return false;
    }
}

// DEUTSCH: Prüft ob ein Benutzer Mitglied einer bestimmten Authentik-Gruppe ist
async function isUserInAuthentikGroup(authentikUserId, groupId) {
    const AUTHENTIK_API_URL = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const AUTHENTIK_API_TOKEN = process.env.AUTHENTIK_API_TOKEN;

    if (!AUTHENTIK_API_TOKEN || !authentikUserId) {
        return false;
    }

    try {
        const userResponse = await axios.get(
            `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUserId}/`,
            {
                headers: { 'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}` }
            }
        );
        return (userResponse.data.groups || []).includes(groupId);
    } catch (error) {
        console.error(`Failed to check user ${authentikUserId} group membership:`, error.response?.data || error.message);
        return false;
    }
}

// Get primary role from function list (Vorstand functions have priority)
// DEUTSCH: Bestimmt die Hauptrolle aus der Funktionsliste (Vorstandsfunktionen haben Priorität)
function getPrimaryRole(funktion) {
    if (!funktion) return '';

    // Priority order for Vorstand functions
    const vorstandPriority = ['präsident', 'praesident', 'aktuar', 'kassier', 'materialwart', 'beisitzer'];

    // Parse functions (comma-separated)
    const funktionen = funktion.split(',').map(f => f.trim()).filter(f => f);

    if (funktionen.length === 0) return '';
    if (funktionen.length === 1) return funktionen[0];

    // Check for Vorstand functions first (in priority order)
    for (const priority of vorstandPriority) {
        const found = funktionen.find(f => f.toLowerCase().includes(priority));
        if (found) return found;
    }

    // No Vorstand function found, return first function
    return funktionen[0];
}

// Sync member profile data to Authentik
// DEUTSCH: Synchronisiert Mitgliederdaten (Name, Adresse, Telefon, Avatar) nach Authentik
async function syncMemberToAuthentik(authentikUserId, member) {
    const AUTHENTIK_API_URL = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const AUTHENTIK_API_TOKEN = process.env.AUTHENTIK_API_TOKEN;

    if (!AUTHENTIK_API_TOKEN || !authentikUserId) {
        console.warn('Missing AUTHENTIK_API_TOKEN or user ID - skipping profile sync');
        return false;
    }

    try {
        // Build attributes object for Authentik
        const attributes = {
            // Default settings for all users
            settings: {
                locale: 'de_CH'  // German (Switzerland)
            }
        };

        // Contact info — leere Strings explizit als null an Authentik schicken,
        // damit Loeschungen ankommen (sonst behaelt Authentik den alten Wert
        // und ueberschreibt damit beim naechsten Authentik->Members-Sync).
        attributes.phone = member.telefon || null;
        attributes.mobile = member.mobile || null;

        // Address
        attributes.street = member.strasse || null;
        attributes.postal_code = member.plz || null;
        attributes.city = member.ort || null;

        // Other profile fields
        if (member.geburtstag) attributes.birthdate = member.geburtstag;

        // Organisation is always Feuerwehrverein Raura
        attributes.organisation = 'Feuerwehrverein Raura';

        // Role: Use primary role only (Vorstand functions have priority)
        if (member.funktion) {
            attributes.role = getPrimaryRole(member.funktion);
        }

        // Avatar URL (not base64 - that caused token size issues)
        // Authentik is configured to read avatar from attributes.avatar_url
        if (member.foto) {
            // Public URL to the member's photo
            const apiUrl = process.env.API_URL || 'https://api.fwv-raura.ch';
            attributes.avatar_url = `${apiUrl}${member.foto}`;
        }

        const updateData = {
            name: `${member.vorname} ${member.nachname}`.trim(),
            attributes: attributes
        };

        // Only update email if it changed (email is the login identifier)
        if (member.email) {
            updateData.email = member.email;
        }

        await axios.patch(
            `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUserId}/`,
            updateData,
            {
                headers: {
                    'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        // Avatar sync disabled - storing base64 in user attributes makes tokens too large
        // causing "header too big" errors in browsers
        // if (member.foto) {
        //     await syncMemberAvatarToAuthentik(authentikUserId, member.foto);
        // }

        console.log(`Synced member profile to Authentik: ${member.vorname} ${member.nachname} (${authentikUserId})`);
        return true;
    } catch (error) {
        console.error(`Failed to sync member to Authentik:`, error.response?.data || error.message);
        return false;
    }
}

// Sync member avatar/photo to Authentik
// DEUTSCH: Synchronisiert das Mitgliederfoto als Base64-Avatar nach Authentik (derzeit deaktiviert wegen Token-Grössenprobleme)
async function syncMemberAvatarToAuthentik(authentikUserId, fotoPath) {
    const AUTHENTIK_API_URL = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const AUTHENTIK_API_TOKEN = process.env.AUTHENTIK_API_TOKEN;

    if (!AUTHENTIK_API_TOKEN || !authentikUserId || !fotoPath) {
        return false;
    }

    try {
        // Photo path is like /uploads/photo-xxx.jpg
        // Files are stored in /app/uploads/ inside the container
        const fullPath = path.join('/app', fotoPath);

        if (!fs.existsSync(fullPath)) {
            console.log(`Avatar file not found: ${fullPath}`);
            return false;
        }

        // Read photo and convert to base64 data URL
        const photoData = fs.readFileSync(fullPath);
        const ext = path.extname(fotoPath).toLowerCase().replace('.', '');
        const mimeType = ext === 'jpg' ? 'jpeg' : ext;
        const base64Photo = `data:image/${mimeType};base64,${photoData.toString('base64')}`;

        // First get current user attributes
        const userRes = await axios.get(
            `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUserId}/`,
            { headers: { 'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}` } }
        );

        // Store avatar in user attributes (Authentik doesn't have a direct avatar API)
        await axios.patch(
            `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUserId}/`,
            {
                attributes: {
                    ...userRes.data.attributes,
                    picture: base64Photo
                }
            },
            {
                headers: {
                    'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        console.log(`Synced avatar for user ${authentikUserId}`);
        return true;
    } catch (error) {
        console.error(`Failed to sync avatar:`, error.response?.data || error.message);
        return false;
    }
}

// Audit logging helper
// DEUTSCH: Schreibt einen Audit-Log-Eintrag in die Datenbank (Login, Mitglieder-Änderungen, Events)
async function logAudit(pool, action, userId, email, ipAddress, details = {}) {
    try {
        // Map action to entity_type
        let entityType = 'auth';
        if (action.startsWith('MEMBER_')) entityType = 'member';
        else if (action.startsWith('LOGIN_')) entityType = 'auth';
        else if (action.startsWith('EVENT_')) entityType = 'event';

        // Store email and details in new_values JSON
        const newValues = { email, ...details };

        await pool.query(`
            INSERT INTO audit_log (action, entity_type, user_id, email, ip_address, new_values, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, NOW())
        `, [action, entityType, userId, email, ipAddress, JSON.stringify(newValues)]);
    } catch (error) {
        console.error('Failed to write audit log:', error.message);
    }
}

// ===========================================
// PHONE NUMBER FORMATTING
// DEUTSCH: Formatiert Telefonnummern ins internationale Format (CH: +41, DE: +49)
// ===========================================
// Formats phone numbers to international format with spaces
// Swiss: +41 XX XXX XX XX
// German: +49 XXX XXXXXXX (or +49 XXXX XXXXXXX for landlines)
function formatPhoneNumber(phone) {
    if (!phone) return null;

    // Remove all non-digit characters except leading +
    let cleaned = phone.replace(/[^\d+]/g, '');

    // If no country code, assume Swiss
    if (!cleaned.startsWith('+')) {
        // Remove leading 0 if present
        if (cleaned.startsWith('0')) {
            cleaned = cleaned.substring(1);
        }
        // Default to Swiss +41
        cleaned = '+41' + cleaned;
    }

    // Swiss numbers: +41 XX XXX XX XX
    if (cleaned.startsWith('+41')) {
        const digits = cleaned.substring(3);
        if (digits.length === 9) {
            return `+41 ${digits.substring(0, 2)} ${digits.substring(2, 5)} ${digits.substring(5, 7)} ${digits.substring(7, 9)}`;
        }
    }

    // German numbers: +49 XXX XXXXXXX or +49 XXXX XXXXXXX
    if (cleaned.startsWith('+49')) {
        const digits = cleaned.substring(3);
        // Remove leading 0 if present (common mistake)
        const cleanDigits = digits.startsWith('0') ? digits.substring(1) : digits;

        // Mobile numbers (15x, 16x, 17x) - 10 digits: +49 XXX XXXXXXX
        if (cleanDigits.match(/^1[567]/)) {
            if (cleanDigits.length >= 10) {
                return `+49 ${cleanDigits.substring(0, 3)} ${cleanDigits.substring(3, 10)}`;
            }
        }
        // Landline - format with area code
        if (cleanDigits.length >= 10) {
            return `+49 ${cleanDigits.substring(0, 4)} ${cleanDigits.substring(4)}`;
        }
    }

    // Return original if we couldn't format it
    return phone;
}

// Helper to get the current Aktuar's name from the database
// DEUTSCH: Holt den Namen des aktuellen Aktuars aus der Datenbank
async function getAktuarName() {
    try {
        const result = await pool.query(`
            SELECT vorname, nachname
            FROM members
            WHERE funktion ILIKE '%aktuar%' AND funktion NOT ILIKE '%vize%'
            LIMIT 1
        `);
        if (result.rows.length > 0) {
            return `${result.rows[0].vorname} ${result.rows[0].nachname}`;
        }
    } catch (err) {
        console.error('Failed to get Aktuar name:', err.message);
    }
    return 'Der Vorstand';
}

// Send notification email helper - sends to member AND aktuar
// DEUTSCH: Sendet eine Benachrichtigungs-E-Mail an das Mitglied (wenn E-Mail-Zustellung aktiv) und immer an den Aktuar.
// Optionale Push-Notification: wenn pushType angegeben, wird zusaetzlich ein FCM-Push verschickt
// (respektiert notification_preferences). pushTitle/pushBody sind Defaults aus templateName.
async function sendNotificationEmail(memberId, templateName, variables = {}, pushType = null, pushTitle = null, pushBody = null) {
    try {
        const DISPATCH_API = process.env.DISPATCH_API_URL || 'http://api-dispatch:3000';
        const AKTUAR_EMAIL = process.env.AKTUAR_EMAIL || 'aktuar@fwv-raura.ch';

        // Get member data
        const member = await pool.query('SELECT * FROM members WHERE id = $1', [memberId]);
        if (member.rows.length === 0) {
            console.log(`Member ${memberId} not found`);
            return;
        }

        const memberData = member.rows[0];

        // Get template by name
        const templateResult = await pool.query('SELECT * FROM dispatch_templates WHERE name = $1', [templateName]);
        if (templateResult.rows.length === 0) {
            console.warn(`Template '${templateName}' not found`);
            return;
        }

        const template = templateResult.rows[0];

        // Merge member data with custom variables
        const mergedVars = {
            anrede: memberData.anrede || '',
            vorname: memberData.vorname || '',
            nachname: memberData.nachname || '',
            ...variables
        };

        // Benachrichtigungen gehen in die taegliche Sammelmail (api-dispatch,
        // 18:00) - ausser der Willkommensmail: Die kommt einmal und sofort.
        const sammeln = !['Willkommen neues Mitglied', 'Aufnahmeantrag angenommen'].includes(templateName);

        // Send to member (if email enabled)
        if (memberData.email && memberData.zustellung_email) {
            await axios.post(`${DISPATCH_API}/email/send`, {
                to: memberData.versand_email || memberData.email,
                template_id: template.id,
                variables: mergedVars,
                member_id: memberId,
                sammeln
            });
            console.log(`Notification email '${templateName}' sent to member ${memberData.email}`);
        } else {
            console.log(`Skipping notification to member ${memberId} - no email or zustellung_email disabled`);
        }

        // Always send to Aktuar for record-keeping
        await axios.post(`${DISPATCH_API}/email/send`, {
            to: AKTUAR_EMAIL,
            template_id: template.id,
            variables: mergedVars,
            member_id: memberId,
            sammeln: true
        });
        console.log(`Notification email '${templateName}' sent to Aktuar ${AKTUAR_EMAIL}`);

        // Push-Notification ans Mitglied, wenn pushType gesetzt — Aktuar erhaelt nur E-Mail.
        if (pushType) {
            const title = pushTitle || templateName;
            const body = pushBody || (template.subject || templateName);
            await sendPushToMember(memberId, pushType, title, body,
                { template: templateName, ziel: vorlageZiel(templateName) });
        }
    } catch (error) {
        console.error(`Failed to send notification email:`, error.message);
    }
}

// Send farewell message to departing member based on delivery preferences
// DEUTSCH: Sendet eine Verabschiedungs-Nachricht an austretende Mitglieder (per E-Mail und/oder Brief via Pingen)
/** "Liebe" / "Lieber" je nach Anrede im Profil (Du-Form im Abschied). */
function anredeDu(m) {
    if (m?.anrede === 'Frau') return 'Liebe';
    if (m?.anrede === 'Herr') return 'Lieber';
    return 'Liebe/r';
}

/** Text des Abschiedsbriefs aus der E-Mail-Vorlage "Verabschiedung Mitglied":
 * Platzhalter eingesetzt, ohne die Grussformel (die setzt das Brief-Layout). */
function abschiedsBrief(vorlage, m, { eintrittsdatum, aktuarName }) {
    let text = (vorlage && vorlage.body) || 'Mit diesem Schreiben möchten wir uns herzlich für deine Mitgliedschaft beim Feuerwehrverein Raura Kaiseraugst bedanken.\n\nWir wünschen dir für deine Zukunft alles Gute.';
    text = text.split(/\n\s*Mit kameradschaftlichen Gr(ü|ue)ssen/)[0].trim();
    const werte = { anrede: m.anrede || '', anrede_du: anredeDu(m), vorname: m.vorname || '', nachname: m.nachname || '',
        eintrittsdatum, aktuar_name: aktuarName };
    for (const [k, v] of Object.entries(werte)) text = text.replace(new RegExp(`{{${k}}}`, 'g'), v);
    return { betreff: (vorlage && vorlage.subject) || 'Alles Gute und auf Wiedersehen',
        text: text.replace(/[ \t]+\n/g, '\n').replace(/^Liebe\/r\s+/, 'Liebe/r ') };
}

async function sendFarewellMessage(memberData) {
    try {
        const DISPATCH_API = process.env.DISPATCH_API_URL || 'http://api-dispatch:3000';

        // Get Aktuar info for signature (letters are sent in the name of the Vorstand/Aktuar)
        const aktuarResult = await pool.query(`
            SELECT vorname, nachname, strasse, plz, ort
            FROM members
            WHERE funktion ILIKE '%aktuar%' AND funktion NOT ILIKE '%vize%'
            LIMIT 1
        `);
        const aktuar = aktuarResult.rows[0] || {};
        const aktuarName = aktuar.vorname && aktuar.nachname
            ? `${aktuar.vorname} ${aktuar.nachname}`
            : 'Der Vorstand';

        // Format entry date
        const eintrittsdatum = memberData.eintrittsdatum
            ? new Date(memberData.eintrittsdatum).toLocaleDateString('de-CH')
            : 'unbekannt';

        // Determine formal address (Sie-Form for letters)
        const anredeFormal = memberData.anrede === 'Frau'
            ? 'Liebe Frau'
            : memberData.anrede === 'Herr'
                ? 'Lieber Herr'
                : 'Liebe/r';

        console.log(`Sending farewell message to ${memberData.vorname} ${memberData.nachname} (email: ${memberData.zustellung_email}, post: ${memberData.zustellung_post})`);

        // Send farewell EMAIL if preference is set
        if (memberData.zustellung_email && memberData.email) {
            try {
                // Get email template
                const emailTemplate = await pool.query(
                    "SELECT * FROM dispatch_templates WHERE name = 'Verabschiedung Mitglied' AND type = 'email'"
                );

                if (emailTemplate.rows.length > 0) {
                    const template = emailTemplate.rows[0];
                    await axios.post(`${DISPATCH_API}/email/send`, {
                        to: memberData.versand_email || memberData.email,
                        cc: 'vorstand@fwv-raura.ch',
                        template_id: template.id,
                        variables: {
                            anrede: memberData.anrede || '',
                            anrede_du: anredeDu(memberData),
                            vorname: memberData.vorname || '',
                            nachname: memberData.nachname || '',
                            eintrittsdatum: eintrittsdatum,
                            aktuar_name: aktuarName
                        }
                    });
                    console.log(`Farewell email sent to ${memberData.email} (CC: vorstand@fwv-raura.ch)`);
                } else {
                    console.warn('Farewell email template not found');
                }
            } catch (emailError) {
                console.error('Failed to send farewell email:', emailError.message);
            }
        }

        // Send farewell LETTER if preference is set. Ueber den Server-Brief von
        // api-dispatch (/dispatch/brief + /dispatch/send-post: Vereinslayout,
        // Fenster CH rechts / DE links). Vorher: eine Briefvorlage, die es auf
        // dem Server nie gab, und ein Aufruf von /pingen/send mit falschen
        // Feldern - Mitglieder mit Post-Wunsch bekamen nichts.
        if (memberData.zustellung_post && memberData.strasse && memberData.plz && memberData.ort) {
            try {
                const vorlage = await pool.query(
                    "SELECT subject, body FROM dispatch_templates WHERE name = 'Verabschiedung Mitglied' AND type = 'email'"
                );
                const brief = abschiedsBrief(vorlage.rows[0], memberData, { eintrittsdatum, aktuarName });
                const b = (await axios.post(`${DISPATCH_API}/dispatch/brief`, {
                    member_id: memberData.id, subject: brief.betreff, body: brief.text
                }, { timeout: 30000 })).data;
                await axios.post(`${DISPATCH_API}/dispatch/send-post`, {
                    html: b.html, recipient: b.recipient, member_id: memberData.id,
                    subject: b.subject, pdf_margin: b.pdf_margin
                }, { timeout: 60000 });
                console.log(`Farewell letter sent to ${memberData.vorname} ${memberData.nachname}`);
            } catch (letterError) {
                console.error('Failed to send farewell letter:', letterError.response?.data?.error || letterError.message);
            }
        }

        // If neither preference is set, log it
        if (!memberData.zustellung_email && !memberData.zustellung_post) {
            console.log(`No farewell message sent - member has no delivery preferences set`);
        }

    } catch (error) {
        console.error('Failed to send farewell message:', error.message);
        // Don't throw - we don't want farewell message failure to block deletion
    }
}

// Sync mitglieder@fwv-raura.ch alias with all zustellung emails
// DEUTSCH: Synchronisiert den Mailcow-Alias mitglieder@fwv-raura.ch mit allen Mitgliedern, die E-Mail-Zustellung aktiviert haben
async function syncMitgliederAlias() {
    try {
        const DISPATCH_API = process.env.DISPATCH_API_URL || 'http://fwv-api-dispatch:3000';
        const ALIAS_ADDRESS = 'mitglieder@fwv-raura.ch';

        // Get all zustellung emails
        const result = await pool.query(`
            SELECT COALESCE(versand_email, email) as email
            FROM members
            WHERE zustellung_email = true
            AND (email IS NOT NULL AND email != '')
            AND status NOT IN ('Ausgetreten', 'Verstorben')
            ORDER BY email
        `);
        const emails = result.rows.map(r => r.email).filter(e => e);

        if (emails.length === 0) {
            console.log('No emails with zustellung_email enabled for alias sync');
            return;
        }

        // Get existing aliases to find the mitglieder alias ID
        const aliasesResponse = await axios.get(`${DISPATCH_API}/mailcow/aliases`);
        const existingAlias = aliasesResponse.data.find(a => a.address === ALIAS_ADDRESS);

        if (existingAlias) {
            // Update existing alias
            await axios.put(`${DISPATCH_API}/mailcow/aliases/${existingAlias.id}`, {
                goto: emails.join(','),
                active: true
            });
            console.log(`Updated mitglieder alias with ${emails.length} recipients`);
        } else {
            // Create new alias
            await axios.post(`${DISPATCH_API}/mailcow/aliases`, {
                address: ALIAS_ADDRESS,
                goto: emails.join(','),
                active: true
            });
            console.log(`Created mitglieder alias with ${emails.length} recipients`);
        }
    } catch (error) {
        console.error('Failed to sync mitglieder alias:', error.message);
    }
}

// OAuth2 callback - exchange code for token
// DEUTSCH: Tauscht einen OAuth2 Authorization Code gegen ein Access Token (für Members, Vorstand oder Order)
app.post('/auth/callback', async (req, res) => {
    try {
        const { code, redirect_uri, client_type } = req.body;

        console.log('Auth callback request:', { redirect_uri, client_type, code_length: code?.length });

        if (!code) {
            return res.status(400).json({ error: 'No code provided' });
        }

        // Determine which OAuth2 credentials to use
        let clientId, clientSecret;

        if (client_type === 'vorstand') {
            clientId = process.env.AUTHENTIK_CLIENT_ID_VORSTAND;
            clientSecret = process.env.AUTHENTIK_CLIENT_SECRET_VORSTAND;
        } else if (client_type === 'order') {
            clientId = process.env.AUTHENTIK_CLIENT_ID_ORDER;
            clientSecret = process.env.AUTHENTIK_CLIENT_SECRET_ORDER;
        } else {
            // Default to members credentials
            clientId = process.env.AUTHENTIK_CLIENT_ID;
            clientSecret = process.env.AUTHENTIK_CLIENT_SECRET;
        }

        if (!clientId || !clientSecret) {
            console.error(`Missing OAuth2 credentials for client_type: ${client_type || 'members'}`);
            return res.status(500).json({ error: 'OAuth2 configuration error' });
        }

        // Exchange code for access token
        const tokenResponse = await fetch(`${process.env.AUTHENTIK_URL}/application/o/token/`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                code: code,
                redirect_uri: redirect_uri,
                client_id: clientId,
                client_secret: clientSecret
            })
        });

        if (!tokenResponse.ok) {
            const error = await tokenResponse.text();
            console.error('Token exchange failed:', error);
            return res.status(401).json({ error: 'Token exchange failed' });
        }

        const tokenData = await tokenResponse.json();

        res.json({
            access_token: tokenData.access_token,
            token_type: tokenData.token_type,
            expires_in: tokenData.expires_in,
            // Nur mit Scope offline_access (Mitglieder-Web): damit erneuert
            // der Browser still ueber /auth/refresh, statt alle 10 min zu
            // Authentik zu springen.
            ...(tokenData.refresh_token ? { refresh_token: tokenData.refresh_token } : {})
        });

    } catch (error) {
        console.error('OAuth callback error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Erneuern fuer das Mitglieder-Web (Client fwv-members, mein.html und die
// Mitglieder-App im Browser). Der Client ist vertraulich: Das Secret kennt
// nur dieser Server, darum laeuft das Erneuern hier und nicht im Browser.
// Nimmt dieselbe Form wie der Token-Endpunkt von Authentik an
// (grant_type=refresh_token, refresh_token=..., als Formular oder JSON) und
// antwortet wie dieser - so braucht die App keinen Sonderweg
// (OidcKonfiguration.website in flutter/fwv_core). Nur fuer fwv-members.
app.post('/auth/refresh', express.urlencoded({ extended: false }), async (req, res) => {
    try {
        const refreshToken = String(req.body?.refresh_token || '');
        if (!refreshToken) return res.status(400).json({ error: 'refresh_token fehlt' });
        // Anmeldung per QR-Code, Anmeldebon oder Passwort-Reset: eigenes
        // Erneuerungs-Token (src/mitglied-erneuerung.js), gleiche Antwort wie
        // Authentik - die Apps erneuern beides auf demselben Weg.
        if (mitgliedAnmeldung.istEigenes(refreshToken)) {
            const stand = await mitgliedAnmeldung.einloesen(refreshToken);
            if (!stand) {
                logWarn('AUTH-REFRESH abgelehnt (Mitglied)', {});
                return res.status(401).json({ error: 'refresh_token ungueltig oder abgelaufen' });
            }
            const { mitglied, quelle, qrTokenId } = stand;
            const name = `${mitglied.vorname || ''} ${mitglied.nachname || ''}`.trim();
            return res.json({
                access_token: await issueMemberJwt(mitglied.id, mitglied.email, name, mitglied.benutzername),
                token_type: 'Bearer',
                expires_in: MITGLIED_ZUGANG_SEKUNDEN,
                refresh_token: await mitgliedAnmeldung.ausstellen({ memberId: mitglied.id, quelle, qrTokenId })
            });
        }
        const clientId = process.env.AUTHENTIK_CLIENT_ID;
        const clientSecret = process.env.AUTHENTIK_CLIENT_SECRET;
        if (!clientId || !clientSecret) return res.status(500).json({ error: 'OAuth2 configuration error' });

        const antwort = await fetch(`${process.env.AUTHENTIK_URL}/application/o/token/`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'refresh_token',
                refresh_token: refreshToken,
                client_id: clientId,
                client_secret: clientSecret
            }),
            signal: AbortSignal.timeout(15000)
        });
        if (!antwort.ok) {
            // Abgelaufen oder schon eingeloest: Die App meldet dann neu an.
            logWarn('AUTH-REFRESH abgelehnt', { status: antwort.status });
            return res.status(401).json({ error: 'refresh_token ungueltig oder abgelaufen' });
        }
        const daten = await antwort.json();
        res.json({
            access_token: daten.access_token,
            token_type: daten.token_type,
            expires_in: daten.expires_in,
            ...(daten.refresh_token ? { refresh_token: daten.refresh_token } : {})
        });
    } catch (error) {
        console.error('POST /auth/refresh:', error.message);
        res.status(502).json({ error: 'Authentik nicht erreichbar' });
    }
});

// ============================================
// PUBLIC ROUTES
// DEUTSCH: Öffentlich zugängliche Endpunkte (ohne Authentifizierung)
// ============================================

// Get Vorstand members (public, for website display)
// DEUTSCH: Gibt die Vorstandsmitglieder mit offiziellen E-Mail-Adressen für die Website zurück
app.get('/vorstand', async (req, res) => {
    try {
        // Mapping from function to official email
        const funktionToEmail = {
            'präsident': 'praesident@fwv-raura.ch',
            'praesident': 'praesident@fwv-raura.ch',
            'aktuar': 'aktuar@fwv-raura.ch',
            'kassier': 'kassier@fwv-raura.ch',
            'materialwart': 'materialwart@fwv-raura.ch',
            'beisitzer': 'beisitzer@fwv-raura.ch'
        };

        // Query Vorstand members - don't filter by status since Vorstand can be Ehrenmitglied
        const result = await pool.query(`
            SELECT
                id, vorname, nachname, funktion, foto, email
            FROM members
            WHERE funktion IS NOT NULL
              AND funktion != ''
              AND funktion != '-'
              AND (
                  funktion ILIKE '%Präsident%' OR
                  funktion ILIKE '%Praesident%' OR
                  funktion ILIKE '%Aktuar%' OR
                  funktion ILIKE '%Kassier%' OR
                  funktion ILIKE '%Materialwart%' OR
                  funktion ILIKE '%Beisitzer%'
              )
            ORDER BY
                CASE
                    WHEN funktion ILIKE '%Präsident%' THEN 1
                    WHEN funktion ILIKE '%Praesident%' THEN 1
                    WHEN funktion ILIKE '%Aktuar%' THEN 2
                    WHEN funktion ILIKE '%Kassier%' THEN 3
                    WHEN funktion ILIKE '%Materialwart%' THEN 4
                    WHEN funktion ILIKE '%Beisitzer%' THEN 5
                    ELSE 10
                END,
                nachname
        `);

        // Vorstand function priority (only show primary Vorstand function publicly)
        const vorstandFunctions = ['präsident', 'praesident', 'aktuar', 'kassier', 'materialwart', 'beisitzer'];

        // Map personal emails to official fwv-raura.ch emails and extract primary Vorstand function
        const vorstandMembers = result.rows.map(m => {
            const funktionLower = m.funktion.toLowerCase();
            let officialEmail = m.email; // fallback to personal email
            let primaryFunction = m.funktion; // fallback to full function

            // Find the primary Vorstand function (first match in priority order)
            const funktionen = m.funktion.split(',').map(f => f.trim());
            for (const vf of vorstandFunctions) {
                const found = funktionen.find(f => f.toLowerCase().includes(vf));
                if (found) {
                    primaryFunction = found;
                    break;
                }
            }

            for (const [key, email] of Object.entries(funktionToEmail)) {
                if (funktionLower.includes(key)) {
                    officialEmail = email;
                    break;
                }
            }

            return {
                ...m,
                funktion: primaryFunction,
                email: officialEmail
            };
        });

        res.json(vorstandMembers);
    } catch (error) {
        console.error('GET /vorstand error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// Get members with functions (public, for website display)
// Excludes Vorstand members (Präsident, Aktuar, Kassier, Materialwart, Beisitzer)
// DEUTSCH: Gibt Mitglieder mit Funktionen zurück (ohne Vorstand), z.B. Webmaster, Fähnrich etc.
app.get('/funktionen', async (req, res) => {
    try {
        // Query members with functions, excluding Vorstand
        const result = await pool.query(`
            SELECT
                id, vorname, nachname, funktion, foto
            FROM members
            WHERE funktion IS NOT NULL
              AND funktion != ''
              AND funktion != '-'
              AND NOT (
                  funktion ILIKE '%Präsident%' OR
                  funktion ILIKE '%Praesident%' OR
                  funktion ILIKE '%Aktuar%' OR
                  funktion ILIKE '%Kassier%' OR
                  funktion ILIKE '%Materialwart%' OR
                  funktion ILIKE '%Beisitzer%'
              )
            ORDER BY
                funktion,
                nachname
        `);

        // Format the response
        const funktionMembers = result.rows.map(m => ({
            id: m.id,
            vorname: m.vorname,
            nachname: m.nachname,
            funktion: m.funktion,
            foto: m.foto
        }));

        res.json(funktionMembers);
    } catch (error) {
        console.error('GET /funktionen error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// MEMBERS ROUTES (protected)
// DEUTSCH: Geschützte Mitglieder-Endpunkte (erfordern Authentifizierung)
// ============================================

// Get all members (requires authentication)
// DEUTSCH: Alle Mitglieder abrufen, optional filterbar nach Status und Suchbegriff
/** Mitglied ohne Passwort-Hash - der geht nie ueber die API raus. */
function ohneGeheimes(m) {
    if (!m) return m;
    const { password_hash, ...rest } = m;
    return rest;
}

// Alle Mitglieder mit allen Angaben (IBAN, Geburtstag ...) nur fuer den
// Vorstand. Bis 14.10.2026 genuegte "angemeldet" - jedes Mitglied bekam die
// vollstaendigen Daten aller. Fuer Auswahllisten gibt es /members/directory.
app.get('/members', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { status, search, ids } = req.query;
        let query = 'SELECT * FROM members WHERE 1=1';
        const params = [];

        if (status) {
            params.push(status);
            query += ` AND status = $${params.length}`;
        } else if (!ids) {
            // Testkonten (z. B. die Pruefkonten fuer Play Store und App Store) gehoeren
            // nicht in die Mitgliederliste - nur wer ausdruecklich nach
            // "Testkonto" filtert, sieht sie. Wie /members/directory und die
            // Statistik (status IS DISTINCT FROM 'Testkonto').
            query += ` AND COALESCE(status, '') <> 'Testkonto'`;
        }

        if (search) {
            params.push(`%${search}%`);
            query += ` AND (vorname ILIKE $${params.length} OR nachname ILIKE $${params.length} OR email ILIKE $${params.length})`;
        }

        // DEUTSCH: Wenn 'ids' uebergeben ist (komma-separiert), nur diese Mitglieder zurueckgeben.
        // Kritisch fuer Bulk-Endpunkte, damit sie nicht an ALLE Mitglieder senden wenn nur bestimmte gemeint sind.
        if (ids) {
            const idList = ids.split(',').map(s => s.trim()).filter(Boolean);
            if (idList.length === 0) {
                return res.json([]);
            }
            params.push(idList);
            query += ` AND id = ANY($${params.length}::uuid[])`;
        }

        query += ' ORDER BY nachname, vorname';

        const result = await pool.query(query, params);
        res.json(result.rows.map(ohneGeheimes));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// IMPORTANT: These specific routes MUST come before /members/:id to avoid matching 'me' or 'stats' as an ID

// Get own member data (self-service)
// DEUTSCH: Gibt das eigene Mitgliederprofil zurück (Self-Service, basierend auf E-Mail im Token)
// Spesen (src/spesen.js): Mitglieder reichen ein, der Kassier zahlt aus.
// Vor /members/:id einhaengen, sonst faengt das /members/spesen ab.
const spesen = require('./spesen');
spesen.spesenSchema(pool).catch(e => console.error('[SPESEN] Schema:', e.message));
spesen.spesenRouten(app, {
    pool,
    express,
    mitgliedAuth: authenticateToken,
    vorstandAuth: [authenticateAny, requireRole('vorstand', 'admin')],
    mitgliedZurAnmeldung,
    mailSenden: (m) => axios.post(`${DISPATCH_API_BASE}/email/send`, m),
    log: (text, daten) => console.log('[SPESEN]', text, JSON.stringify(daten || {}))
});

// Offene Mitgliederbeitraege mit Einzahlungsschein (src/beitraege.js) fuer
// das Profil in der Mitglieder-App.
require('./beitraege').beitraegeRouten(app, {
    pool,
    mitgliedAuth: authenticateToken,
    mitgliedZurAnmeldung,
    log: (text, daten) => console.log('[BEITRAEGE]', text, JSON.stringify(daten || {}))
});

app.get('/members/me', authenticateToken, async (req, res) => {
    try {
        const gefunden = await mitgliedZurAnmeldung(req);
        if (!gefunden) {
            console.log('Mitglied nicht gefunden fuer', req.user?.email || req.user?.benutzername || req.user?.id);
            return res.status(404).json({ error: 'Member profile not found' });
        }
        const result = { rows: [gefunden] };

        console.log('Member found:', result.rows[0].vorname, result.rows[0].nachname);
        res.json(result.rows[0]);
    } catch (error) {
        console.error('/members/me error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ===========================================
// PDF EXPORTS
// DEUTSCH: PDF-Generierung für Mitgliederlisten (Telefonliste, Mitgliederliste, Adressliste)
// ===========================================

// Generate member phone list PDF (Vorstand only)
// DEUTSCH: Generiert eine Telefonliste als PDF mit allen Mitgliedern (nur Vorstand)
app.get('/members/pdf/telefonliste', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { status } = req.query;
        let query = `
            SELECT vorname, nachname, telefon, mobile, email, status, funktion
            FROM members
            WHERE 1=1
        `;
        const params = [];

        if (status) {
            params.push(status);
            query += ` AND status = $${params.length}`;
        }

        query += ' ORDER BY nachname, vorname';

        const result = await pool.query(query, params);
        const members = result.rows;

        // Fetch layout template settings
        const layoutData = await getLayoutTemplate();
        const layout = layoutData?.layoutSettings || defaultLayoutSettings;
        const orgName = layout.organisationName || defaultLayoutSettings.organisationName;

        // Create PDF
        const doc = new PDFDocument({
            size: 'A4',
            margin: layout.contentMarginLeft || 40,
            info: {
                Title: `Telefonliste ${orgName}`,
                Author: orgName
            }
        });

        // Set response headers
        const filename = `Telefonliste_FWV_${new Date().toISOString().split('T')[0]}.pdf`;
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        doc.pipe(res);

        const marginLeft = layout.contentMarginLeft || 40;
        const marginRight = layout.contentMarginRight || 40;
        const pageWidth = 595 - marginLeft - marginRight;

        // Parse primary color from hex
        const primaryColor = layout.primaryColor || '#cc0000';
        const hexToRgb = (hex) => {
            const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
            return result ? {
                r: parseInt(result[1], 16) / 255,
                g: parseInt(result[2], 16) / 255,
                b: parseInt(result[3], 16) / 255
            } : { r: 0.8, g: 0, b: 0 };
        };
        const rgb = hexToRgb(primaryColor);

        // Header with optional logo
        if (layoutData?.template?.content?.logo) {
            // If logo exists in template, it would be rendered here
            // For now, use text header with styling from template
        }

        doc.fillColor(primaryColor);
        doc.fontSize(18).font('Helvetica-Bold').text(orgName, { align: 'center' });
        doc.fillColor('black');
        doc.fontSize(14).font('Helvetica').text('Telefonliste', { align: 'center' });
        doc.fontSize(10).text(`Stand: ${new Date().toLocaleDateString('de-CH')}`, { align: 'center' });
        doc.moveDown(1.5);

        // Table settings
        const tableTop = doc.y;
        const colName = marginLeft;
        const colTelefon = marginLeft + 160;
        const colMobile = marginLeft + 280;
        const colStatus = marginLeft + 400;
        const rowHeight = 20;
        const tableFontSize = layout.tableFontSize || 9;

        // Draw header line with primary color
        doc.strokeColor(primaryColor);

        // Table header
        const headerFont = layout.tableHeaderBold !== false ? 'Helvetica-Bold' : 'Helvetica';
        doc.fontSize(10).font(headerFont);
        doc.text('Name', colName, tableTop);
        doc.text('Telefon', colTelefon, tableTop);
        doc.text('Mobile', colMobile, tableTop);
        doc.text('Status', colStatus, tableTop);

        // Draw header line
        doc.moveTo(colName, tableTop + 15).lineTo(555, tableTop + 15).stroke();
        doc.strokeColor('black');

        // Table rows
        doc.font('Helvetica').fontSize(tableFontSize);
        let y = tableTop + rowHeight;
        const footerY = 841 - (layout.footerHeight || 22) - 30;

        for (const member of members) {
            // Check if we need a new page (leave room for footer)
            if (y > footerY) {
                // Draw footer before new page
                doc.fontSize(7).fillColor('gray');
                doc.text(layout.footerText || defaultLayoutSettings.footerText, marginLeft, 841 - (layout.footerHeight || 22), {
                    width: pageWidth - 50,
                    align: 'left'
                });
                doc.text(`Seite ${doc.bufferedPageRange().count}`, 500, 841 - (layout.footerHeight || 22), { align: 'right' });

                doc.addPage();
                y = 50;
                doc.fillColor('black');

                // Repeat header on new page
                doc.fontSize(10).font(headerFont);
                doc.text('Name', colName, y);
                doc.text('Telefon', colTelefon, y);
                doc.text('Mobile', colMobile, y);
                doc.text('Status', colStatus, y);
                doc.strokeColor(primaryColor);
                doc.moveTo(colName, y + 15).lineTo(555, y + 15).stroke();
                doc.strokeColor('black');
                doc.font('Helvetica').fontSize(tableFontSize);
                y += rowHeight;
            }

            const name = `${member.nachname}, ${member.vorname}`;
            const telefon = member.telefon || '-';
            const mobile = member.mobile || '-';
            const statusText = member.funktion ? `${member.status} (${member.funktion})` : member.status || '-';

            doc.text(name, colName, y, { width: 155 });
            doc.text(telefon, colTelefon, y, { width: 115 });
            doc.text(mobile, colMobile, y, { width: 115 });
            doc.text(statusText, colStatus, y, { width: 115 });

            y += rowHeight;
        }

        // Footer with count
        doc.moveDown(2);
        doc.fontSize(9).font('Helvetica-Oblique');
        doc.text(`Total: ${members.length} Mitglieder`, { align: 'right' });

        // Final page footer
        doc.fontSize(7).fillColor('gray');
        doc.text(layout.footerText || defaultLayoutSettings.footerText, marginLeft, 841 - (layout.footerHeight || 22), {
            width: pageWidth - 50,
            align: 'left'
        });

        doc.end();

    } catch (error) {
        console.error('PDF generation error:', error);
        res.status(500).json({ error: 'PDF Generierung fehlgeschlagen' });
    }
});

// DEUTSCH: Mitglieder-Verzeichnis fuer App-Picker (z.B. AddRegistrationDialog).
// MUSS vor /members/:id stehen, sonst faengt der :id-Handler "directory" als
// Member-ID ab und schlaegt mit invalid-UUID-Fehler fehl.
app.get('/members/directory', authenticateToken, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, vorname, nachname, email, mobile, telefon, funktion
             FROM members
             WHERE COALESCE(status, '') NOT IN ('Ausgetreten', 'Austritt_beantragt', 'Testkonto')
               AND COALESCE(vorname, '') <> ''
               AND COALESCE(nachname, '') <> ''
             ORDER BY nachname, vorname`
        );
        res.json(result.rows);
    } catch (err) {
        console.error('GET /members/directory failed:', err);
        res.status(500).json({ error: err.message, code: err.code });
    }
});

// Get single member (MUST come after /members/me)
// DEUTSCH: Einzelnes Mitglied anhand der ID abrufen
app.get('/members/:id', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query('SELECT * FROM members WHERE id = $1', [id]);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Member not found' });
        }

        res.json(ohneGeheimes(result.rows[0]));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Create member (requires Vorstand role)
// DEUTSCH: Neues Mitglied erstellen, erstellt automatisch Authentik-Benutzer und synchronisiert Mailcow-Alias
app.post('/members', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const {
            anrede, vorname, nachname, geschlecht, geburtstag,
            strasse, adresszusatz, plz, ort,
            telefon, mobile, email, versand_email,
            status, funktion, eintrittsdatum,
            iban, zustellung_email, zustellung_post, bemerkungen,
            feuerwehr_zugehoerigkeit, foto, tshirt_groesse
        } = req.body;

        // Format phone numbers to international format
        const formattedTelefon = formatPhoneNumber(telefon);
        const formattedMobile = formatPhoneNumber(mobile);

        const result = await pool.query(`
            INSERT INTO members (
                anrede, vorname, nachname, geschlecht, geburtstag,
                strasse, adresszusatz, plz, ort,
                telefon, mobile, email, versand_email,
                status, funktion, eintrittsdatum,
                iban, zustellung_email, zustellung_post, bemerkungen,
                feuerwehr_zugehoerigkeit, foto, tshirt_groesse
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
            RETURNING *
        `, [
            anrede, vorname, nachname, geschlecht, geburtstag,
            strasse, adresszusatz, plz, ort,
            formattedTelefon, formattedMobile, email, versand_email,
            status || 'Aktivmitglied', funktion, eintrittsdatum || new Date(),
            iban, zustellung_email ?? true, zustellung_post ?? false, bemerkungen,
            feuerwehr_zugehoerigkeit, foto, tshirt_groesse
        ]);

        const newMember = result.rows[0];

        // Auto-create Authentik user if email is provided
        if (email) {
            const authentikResult = await createAuthentikUser({
                vorname,
                nachname,
                email
            });

            if (authentikResult) {
                // Update member with Authentik user ID
                await pool.query(`
                    UPDATE members
                    SET authentik_user_id = $1, authentik_synced_at = NOW()
                    WHERE id = $2
                `, [authentikResult.pk.toString(), newMember.id]);

                newMember.authentik_user_id = authentikResult.pk.toString();
                newMember.authentik_username = authentikResult.username;

                // Sync Authentik groups based on function
                if (funktion) {
                    syncMemberAuthentikGroups(authentikResult.pk.toString(), funktion)
                        .catch(err => console.error('Authentik group sync failed:', err));
                }

                // Create default notification preferences
                const notificationTypes = ['shift_reminder', 'event_update', 'newsletter', 'general'];
                for (const type of notificationTypes) {
                    await pool.query(`
                        INSERT INTO notification_preferences (member_id, notification_type, enabled)
                        VALUES ($1, $2, true)
                        ON CONFLICT (member_id, notification_type) DO NOTHING
                    `, [newMember.id, type]);
                }
            }
        }

        // Audit log
        await logAudit(pool, 'MEMBER_CREATE', null, req.user.email, getClientIp(req), {
            member_id: newMember.id,
            member_name: `${vorname} ${nachname}`,
            authentik_synced: !!newMember.authentik_user_id
        });

        res.status(201).json(newMember);

        // Sync mitglieder alias in background (don't await to not delay response)
        if (zustellung_email && email) {
            syncMitgliederAlias();
        }
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// IMPORTANT: PUT /members/me MUST come before /members/:id to avoid matching 'me' as an ID
// Update own member data (limited fields) - Self-service
// DEUTSCH: Eigenes Profil aktualisieren (nur erlaubte Felder: Adresse, Telefon, IBAN etc.), sendet Benachrichtigung bei Änderungen
app.put('/members/me', authenticateToken, async (req, res) => {
    try {
        // Format phone numbers before processing. Fehlt ein Feld im Body,
        // bleibt es undefined (= unveraendert) - formatPhoneNumber machte
        // daraus null und loeschte die Nummer (z.B. wenn die Spesen-Seite nur
        // die IBAN speichert).
        const telefon = req.body.telefon === undefined ? undefined : formatPhoneNumber(req.body.telefon);
        const mobile = req.body.mobile === undefined ? undefined : formatPhoneNumber(req.body.mobile);
        const { email, versand_email, strasse, adresszusatz, plz, ort, iban, bemerkungen,
                vorname, nachname, geburtstag, anrede } = req.body;

        console.log('PUT /members/me called for user:', req.user?.email);

        // Get current member data to track changes
        const _m = await mitgliedZurAnmeldung(req);
        // Ueber die zentrale Aufloesung: Mitglieder ohne E-Mail
        // werden ueber ihre Kennung oder den Benutzernamen gefunden.
        const currentResult = { rows: _m ? [_m] : [] };

        if (currentResult.rows.length === 0) {
            return res.status(404).json({ error: 'Member profile not found' });
        }

        const currentMember = currentResult.rows[0];
        const memberId = currentMember.id;

        // Track which fields changed with old and new values
        const changedFields = [];
        const fieldLabels = {
            anrede: 'Anrede',
            vorname: 'Vorname',
            nachname: 'Nachname',
            geburtstag: 'Geburtstag',
            telefon: 'Telefon',
            mobile: 'Mobile',
            email: 'E-Mail',
            versand_email: 'Versand E-Mail',
            strasse: 'Strasse',
            adresszusatz: 'Adresszusatz',
            plz: 'PLZ',
            ort: 'Ort',
            iban: 'IBAN',
            bemerkungen: 'Bemerkungen'
        };

        const updates = { anrede, vorname, nachname, geburtstag, telefon, mobile, email, versand_email, strasse, adresszusatz, plz, ort, iban, bemerkungen };
        for (const [field, value] of Object.entries(updates)) {
            if (value !== undefined && value !== currentMember[field]) {
                const oldValue = currentMember[field] || '(leer)';
                const newValue = value || '(leer)';
                changedFields.push({
                    label: fieldLabels[field] || field,
                    oldValue,
                    newValue
                });
            }
        }

        // DEUTSCH: Felder direkt setzen (kein COALESCE), damit der User Felder aktiv
        // loeschen kann. Der Update-Body kommt von der Members-App, die alle Felder
        // immer mitsendet (Gson serializeNulls). Falls ein Feld undefined ist (Body
        // explizit ohne diese Property), bleibt es dank der || currentMember[field]-
        // Brueckung erhalten.
        const v = (val, fallback) => (val === undefined ? fallback : val);
        const result = await pool.query(`
            UPDATE members SET
                telefon = $1,
                mobile = $2,
                email = $3,
                versand_email = $4,
                strasse = $5,
                adresszusatz = $6,
                plz = $7,
                ort = $8,
                iban = $9,
                bemerkungen = $10,
                vorname = $11,
                nachname = $12,
                geburtstag = $13,
                anrede = $14,
                updated_at = NOW()
            WHERE id = $15
            RETURNING *
        `, [
            v(telefon, currentMember.telefon),
            v(mobile, currentMember.mobile),
            v(email, currentMember.email),
            v(versand_email, currentMember.versand_email),
            v(strasse, currentMember.strasse),
            v(adresszusatz, currentMember.adresszusatz),
            v(plz, currentMember.plz),
            v(ort, currentMember.ort),
            v(iban, currentMember.iban),
            v(bemerkungen, currentMember.bemerkungen),
            v(vorname, currentMember.vorname),
            v(nachname, currentMember.nachname),
            v(geburtstag, currentMember.geburtstag),
            v(anrede, currentMember.anrede),
            memberId
        ]);

        console.log('Profile updated successfully for:', req.user.email);

        // Aenderungen sofort an Authentik pushen — sonst ueberschreibt der periodische
        // Authentik->Members-Sync die frischen Werte mit den alten aus Authentik.
        const updatedMember = result.rows[0];
        if (updatedMember.authentik_user_id) {
            syncMemberToAuthentik(updatedMember.authentik_user_id, updatedMember)
                .catch(err => console.error('Authentik sync after self-update failed:', err.message));
        }

        // Send notification email if fields changed
        if (changedFields.length > 0) {
            const changedFieldsList = changedFields.map(f =>
                `- ${f.label}: ${f.oldValue} → ${f.newValue}`
            ).join('\n');
            // Push-Body zeigt die geaenderten Felder mit Werten — Android BigTextStyle macht's umbrechen-bar
            const pushBody = changedFields
                .map(f => `${f.label}: ${f.oldValue || '–'} → ${f.newValue || '–'}`)
                .join('\n');
            sendNotificationEmail(memberId, 'Datenänderung bestätigt', {
                changed_fields: changedFieldsList
            }, 'general', 'Datenänderung bestätigt', pushBody
            ).catch(err => console.error('Email notification failed:', err));

            // Audit log mit Old/New Werten — Vorstand-Frontend kann das im Audit-Log anzeigen
            const clientIp = getClientIp(req);
            logAudit(pool, 'member_self_update', memberId, req.user.email, clientIp, {
                updated_fields: changedFields.map(f => f.label),
                changes: changedFields.map(f => ({
                    field: f.label,
                    old_value: f.oldValue,
                    new_value: f.newValue
                }))
            });
        }

        res.json(result.rows[0]);
    } catch (error) {
        console.error('PUT /members/me error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// DEUTSCH: Mitglieder-Verzeichnis fuer den Adressbuch-Sync der Mitglieder-App.
// Liefert Name, Telefonnummern, E-Mail und Funktion aller aktiven Mitglieder
// (ohne ausgetretene und ohne anstehende Austritts-Antraege).
// DEUTSCH: Austritt aus dem Verein beantragen (self-service in der Mitglieder-App).
// Loescht NICHT sofort — setzt nur Status auf 'Austritt_beantragt' und benachrichtigt
// den Vorstand per E-Mail. Vorstand entscheidet ueber tatsaechlichen Austritt gemaess Statuten.
app.post('/members/me/austritt', authenticateToken, async (req, res) => {
    try {
        const { reason, austrittsdatum } = req.body || {};
        // Wie alle /members/me-Routen ueber mitgliedZurAnmeldung: nur ueber
        // die E-Mail gesucht, bekamen Mitglieder ohne E-Mail hier ein 404.
        const member = await mitgliedZurAnmeldung(req);
        if (!member) {
            return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        }

        if (member.status === 'Austritt_beantragt' || member.status === 'Ausgetreten') {
            return res.status(409).json({ error: 'Austritt wurde bereits beantragt oder ist erfolgt.' });
        }

        await pool.query(
            `UPDATE members
             SET status = 'Austritt_beantragt',
                 bemerkungen = COALESCE(bemerkungen, '') ||
                     E'\n[' || TO_CHAR(NOW(), 'DD.MM.YYYY') || '] Austritt beantragt via App' ||
                     CASE WHEN $1::text IS NOT NULL THEN ': ' || $1 ELSE '' END ||
                     CASE WHEN $2::text IS NOT NULL THEN ' (Wunsch-Datum: ' || $2 || ')' ELSE '' END,
                 updated_at = NOW()
             WHERE id = $3`,
            [reason || null, austrittsdatum || null, member.id]
        );

        // Audit-Log
        await logAudit(pool, 'member_austritt_request', member.id, req.user.email, getClientIp(req), {
            reason: reason || null, austrittsdatum: austrittsdatum || null
        });

        // Push an den Vorstand (src/vorstand-melder.js) - wartet nicht.
        vorstandMeldung.melden('austritt', {
            id: member.id, name: `${member.vorname || ''} ${member.nachname || ''}`.trim(), datum: austrittsdatum
        }, { ausloeser: member.id });

        // E-Mail an Vorstand
        try {
            await axios.post(`${process.env.DISPATCH_API_URL || 'http://api-dispatch:3000'}/email/send`, {
                to: 'vorstand@fwv-raura.ch',
                sammeln: true,
                subject: `Austritts-Antrag: ${member.vorname} ${member.nachname}`,
                body: `Hallo Vorstand

${member.vorname} ${member.nachname} (${member.email}) hat über die Mitglieder-App einen Austritt aus dem Verein beantragt.

${austrittsdatum ? `Wunsch-Austrittsdatum: ${austrittsdatum}\n` : ''}${reason ? `Begruendung:\n${reason}\n` : ''}
Der Mitglieder-Status wurde auf "Austritt_beantragt" gesetzt. Bitte den Austritt gemaess Statuten bearbeiten und das Mitglied entsprechend benachrichtigen.

Vorstand-Portal: https://fwv-raura.ch/vorstand.html

Freundliche Gruesse
FWV Raura System`
            }, { headers: { 'x-api-key': process.env.API_KEY || '' } });
        } catch (emailErr) {
            console.error('Austritts-Benachrichtigung fehlgeschlagen:', emailErr.message);
        }

        // Bestaetigung an das Mitglied
        try {
            await axios.post(`${process.env.DISPATCH_API_URL || 'http://api-dispatch:3000'}/email/send`, {
                to: member.email,
                subject: 'Austritts-Antrag erhalten',
                body: `Hallo ${member.vorname}

Wir haben deinen Austritts-Antrag erhalten. Der Vorstand wird ihn gemaess unseren Statuten bearbeiten und sich bei dir melden.

${austrittsdatum ? `Du hast als Wunsch-Datum den ${austrittsdatum} angegeben.\n` : ''}
Solange dein Austritt noch nicht offiziell beschlossen ist, kannst du dich weiterhin in der App und im Mitgliederbereich einloggen.

Bei Fragen wende dich an vorstand@fwv-raura.ch.

Freundliche Gruesse
Feuerwehrverein Raura`
            }, { headers: { 'x-api-key': process.env.API_KEY || '' } });
        } catch (_) {}

        res.json({ success: true, message: 'Austritts-Antrag wurde an den Vorstand gesendet.' });
    } catch (error) {
        console.error('POST /members/me/austritt error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// Upload own photo (self-service)
// DEUTSCH: Eigenes Profilfoto hochladen (ersetzt vorheriges Foto)
app.post('/members/me/photo', authenticateToken, upload.single('photo'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No photo uploaded' });
        }

        // Get member ID from email
        const _m = await mitgliedZurAnmeldung(req);
        // Ueber die zentrale Aufloesung: Mitglieder ohne E-Mail
        // werden ueber ihre Kennung oder den Benutzernamen gefunden.
        const memberResult = { rows: _m ? [_m] : [] };

        if (memberResult.rows.length === 0) {
            fs.unlinkSync(req.file.path);
            return res.status(404).json({ error: 'Member profile not found' });
        }

        const memberId = memberResult.rows[0].id;
        const oldPhoto = memberResult.rows[0].foto;

        // Build the photo URL
        const photoUrl = `/uploads/${req.file.filename}`;

        // Update member with new photo URL
        await pool.query(`
            UPDATE members SET foto = $1, updated_at = NOW()
            WHERE id = $2
        `, [photoUrl, memberId]);

        // Delete old photo file if it exists
        if (oldPhoto && oldPhoto.startsWith('/uploads/')) {
            const oldPath = '/app' + oldPhoto;
            if (fs.existsSync(oldPath)) {
                fs.unlinkSync(oldPath);
            }
        }

        res.json({
            success: true,
            photo_url: photoUrl
        });
    } catch (error) {
        if (req.file) {
            try { fs.unlinkSync(req.file.path); } catch (e) { /* ignore */ }
        }
        res.status(500).json({ error: error.message });
    }
});

// Delete own photo (self-service)
// DEUTSCH: Eigenes Profilfoto löschen
app.delete('/members/me/photo', authenticateToken, async (req, res) => {
    try {
        // Get member
        const _m = await mitgliedZurAnmeldung(req);
        // Ueber die zentrale Aufloesung: Mitglieder ohne E-Mail
        // werden ueber ihre Kennung oder den Benutzernamen gefunden.
        const memberResult = { rows: _m ? [_m] : [] };

        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Member profile not found' });
        }

        const memberId = memberResult.rows[0].id;
        const currentPhoto = memberResult.rows[0].foto;

        // Update member to remove photo
        await pool.query(`
            UPDATE members SET foto = NULL, updated_at = NOW()
            WHERE id = $1
        `, [memberId]);

        // Delete photo file if it exists
        if (currentPhoto && currentPhoto.startsWith('/uploads/')) {
            const photoPath = '/app' + currentPhoto;
            if (fs.existsSync(photoPath)) {
                fs.unlinkSync(photoPath);
            }
        }

        res.json({ success: true, message: 'Photo deleted' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Update member by ID (requires Vorstand role) - MUST come after /members/me
// DEUTSCH: Mitglied aktualisieren (nur Vorstand/Admin). Synchronisiert Authentik-Profil und -Gruppen, sendet Änderungs-E-Mail.
// Spalten, die PUT /members/:id aendern darf (siehe dort).
const MITGLIED_BEARBEITBAR = new Set([
    'anrede', 'vorname', 'nachname', 'geschlecht', 'geburtstag',
    'strasse', 'adresszusatz', 'plz', 'ort', 'telefon', 'mobile', 'email', 'versand_email',
    'status', 'funktion', 'eintrittsdatum', 'austrittsdatum', 'iban',
    'zustellung_email', 'zustellung_post', 'bemerkungen', 'feuerwehr_zugehoerigkeit',
    'tshirt_groesse'
]);

app.put('/members/:id', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { id } = req.params;
        // Nur bearbeitbare Stammdaten. Die Schluessel landen als Spaltennamen
        // im SQL - ungeprueft waere das eine Einschleusung, und ueber diesen
        // Weg duerfen password_hash, authentik_user_id, id usw. nie gesetzt
        // werden. Unbekanntes wird verworfen (das Web schickt teils das ganze
        // Objekt mit).
        const updates = Object.fromEntries(
            Object.entries(req.body || {}).filter(([k]) => MITGLIED_BEARBEITBAR.has(k))
        );

        // Format phone numbers if provided
        if (updates.telefon !== undefined) {
            updates.telefon = formatPhoneNumber(updates.telefon);
        }
        if (updates.mobile !== undefined) {
            updates.mobile = formatPhoneNumber(updates.mobile);
        }

        // Build dynamic update query
        const fields = Object.keys(updates);
        const values = Object.values(updates);

        if (fields.length === 0) {
            return res.status(400).json({ error: 'No fields to update' });
        }

        // Get old values for comparison and audit log
        const oldResult = await pool.query('SELECT * FROM members WHERE id = $1', [id]);
        const oldMember = oldResult.rows[0] || {};

        const setClause = fields.map((f, i) => `${f} = $${i + 1}`).join(', ');
        values.push(id);

        const result = await pool.query(`
            UPDATE members SET ${setClause}, updated_at = NOW()
            WHERE id = $${values.length}
            RETURNING *
        `, values);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Member not found' });
        }

        // Audit log
        const memberName = oldResult.rows.length > 0
            ? `${oldResult.rows[0].vorname} ${oldResult.rows[0].nachname}`
            : 'Unknown';
        await logAudit(pool, 'MEMBER_UPDATE', null, req.user.email, getClientIp(req), {
            member_id: id,
            member_name: memberName,
            updated_fields: fields
        });

        // Login (Authentik) nachträglich provisionieren, wenn ein Mitglied JETZT auf
        // "Aktivmitglied" gesetzt wird (z.B. "Aufnahme pendent" -> aktiv an der GV) und
        // noch keinen Login hat. So bekommen wartende Aufnahmen erst nach der GV Zugang.
        const updatedRow = result.rows[0];
        // DEUTSCH: Login anlegen, sobald ein Mitglied eine Adresse hat und noch
        // keines besitzt — unabhaengig davon, ob gerade der Status wechselt.
        //
        // Vorher hing das ausschliesslich am Uebergang auf "Aktivmitglied".
        // Wer bereits aktiv war, als diese Automatik entstand, ging deshalb
        // leer aus; Ehrenmitglieder ebenso, weil sie diesen Uebergang nie
        // durchlaufen — so hatte der Praesident jahrelang keinen Zugang.
        // Wer noch auf die Aufnahme wartet, bekommt weiterhin keinen.
        const OHNE_ZUGANG = ['Aufnahme pendent', 'Ausgetreten', 'Verstorben'];
        if (!oldMember.authentik_user_id &&
            updatedRow.email &&
            !OHNE_ZUGANG.includes(updatedRow.status)) {
            try {
                const ak = await createAuthentikUser({
                    vorname: updatedRow.vorname,
                    nachname: updatedRow.nachname,
                    email: updatedRow.email
                });
                if (ak) {
                    await pool.query(
                        'UPDATE members SET authentik_user_id = $1, authentik_synced_at = NOW() WHERE id = $2',
                        [ak.pk.toString(), id]
                    );
                    for (const type of ['shift_reminder', 'event_update', 'newsletter', 'general']) {
                        await pool.query(
                            `INSERT INTO notification_preferences (member_id, notification_type, enabled)
                             VALUES ($1, $2, true) ON CONFLICT (member_id, notification_type) DO NOTHING`,
                            [id, type]
                        );
                    }
                    const passwortLink = await getAuthentikRecoveryLink(ak.pk);
                    const today = new Date().toLocaleDateString('de-CH');

                    // DEUTSCH: Die Willkommens-Mail nur bei einer echten Aufnahme.
                    //
                    // Seit der Zugang auch nachtraeglich entsteht, wuerde sie sonst
                    // an langjaehrige Mitglieder gehen, die bloss bisher keinen
                    // Login hatten — mit "Deine Mitgliedschaft wurde bestaetigt"
                    // an jemanden, der seit zwanzig Jahren dabei ist.
                    const istAufnahme = updates.status === 'Aktivmitglied' &&
                                        oldMember.status !== 'Aktivmitglied';
                    if (!istAufnahme) {
                        console.log(`[AUTHENTIK] Zugang nachtraeglich angelegt fuer ` +
                            `${updatedRow.vorname} ${updatedRow.nachname} — keine ` +
                            `Willkommens-Mail, Passwort-Link: ${passwortLink ? 'erzeugt' : 'fehlt'}`);
                    }
                    if (istAufnahme) getAktuarName().then(aktuarName => {
                        sendNotificationEmail(id, 'Willkommen neues Mitglied', {
                            mitgliedsnummer: id.substring(0, 8),
                            status: 'Aktivmitglied',
                            eintrittsdatum: today,
                            aktuar_name: aktuarName,
                            email: updatedRow.email || '',
                            passwort_link: passwortLink || ''
                        }, 'general', 'Willkommen beim FWV Raura!',
                           'Deine Mitgliedschaft wurde bestaetigt.'
                        ).catch(err => console.error('Welcome email failed:', err));
                    }).catch(err => console.error('getAktuarName failed:', err));
                }
            } catch (e) {
                console.error('Authentik-Provisionierung bei Statuswechsel fehlgeschlagen:', e.message);
            }
        }

        // Send notification email to member - only show actually changed fields
        const fieldLabels = {
            vorname: 'Vorname',
            nachname: 'Nachname',
            email: 'E-Mail',
            versand_email: 'Versand E-Mail',
            telefon: 'Telefon',
            mobile: 'Mobile',
            strasse: 'Strasse',
            adresszusatz: 'Adresszusatz',
            plz: 'PLZ',
            ort: 'Ort',
            geburtstag: 'Geburtstag',
            eintrittsdatum: 'Eintrittsdatum',
            funktion: 'Funktion',
            status: 'Status',
            iban: 'IBAN',
            bemerkungen: 'Bemerkungen',
            zustellung_post: 'Zustellung Post',
            zustellung_email: 'Zustellung E-Mail'
        };

        // Filter to only fields that actually changed
        const actuallyChangedFields = fields.filter(f => {
            const oldVal = oldMember[f];
            const newVal = updates[f];
            // Compare as strings to handle null/undefined/empty consistently
            const oldStr = oldVal === null || oldVal === undefined ? '' : String(oldVal);
            const newStr = newVal === null || newVal === undefined ? '' : String(newVal);
            return oldStr !== newStr;
        });

        if (actuallyChangedFields.length > 0) {
            const changedFieldsList = actuallyChangedFields.map(f => {
                const label = fieldLabels[f] || f;
                const oldVal = oldMember[f] || '(leer)';
                const newVal = updates[f] || '(leer)';
                return `- ${label}: ${oldVal} → ${newVal}`;
            }).join('\n');
            const pushBody = actuallyChangedFields.map(f => {
                const label = fieldLabels[f] || f;
                const oldVal = oldMember[f] || '–';
                const newVal = updates[f] || '–';
                return `${label}: ${oldVal} → ${newVal}`;
            }).join('\n');

            sendNotificationEmail(id, 'Datenänderung bestätigt', {
                changed_fields: changedFieldsList
            }, 'general', 'Datenänderung durch Vorstand', pushBody
            ).catch(err => console.error('Email notification failed:', err));
        }

        res.json(result.rows[0]);

        // Sync mitglieder alias if zustellung_email or email changed
        if (fields.includes('zustellung_email') || fields.includes('email') || fields.includes('versand_email')) {
            syncMitgliederAlias();
        }

        // Sync Authentik groups if funktion changed
        if (fields.includes('funktion') && result.rows[0].authentik_user_id) {
            syncMemberAuthentikGroups(result.rows[0].authentik_user_id, result.rows[0].funktion)
                .catch(err => console.error('Authentik group sync failed:', err));
            syncVorstandToVaultwarden(pool)
                .catch(err => console.error('Vaultwarden sync failed:', err));
        }

        // Sync profile to Authentik if relevant fields changed
        const profileFields = ['vorname', 'nachname', 'email', 'telefon', 'mobile', 'strasse', 'plz', 'ort', 'geburtstag'];
        const hasProfileChanges = fields.some(f => profileFields.includes(f));
        if (hasProfileChanges && result.rows[0].authentik_user_id) {
            syncMemberToAuthentik(result.rows[0].authentik_user_id, result.rows[0])
                .catch(err => console.error('Authentik profile sync failed:', err));
        }
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Request member deletion (requires Vorstand role) - sends confirmation emails to Aktuar and Kassier
// DEUTSCH: Startet den Löschprozess für ein Mitglied. Erfordert Bestätigung durch Aktuar UND Kassier per E-Mail-Link.
app.delete('/members/:id', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body || {};

        // Get member info
        const memberResult = await pool.query('SELECT vorname, nachname, email FROM members WHERE id = $1', [id]);
        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Member not found' });
        }
        const member = memberResult.rows[0];
        const memberName = `${member.vorname} ${member.nachname}`;

        // Check for existing pending request
        const existingRequest = await pool.query(
            'SELECT id FROM member_deletion_requests WHERE member_id = $1 AND status = $2',
            [id, 'pending']
        );
        if (existingRequest.rows.length > 0) {
            return res.status(400).json({ error: 'Eine Löschanfrage für dieses Mitglied ist bereits ausstehend' });
        }

        // Create deletion request
        const requestResult = await pool.query(`
            INSERT INTO member_deletion_requests (member_id, requested_by, reason)
            VALUES ($1, $2, $3)
            RETURNING id, aktuar_token, kassier_token
        `, [id, req.user.email, reason || null]);

        const request = requestResult.rows[0];
        const DISPATCH_API = process.env.DISPATCH_API_URL || 'http://api-dispatch:3000';
        const API_BASE_URL = process.env.API_BASE_URL || 'https://api.fwv-raura.ch';

        // Get Aktuar and Kassier emails from database
        const aktuarResult = await pool.query(
            "SELECT vorname, email FROM members WHERE funktion ILIKE '%Aktuar%' LIMIT 1"
        );
        const kassierResult = await pool.query(
            "SELECT vorname, email FROM members WHERE funktion ILIKE '%Kassier%' LIMIT 1"
        );

        if (aktuarResult.rows.length === 0 || kassierResult.rows.length === 0) {
            // Rollback the request if we can't find Aktuar or Kassier
            await pool.query('DELETE FROM member_deletion_requests WHERE id = $1', [request.id]);
            return res.status(500).json({
                error: 'Aktuar oder Kassier nicht gefunden. Bitte stellen Sie sicher, dass beide Funktionen in der Mitgliederliste zugewiesen sind.'
            });
        }

        const aktuar = aktuarResult.rows[0];
        const kassier = kassierResult.rows[0];

        // Send confirmation email to Aktuar
        const aktuarConfirmUrl = `${API_BASE_URL}/members/deletion-confirm/${request.aktuar_token}`;
        await axios.post(`${DISPATCH_API}/email/send`, {
            to: aktuar.email,
            subject: `Bestätigung Mitglieder-Löschung: ${memberName}`,
            body: `Hallo ${aktuar.vorname},\n\n${req.user.email} möchte das Mitglied "${memberName}" (${member.email}) löschen.\n\n${reason ? `Grund: ${reason}\n\n` : ''}Bitte bestätige diese Löschung durch Klick auf folgenden Link:\n${aktuarConfirmUrl}\n\nDie Löschung wird erst durchgeführt wenn sowohl Aktuar als auch Kassier bestätigt haben.\n\nDieser Link ist 7 Tage gültig.\n\nFeuerwehrverein Raura`
        });

        // Send confirmation email to Kassier
        const kassierConfirmUrl = `${API_BASE_URL}/members/deletion-confirm/${request.kassier_token}`;
        await axios.post(`${DISPATCH_API}/email/send`, {
            to: kassier.email,
            subject: `Bestätigung Mitglieder-Löschung: ${memberName}`,
            body: `Hallo ${kassier.vorname},\n\n${req.user.email} möchte das Mitglied "${memberName}" (${member.email}) löschen.\n\n${reason ? `Grund: ${reason}\n\n` : ''}Bitte bestätige diese Löschung durch Klick auf folgenden Link:\n${kassierConfirmUrl}\n\nDie Löschung wird erst durchgeführt wenn sowohl Aktuar als auch Kassier bestätigt haben.\n\nDieser Link ist 7 Tage gültig.\n\nFeuerwehrverein Raura`
        });

        // Audit log
        await logAudit(pool, 'MEMBER_DELETE_REQUESTED', null, req.user.email, getClientIp(req), {
            member_id: id,
            member_name: memberName,
            request_id: request.id
        });

        // Push an den Vorstand, ohne die Person, die die Loeschung anstoesst
        // (src/vorstand-melder.js) - wartet nicht.
        mitgliedZurAnmeldung(req).catch(() => null).then((wer) => vorstandMeldung.melden('loeschung', {
            id, name: memberName,
            von: wer ? `${wer.vorname || ''} ${wer.nachname || ''}`.trim() : req.user.email
        }, { ausloeser: wer ? wer.id : null }));

        res.json({
            message: 'Löschanfrage erstellt. Aktuar und Kassier wurden per Email benachrichtigt.',
            request_id: request.id,
            requires_confirmation: ['aktuar', 'kassier']
        });
    } catch (error) {
        console.error('Delete request error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Confirm member deletion (via email link)
// DEUTSCH: Bestätigt eine Löschanfrage per Token-Link (Aktuar oder Kassier). Wenn beide bestätigt haben, wird das Mitglied gelöscht.
app.get('/members/deletion-confirm/:token', async (req, res) => {
    try {
        const { token } = req.params;

        // Find the request by token
        const requestResult = await pool.query(`
            SELECT dr.*, m.vorname, m.nachname, m.email as member_email, m.authentik_user_id
            FROM member_deletion_requests dr
            JOIN members m ON m.id = dr.member_id
            WHERE (dr.aktuar_token = $1 OR dr.kassier_token = $1)
            AND dr.status = 'pending'
            AND dr.expires_at > NOW()
        `, [token]);

        // Helper function for styled HTML pages (matching FWV website design)
        const renderPage = (title, content, type = 'info') => {
            const colors = {
                success: { bg: '#dcfce7', border: '#22c55e', icon: '✓' },
                warning: { bg: '#fef3c7', border: '#f59e0b', icon: '⏳' },
                error: { bg: '#fee2e2', border: '#ef4444', icon: '✗' },
                info: { bg: '#dbeafe', border: '#3b82f6', icon: 'ℹ' }
            };
            const c = colors[type] || colors.info;
            return `<!DOCTYPE html>
<html lang="de">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${title} - FWV Raura</title>
    <link rel="icon" type="image/png" href="https://fwv-raura.ch/images/favicon.png">
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f3f4f6; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
        .card { background: white; border-radius: 12px; box-shadow: 0 10px 25px rgba(0,0,0,0.1); max-width: 500px; width: 100%; overflow: hidden; }
        .header { background: linear-gradient(135deg, #b91c1c 0%, #991b1b 100%); color: white; padding: 28px 24px; text-align: center; }
        .header h1 { font-size: 20px; font-weight: 600; margin-top: 8px; }
        .header .logo { width: 56px; height: 56px; background: white; border-radius: 50%; padding: 6px; margin: 0 auto; box-shadow: 0 2px 8px rgba(0,0,0,0.2); }
        .header .logo img { width: 100%; height: 100%; object-fit: contain; }
        .content { padding: 24px; }
        .alert { background: ${c.bg}; border-left: 4px solid ${c.border}; padding: 16px; border-radius: 8px; margin-bottom: 20px; display: flex; align-items: flex-start; gap: 12px; }
        .alert-icon { font-size: 24px; line-height: 1; }
        .alert-text h2 { font-size: 16px; font-weight: 600; margin-bottom: 4px; color: #1f2937; }
        .alert-text p { font-size: 14px; color: #4b5563; line-height: 1.5; }
        .status-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 20px; }
        .status-item { background: #f9fafb; border-radius: 8px; padding: 16px; text-align: center; border: 1px solid #e5e7eb; }
        .status-item.confirmed { background: #dcfce7; border-color: #86efac; }
        .status-item.pending { background: #fef3c7; border-color: #fcd34d; }
        .status-label { font-size: 12px; color: #6b7280; text-transform: uppercase; letter-spacing: 0.5px; font-weight: 500; }
        .status-value { font-size: 18px; font-weight: 600; margin-top: 4px; }
        .status-item.confirmed .status-value { color: #16a34a; }
        .status-item.pending .status-value { color: #d97706; }
        .footer { padding: 16px 24px; background: #f9fafb; border-top: 1px solid #e5e7eb; text-align: center; font-size: 12px; color: #6b7280; }
        .footer a { color: #b91c1c; text-decoration: none; }
        .footer a:hover { text-decoration: underline; }
    </style>
</head>
<body>
    <div class="card">
        <div class="header">
            <div class="logo"><img src="https://fwv-raura.ch/images/logo.png" alt="FWV Raura Logo"></div>
            <h1>Feuerwehrverein Raura</h1>
        </div>
        <div class="content">${content}</div>
        <div class="footer"><a href="https://fwv-raura.ch">Feuerwehrverein Raura Kaiseraugst</a></div>
    </div>
</body>
</html>`;
        };

        if (requestResult.rows.length === 0) {
            return res.status(404).send(renderPage('Link ungültig', `
                <div class="alert">
                    <span class="alert-icon">✗</span>
                    <div class="alert-text">
                        <h2>Ungültiger oder abgelaufener Link</h2>
                        <p>Der Bestätigungslink ist ungültig, wurde bereits verwendet oder ist abgelaufen.</p>
                    </div>
                </div>
            `, 'error'));
        }

        const request = requestResult.rows[0];
        const memberName = `${request.vorname} ${request.nachname}`;
        const isAktuar = request.aktuar_token === token;
        const role = isAktuar ? 'aktuar' : 'kassier';

        // Check if this person already confirmed
        const alreadyConfirmed = isAktuar ? request.aktuar_confirmed_at : request.kassier_confirmed_at;
        if (alreadyConfirmed) {
            const otherConfirmed = isAktuar ? request.kassier_confirmed_at : request.aktuar_confirmed_at;
            return res.send(renderPage('Bereits bestätigt', `
                <div class="alert">
                    <span class="alert-icon">ℹ</span>
                    <div class="alert-text">
                        <h2>Du hast bereits bestätigt</h2>
                        <p>Deine Bestätigung für die Löschung von <strong>${memberName}</strong> wurde bereits registriert.</p>
                    </div>
                </div>
                <div class="status-grid">
                    <div class="status-item confirmed">
                        <div class="status-label">Aktuar</div>
                        <div class="status-value">✓ Bestätigt</div>
                    </div>
                    <div class="status-item ${otherConfirmed ? 'confirmed' : 'pending'}">
                        <div class="status-label">Kassier</div>
                        <div class="status-value">${otherConfirmed ? '✓ Bestätigt' : '⏳ Ausstehend'}</div>
                    </div>
                </div>
            `, 'info'));
        }

        // Update confirmation
        if (isAktuar) {
            await pool.query(
                'UPDATE member_deletion_requests SET aktuar_confirmed_at = NOW(), aktuar_confirmed_by = $1 WHERE id = $2',
                [role, request.id]
            );
        } else {
            await pool.query(
                'UPDATE member_deletion_requests SET kassier_confirmed_at = NOW(), kassier_confirmed_by = $1 WHERE id = $2',
                [role, request.id]
            );
        }

        // Check if both have confirmed
        const updatedRequest = await pool.query(
            'SELECT * FROM member_deletion_requests WHERE id = $1',
            [request.id]
        );
        const req2 = updatedRequest.rows[0];
        if (!req2) {
            return res.send(renderPage('Fehler', '<div class="alert"><span class="alert-icon">!</span><div class="alert-text"><h2>Fehler</h2><p>Löschanfrage nicht gefunden.</p></div></div>'));
        }

        if (req2.aktuar_confirmed_at && req2.kassier_confirmed_at) {
            // Both confirmed - execute deletion
            const memberId = request.member_id;

            // Fetch full member data BEFORE deletion for farewell message
            const memberResult = await pool.query('SELECT * FROM members WHERE id = $1', [memberId]);
            if (memberResult.rows.length > 0) {
                const memberData = memberResult.rows[0];
                // Send farewell message based on delivery preferences (email and/or letter)
                await sendFarewellMessage(memberData);
            }

            // Delete Authentik user if exists
            if (request.authentik_user_id) {
                await deleteAuthentikUser(request.authentik_user_id);
            }

            // Clean up related records
            await pool.query('UPDATE dispatch_log SET member_id = NULL WHERE member_id = $1', [memberId]);
            await pool.query('UPDATE audit_log SET user_id = NULL WHERE user_id = $1', [memberId]);
            await pool.query('UPDATE transactions SET member_id = NULL WHERE member_id = $1', [memberId]);
            await pool.query('UPDATE transactions SET created_by = NULL WHERE created_by = $1', [memberId]);
            await pool.query('UPDATE invoices SET member_id = NULL WHERE member_id = $1', [memberId]);
            await pool.query('UPDATE events SET organizer_id = NULL WHERE organizer_id = $1', [memberId]);
            await pool.query('DELETE FROM member_roles WHERE member_id = $1', [memberId]);
            await pool.query('DELETE FROM notification_preferences WHERE member_id = $1', [memberId]);
            await pool.query('DELETE FROM registrations WHERE member_id = $1', [memberId]);
            await pool.query('DELETE FROM member_registrations WHERE member_id = $1', [memberId]);

            // Delete the deletion request BEFORE deleting member (FK constraint)
            // The request info is saved to audit log below
            await pool.query('DELETE FROM member_deletion_requests WHERE id = $1', [request.id]);

            // Delete member
            await pool.query('DELETE FROM members WHERE id = $1', [memberId]);

            // Audit log
            await logAudit(pool, 'MEMBER_DELETE_EXECUTED', null, 'system', '0.0.0.0', {
                member_id: memberId,
                member_name: memberName,
                request_id: request.id,
                aktuar_confirmed: req2.aktuar_confirmed_at,
                kassier_confirmed: req2.kassier_confirmed_at
            });

            // Sync mitglieder alias in background (member removed)
            syncMitgliederAlias().catch(err => console.error('Mitglieder alias sync failed:', err));

            return res.send(renderPage('Mitglied gelöscht', `
                <div class="alert">
                    <span class="alert-icon">✓</span>
                    <div class="alert-text">
                        <h2>Mitglied erfolgreich gelöscht</h2>
                        <p><strong>${memberName}</strong> wurde aus der Mitgliederliste entfernt.</p>
                    </div>
                </div>
                <div class="status-grid">
                    <div class="status-item confirmed">
                        <div class="status-label">Aktuar</div>
                        <div class="status-value">✓ Bestätigt</div>
                    </div>
                    <div class="status-item confirmed">
                        <div class="status-label">Kassier</div>
                        <div class="status-value">✓ Bestätigt</div>
                    </div>
                </div>
            `, 'success'));
        }

        // Only one confirmed so far
        const otherRole = isAktuar ? 'Kassier' : 'Aktuar';
        const otherConfirmed = isAktuar ? req2.kassier_confirmed_at : req2.aktuar_confirmed_at;
        res.send(renderPage('Bestätigung erfolgreich', `
            <div class="alert">
                <span class="alert-icon">✓</span>
                <div class="alert-text">
                    <h2>Deine Bestätigung wurde registriert</h2>
                    <p>Die Löschung von <strong>${memberName}</strong> wird durchgeführt, sobald auch der ${otherRole} bestätigt hat.</p>
                </div>
            </div>
            <div class="status-grid">
                <div class="status-item ${isAktuar ? 'confirmed' : (otherConfirmed ? 'confirmed' : 'pending')}">
                    <div class="status-label">Aktuar</div>
                    <div class="status-value">${isAktuar || otherConfirmed ? '✓ Bestätigt' : '⏳ Ausstehend'}</div>
                </div>
                <div class="status-item ${!isAktuar ? 'confirmed' : (otherConfirmed ? 'confirmed' : 'pending')}">
                    <div class="status-label">Kassier</div>
                    <div class="status-value">${!isAktuar || otherConfirmed ? '✓ Bestätigt' : '⏳ Ausstehend'}</div>
                </div>
            </div>
        `, 'warning'));

    } catch (error) {
        console.error('Deletion confirm error:', error);
        res.status(500).send(`<!DOCTYPE html>
<html lang="de">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Fehler - FWV Raura</title>
    <style>
        body { font-family: -apple-system, sans-serif; background: #f3f4f6; min-height: 100vh; display: flex; align-items: center; justify-content: center; }
        .card { background: white; border-radius: 12px; padding: 24px; max-width: 400px; text-align: center; box-shadow: 0 4px 6px rgba(0,0,0,0.1); }
        h1 { color: #ef4444; margin-bottom: 8px; }
        p { color: #6b7280; }
    </style>
</head>
<body>
    <div class="card">
        <h1>Fehler</h1>
        <p>Ein unerwarteter Fehler ist aufgetreten. Bitte versuche es später erneut.</p>
    </div>
</body>
</html>`);
    }
});

// Get pending deletion requests (for Vorstand dashboard)
// DEUTSCH: Gibt alle ausstehenden Löschanfragen für das Vorstand-Dashboard zurück
app.get('/deletion-requests', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT dr.*, m.vorname, m.nachname, m.email as member_email
            FROM member_deletion_requests dr
            JOIN members m ON m.id = dr.member_id
            WHERE dr.status = 'pending'
            ORDER BY dr.requested_at DESC
        `);
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Cancel deletion request
// DEUTSCH: Bricht eine ausstehende Löschanfrage ab
app.delete('/deletion-requests/:id', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { id } = req.params;
        await pool.query(
            'UPDATE member_deletion_requests SET status = $1 WHERE id = $2 AND status = $3',
            ['cancelled', id, 'pending']
        );
        res.json({ message: 'Löschanfrage abgebrochen' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// PHOTO UPLOAD
// DEUTSCH: Foto-Verwaltung für Mitglieder (Hochladen und Löschen durch Vorstand)
// ============================================

// Upload member photo
// DEUTSCH: Foto für ein Mitglied hochladen (durch Vorstand), synchronisiert Avatar nach Authentik
app.post('/members/:id/photo', authenticateVorstand, upload.single('photo'), async (req, res) => {
    try {
        const { id } = req.params;

        if (!req.file) {
            return res.status(400).json({ error: 'No photo uploaded' });
        }

        // Build the photo URL
        const photoUrl = `/uploads/${req.file.filename}`;

        // Get old photo to delete
        const oldResult = await pool.query('SELECT foto FROM members WHERE id = $1', [id]);
        const oldPhoto = oldResult.rows[0]?.foto;

        // Update member with new photo URL
        const result = await pool.query(`
            UPDATE members SET foto = $1, updated_at = NOW()
            WHERE id = $2
            RETURNING *
        `, [photoUrl, id]);

        if (result.rows.length === 0) {
            // Delete uploaded file if member not found
            fs.unlinkSync(req.file.path);
            return res.status(404).json({ error: 'Member not found' });
        }

        // Delete old photo file if it exists
        if (oldPhoto && oldPhoto.startsWith('/uploads/')) {
            const oldPath = '/app' + oldPhoto;
            if (fs.existsSync(oldPath)) {
                fs.unlinkSync(oldPath);
            }
        }

        // Audit log
        await logAudit(pool, 'MEMBER_PHOTO_UPDATE', null, req.user.email, getClientIp(req), {
            member_id: id,
            photo_url: photoUrl
        });

        res.json({
            success: true,
            photo_url: photoUrl,
            member: result.rows[0]
        });
    } catch (error) {
        // Clean up uploaded file on error
        if (req.file) {
            try { fs.unlinkSync(req.file.path); } catch (e) { /* ignore */ }
        }
        res.status(500).json({ error: error.message });
    }
});

// Delete member photo
// DEUTSCH: Foto eines Mitglieds löschen (durch Vorstand)
app.delete('/members/:id/photo', authenticateVorstand, async (req, res) => {
    try {
        const { id } = req.params;

        // Get current photo
        const currentResult = await pool.query('SELECT foto FROM members WHERE id = $1', [id]);

        if (currentResult.rows.length === 0) {
            return res.status(404).json({ error: 'Member not found' });
        }

        const currentPhoto = currentResult.rows[0].foto;

        // Update member to remove photo
        await pool.query(`
            UPDATE members SET foto = NULL, updated_at = NOW()
            WHERE id = $1
        `, [id]);

        // Delete photo file if it exists
        if (currentPhoto && currentPhoto.startsWith('/uploads/')) {
            const photoPath = '/app' + currentPhoto;
            if (fs.existsSync(photoPath)) {
                fs.unlinkSync(photoPath);
            }
        }

        // Audit log
        await logAudit(pool, 'MEMBER_PHOTO_DELETE', null, req.user.email, getClientIp(req), {
            member_id: id
        });

        res.json({ success: true, message: 'Photo deleted' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// PASSWORD MANAGEMENT (Vorstand)
// DEUTSCH: Passwort-Verwaltung fuer Mitglieder durch den Vorstand
// ============================================

// DEUTSCH: Passwort zuruecksetzen - generiert ein temporaeres Passwort und gibt es zurueck
app.post('/members/:id/reset-password', authenticateVorstand, async (req, res) => {
    try {
        const { id } = req.params;
        const member = await pool.query('SELECT vorname, nachname, authentik_user_id FROM members WHERE id = $1', [id]);

        if (member.rows.length === 0) {
            return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        }

        const { vorname, nachname, authentik_user_id } = member.rows[0];

        if (!authentik_user_id) {
            return res.status(400).json({ error: 'Mitglied hat keinen Authentik-Account' });
        }

        const tempPassword = `FWV-${crypto.randomInt(100000, 1000000)}`;
        await setAuthentikUserPassword(authentik_user_id, tempPassword);

        await logAudit(pool, 'MEMBER_PASSWORD_RESET', null, req.user.email, getClientIp(req), {
            member_id: id, member_name: `${vorname} ${nachname}`
        });

        res.json({ success: true, tempPassword, message: `Temporaeres Passwort fuer ${vorname} ${nachname} gesetzt` });
    } catch (error) {
        console.error('Password reset error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// DEUTSCH: Login-Datenblatt — setzt ein bekanntes Authentik-Passwort (nur mit Konto),
// stellt einen QR-Login-Token sicher und gibt beides im Klartext zurück, damit der
// Vorstand pro Mitglied eine Login-Seite drucken kann (v.a. für ältere Mitglieder).
app.post('/members/:id/datenblatt', authenticateVorstand, async (req, res) => {
    try {
        const { id } = req.params;
        const m = await pool.query('SELECT id, email, vorname, nachname, authentik_user_id FROM members WHERE id = $1', [id]);
        if (m.rows.length === 0) return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        const member = m.rows[0];

        // Passwort nur fuer Mitglieder mit Authentik-Konto (Website und
        // "Anmelden" in der App). Ohne Konto gibt es kein Passwort, das
        // irgendwo funktioniert — dann bleibt nur der QR-Code.
        let password = null;
        if (member.authentik_user_id) {
            const kandidat = `FWV-${crypto.randomInt(100000, 1000000)}`;
            try {
                await setAuthentikUserPassword(member.authentik_user_id, kandidat);
                password = kandidat;
            } catch (e) { console.error('Authentik-Passwort (Datenblatt) fehlgeschlagen:', e.message); }
        }

        // QR-Login-Token sicherstellen (bestehenden wiederverwenden, sonst neu)
        await pool.query(`
            CREATE TABLE IF NOT EXISTS member_app_tokens (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                member_id UUID NOT NULL REFERENCES members(id) ON DELETE CASCADE,
                token TEXT NOT NULL UNIQUE,
                description TEXT,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT NOW()
            )
        `);
        let qrToken;
        const existing = await pool.query(
            'SELECT token FROM member_app_tokens WHERE member_id = $1 ORDER BY created_at DESC LIMIT 1', [id]
        );
        if (existing.rows.length > 0) {
            qrToken = existing.rows[0].token;
        } else {
            qrToken = 'fwv-member-' + crypto.randomBytes(32).toString('base64url');
            await pool.query(
                'INSERT INTO member_app_tokens (member_id, token, description, created_by) VALUES ($1, $2, $3, $4)',
                [id, qrToken, 'Datenblatt', req.user.email]
            );
        }

        await logAudit(pool, 'MEMBER_DATENBLATT_GENERATED', null, req.user.email, getClientIp(req), {
            member_id: id, member_name: `${member.vorname} ${member.nachname}`
        });

        res.json({
            success: true,
            name: `${member.vorname} ${member.nachname}`,
            email: member.email || '',
            password,
            qr_token: qrToken
        });
    } catch (error) {
        console.error('Datenblatt error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ---------------------------------------------------------------------------
// Anmeldebon: Login-QR auf den Bondrucker
//
// An Helfereinsaetzen steht regelmaessig jemand da, der seine Zugangsdaten
// nicht kennt. Einen QR vom Bildschirm abzufotografieren ist muehsam —
// gedruckt liegt er in der Hand und laesst sich in Ruhe scannen.
//
// Was gedruckt wird, ist bewusst NICHT der dauerhafte App-Token:
//
//   * **Einmalig.** Der erste Scan verbraucht ihn. Ein Bon, der danach
//     liegen bleibt, ist wertlos.
//   * **Kurz gueltig.** Wurde er nie gescannt, verfaellt er nach einer
//     Stunde. Zwischen Druck und Scan ist der Bon ein Zugang — dieses
//     Fenster soll so klein sein wie moeglich. Gescannt wird er ohnehin
//     innerhalb von Minuten; wer ihn anfordert, steht neben dem Drucker.
//
// Die Anmeldung danach haelt dagegen sieben Tage. Das ist kein
// Widerspruch, sondern der Sinn der Sache: Das Papier soll schnell wertlos
// werden, das Konto auf dem Handy aber den ganzen Anlass durchhalten —
// sonst steht dieselbe Person am zweiten Festtag wieder da.
// ---------------------------------------------------------------------------

const BONDRUCKER = process.env.BONDRUCKER_IP || '192.168.88.11';
// Eine Stunde fuer den Bon: Er wird innerhalb von Minuten gescannt, und
// solange er ungescannt herumliegt, ist er ein Zugang.
const ANMELDEBON_STUNDEN = parseInt(process.env.ANMELDEBON_STUNDEN, 10) || 1;

// Sieben Tage fuer die Anmeldung danach: Die Chilbi laeuft vom Aufbau am
// Mittwoch bis zum Abbau am Montag. Wer sich am ersten Tag anmeldet, soll
// am letzten nicht wieder anstehen muessen.
const ANMELDEBON_SITZUNG = process.env.ANMELDEBON_SITZUNG || '7d';

async function anmeldecodeTabelle() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS member_login_codes (
            code TEXT PRIMARY KEY,
            member_id UUID NOT NULL REFERENCES members(id) ON DELETE CASCADE,
            erstellt_am TIMESTAMP DEFAULT NOW(),
            erstellt_von VARCHAR(200),
            gilt_bis TIMESTAMP NOT NULL,
            benutzt_am TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_member_login_codes_member
            ON member_login_codes(member_id);
    `);
}

function xmlSicher(text) {
    return String(text || '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// Druckt ueber ePOS-Print (HTTPS/XML) — derselbe Weg, den das Bestellsystem
// fuer die Bons nimmt. Das Geraet ist ein Epson TM-m30III.
function bonDrucken(xmlInhalt) {
    const eposXml = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">
  <s:Body>
    <epos-print xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print">
${xmlInhalt}
    </epos-print>
  </s:Body>
</s:Envelope>`;

    return new Promise((resolve, reject) => {
        const anfrage = https.request({
            hostname: BONDRUCKER,
            port: 443,
            path: '/cgi-bin/epos/service.cgi?devid=local_printer&timeout=30000',
            method: 'POST',
            // Der Drucker traegt ein selbst ausgestelltes Zertifikat. Er
            // steht im eigenen Netz hinter dem Tunnel; die Pruefung braeuchte
            // eine eigene Zertifikatsverwaltung fuer ein Geraet, das ohnehin
            // nur ueber WireGuard erreichbar ist.
            rejectUnauthorized: false,
            headers: {
                'Content-Type': 'text/xml; charset=utf-8',
                'Content-Length': Buffer.byteLength(eposXml),
                'SOAPAction': '""'
            }
        }, (antwort) => {
            let daten = '';
            antwort.on('data', (teil) => daten += teil);
            antwort.on('end', () => {
                if (daten.includes('success="true"')) return resolve();
                const code = daten.match(/code="([^"]+)"/);
                reject(new Error(code ? code[1] : 'Drucker meldet einen Fehler'));
            });
        });
        anfrage.on('error', reject);
        anfrage.setTimeout(20000, () => anfrage.destroy(new Error('Drucker antwortet nicht')));
        anfrage.write(eposXml);
        anfrage.end();
    });
}

// Einmaligen Anmeldelink von Authentik holen.
//
// Der fuehrt in den Wiederherstellungs-Fluss: Wer ihn oeffnet, vergibt ein
// Passwort und ist danach in Authentik angemeldet — und damit ueberall, von
// Nextcloud bis zur Kasse. Das ist der Unterschied zum lokalen Code, der nur
// den Mitgliederbereich oeffnet.
//
// Dass dabei ein Passwort gesetzt wird, ist kein Umweg: Wer den Bon braucht,
// kennt seines ohnehin nicht.
async function authentikAnmeldelink(authentikUserId) {
    const url = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const token = process.env.AUTHENTIK_API_TOKEN;
    if (!token || !authentikUserId) return null;
    try {
        const antwort = await axios.post(
            `${url}/api/v3/core/users/${authentikUserId}/recovery/`, null,
            { headers: { 'Authorization': `Bearer ${token}` }, timeout: 10000 }
        );
        return antwort.data?.link || null;
    } catch (e) {
        console.error('Authentik-Anmeldelink fehlgeschlagen:', e.message);
        return null;
    }
}

// Kassen-Anmeldebon (Oktober 2026): Bon, der ein Geraet einmal (1 h) als
// Kasse anmeldet - ohne persoenliches Konto. Anlegen und Drucken macht das
// order-backend (src/kassenbon.ts); hier nur fuer den Vorstand ausloesen.
app.post('/vorstand/kassenbon', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const ORDER_INTERNAL_URL = process.env.ORDER_INTERNAL_URL || 'http://order-backend:3000';
        const r = await axios.post(`${ORDER_INTERNAL_URL}/api/internal/kassenbon`,
            { erstellt_von: req.user.name || req.user.email || 'Vorstand', drucken: true },
            { headers: { 'X-Order-API-Key': process.env.ORDER_API_KEY }, timeout: 40000, validateStatus: () => true });
        await logAudit(pool, 'KASSENBON_GEDRUCKT', null, req.user.email, getClientIp(req), { status: r.status });
        res.status(r.status).json(r.data);
    } catch (error) {
        console.error('POST /vorstand/kassenbon:', error.message);
        res.status(502).json({ error: 'Kasse nicht erreichbar - Bon nicht gedruckt.' });
    }
});

// Kassen-Anmeldebon fuer jedes Mitglied (Mitglieder-App, Zugaenge bei
// roterschopf / Kasse & Kueche): die Zugaenge zeigen allen Mitgliedern das
// Kassen-Passwort, ein Bon ist also kein Mehr an Rechten. Die Cloud merkt den
// Bon vor, der T400 druckt ihn am Bar-Drucker im Schopf. Hoechstens einer pro
// Person und Minute.
const kassenbonZuletzt = new Map();
app.post('/members/me/kassenbon', authenticateToken, async (req, res) => {
    const wer = req.user.email || req.user.id || 'mitglied';
    const jetzt = Date.now();
    if ((kassenbonZuletzt.get(wer) || 0) > jetzt - 60000) {
        return res.status(429).json({ error: 'Eben erst gedruckt - bitte eine Minute warten.' });
    }
    kassenbonZuletzt.set(wer, jetzt);
    try {
        const ORDER_INTERNAL_URL = process.env.ORDER_INTERNAL_URL || 'http://order-backend:3000';
        const r = await axios.post(`${ORDER_INTERNAL_URL}/api/internal/kassenbon`,
            { erstellt_von: req.user.name || req.user.email || 'Mitglied', drucken: true },
            { headers: { 'X-Order-API-Key': process.env.ORDER_API_KEY }, timeout: 15000, validateStatus: () => true });
        await logAudit(pool, 'KASSENBON_GEDRUCKT', null, req.user.email, getClientIp(req), { status: r.status, quelle: 'app' });
        res.status(r.status).json(r.data);
    } catch (error) {
        console.error('POST /members/me/kassenbon:', error.message);
        res.status(502).json({ error: 'Kasse nicht erreichbar - Bon nicht gedruckt.' });
    }
});

// Geraete-Freigabe der Kasse (order-backend src/geraete.ts): Liste, freigeben,
// sperren, Durchsetzung ein/aus. Nur Vorstand/Admin.
async function kassenGeraeteProxy(req, res, methode, pfad, daten) {
    try {
        const ORDER_INTERNAL_URL = process.env.ORDER_INTERNAL_URL || 'http://order-backend:3000';
        const r = await axios({ method: methode, url: `${ORDER_INTERNAL_URL}/api/internal${pfad}`, data: daten,
            headers: { 'X-Order-API-Key': process.env.ORDER_API_KEY }, timeout: 15000, validateStatus: () => true });
        if (methode !== 'get') {
            await logAudit(pool, 'KASSEN_GERAET', null, req.user.email, getClientIp(req), { pfad, daten, status: r.status });
        }
        res.status(r.status).json(r.data);
    } catch (error) {
        console.error(`${methode} /vorstand/kassen-geraete:`, error.message);
        res.status(502).json({ error: 'Kasse nicht erreichbar.' });
    }
}
app.get('/vorstand/kassen-geraete', authenticateAny, requireRole('vorstand', 'admin'),
    (req, res) => kassenGeraeteProxy(req, res, 'get', '/geraete'));
app.put('/vorstand/kassen-geraete/modus', authenticateAny, requireRole('vorstand', 'admin'),
    (req, res) => kassenGeraeteProxy(req, res, 'put', '/geraete-modus', { an: req.body?.an === true }));
app.put('/vorstand/kassen-geraete/:id', authenticateAny, requireRole('vorstand', 'admin'), (req, res) => {
    const b = req.body || {};
    const daten = { von: req.user.name || req.user.email || 'Vorstand' };
    if (typeof b.freigegeben === 'boolean') daten.freigegeben = b.freigegeben;
    if (typeof b.gesperrt === 'boolean') daten.gesperrt = b.gesperrt;
    if (typeof b.name === 'string') daten.name = b.name;
    kassenGeraeteProxy(req, res, 'put', `/geraete/${encodeURIComponent(req.params.id)}`, daten);
});

// Anmeldebon fuer ein Mitglied drucken.
app.post('/members/:id/anmeldebon', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        await anmeldecodeTabelle();
        const m = await pool.query(
            'SELECT id, vorname, nachname, benutzername, authentik_user_id ' +
            'FROM members WHERE id = $1', [req.params.id]
        );
        if (!m.rows.length) return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        const mitglied = m.rows[0];

        // Aeltere, noch unbenutzte Codes desselben Mitglieds entwerten. Sonst
        // sammeln sich bei jedem Nachdrucken gueltige Bons an, und der
        // verlorene von letzter Woche oeffnet dasselbe Konto.
        await pool.query(
            'UPDATE member_login_codes SET benutzt_am = NOW() ' +
            'WHERE member_id = $1 AND benutzt_am IS NULL', [mitglied.id]
        );

        // Auf den Bon kommt immer der eigene Code als anmelden.html?code=...
        // Bis Oktober 2026 stand dort direkt der Authentik-Anmeldelink, den
        // der QR-Scanner der App und des Vorstandsbereichs als fremden Code
        // abwies. Jetzt entscheidet erst das Einloesen: Die App tauscht den
        // Code gegen ihre Anmeldung, die Handykamera landet auf anmelden.html
        // und wird von dort zum Authentik-Link weitergeleitet (code-login mit
        // sso) — und ist damit ueberall angemeldet, nicht nur im Portal.
        const giltBis = new Date(Date.now() + ANMELDEBON_STUNDEN * 3600 * 1000);
        const code = crypto.randomBytes(24).toString('base64url');
        await pool.query(
            'INSERT INTO member_login_codes (code, member_id, erstellt_von, gilt_bis) ' +
            'VALUES ($1, $2, $3, $4)',
            [code, mitglied.id, req.user.email || null, giltBis]
        );
        const adresse = 'https://www.fwv-raura.ch/anmelden.html?code=' + code;
        const umfang = mitglied.authentik_user_id ? 'sso' : 'mitgliederbereich';
        const name = `${mitglied.vorname} ${mitglied.nachname}`;
        const bis = giltBis.toLocaleString('de-CH', {
            timeZone: 'Europe/Zurich', day: '2-digit', month: '2-digit',
            hour: '2-digit', minute: '2-digit'
        });

        // Der Name steht drauf, damit auf einem Tisch mit drei Bons klar
        // ist, welcher wem gehoert.
        await bonDrucken(`      <text align="center" font="font_a" em="true" width="2" height="2"/>
      <text>Anmeldung&#10;</text>
      <text width="1" height="1" em="false"/>
      <text>Feuerwehrverein Raura&#10;&#10;</text>
      <text em="true" width="2" height="2"/>
      <text>${xmlSicher(name)}&#10;</text>
      <text em="false" width="1" height="1"/>
      <text>&#10;</text>
      <symbol type="qrcode_model_2" level="level_m" width="6" height="6">${xmlSicher(adresse)}</symbol>
      <text>&#10;In der App "Mit QR-Code anmelden"&#10;oder mit der Handykamera scannen.&#10;&#10;</text>
      ${umfang === 'sso'
        ? `<text>Mit der Kamera vergibst du ein&#10;neues Passwort und bist danach&#10;ueberall angemeldet.&#10;&#10;</text>`
        : ''}
      <text>Gilt EINMALIG und nur bis&#10;</text>
      <text em="true">${xmlSicher(bis)} Uhr.&#10;</text>
      <text em="false">Danach bleibst du angemeldet,&#10;solange du die App mindestens&#10;alle 30 Tage oeffnest.&#10;</text>
      <text>Nach dem Scannen ist dieser Bon&#10;wertlos - er darf in den Abfall.&#10;</text>
      <text>&#10;Anmeldename (falls du ihn&#10;spaeter brauchst):&#10;</text>
      <text em="true">${xmlSicher(mitglied.benutzername || '-')}&#10;</text>
      <text em="false"/>
      <feed line="3"/>
      <cut type="feed"/>`);

        await logAudit(pool, 'MEMBER_ANMELDEBON_GEDRUCKT', mitglied.id, req.user.email,
            getClientIp(req), { member_name: name, umfang, gilt_bis: giltBis.toISOString() });

        res.json({ success: true, name, umfang, gilt_bis: giltBis.toISOString() });
    } catch (error) {
        console.error('POST /members/:id/anmeldebon:', error.message);
        // Der Drucker ist die haeufigste Fehlerquelle — im Roten Schopf
        // haengt er im WLAN und ist zeitweise weg. Das gehoert so gesagt,
        // damit niemand den Fehler im Konto sucht.
        res.status(502).json({ error: 'Der Bondrucker antwortet nicht: ' + error.message });
    }
});

// Code gegen eine Anmeldung tauschen. Ohne Anmeldung erreichbar — der Code
// IST der Nachweis, genau wie beim QR-Login der App.
app.post('/auth/member/code-login', async (req, res) => {
    const clientIp = getClientIp(req);
    try {
        await anmeldecodeTabelle();
        const code = String(req.body?.code || '');
        if (!code) return res.status(400).json({ error: 'Kein Code uebermittelt' });

        // Einlösen und Entwerten in einem Zug: Zwei gleichzeitige Scans
        // duerfen nicht beide durchgehen.
        const treffer = await pool.query(`
            UPDATE member_login_codes
            SET benutzt_am = NOW()
            WHERE code = $1 AND benutzt_am IS NULL AND gilt_bis > NOW()
            RETURNING member_id
        `, [code]);

        if (!treffer.rows.length) {
            await logAudit(pool, 'MEMBER_CODE_LOGIN_FAILED', null, null, clientIp,
                { reason: 'unbekannt, verbraucht oder abgelaufen' });
            return res.status(401).json({
                error: 'Dieser Code ist nicht mehr gueltig. Er gilt einmalig — ' +
                       'lass dir einen neuen Bon drucken.'
            });
        }

        const m = await pool.query(
            'SELECT id, email, benutzername, vorname, nachname, authentik_user_id FROM members WHERE id = $1',
            [treffer.rows[0].member_id]
        );
        if (!m.rows.length) return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        const mitglied = m.rows[0];

        // Bon mit der Handykamera gescannt (anmelden.html schickt sso): erste
        // Wahl ist der Authentik-Anmeldelink — Passwort vergeben und ueberall
        // angemeldet, von Nextcloud bis zur Kasse. Antwortet Authentik nicht
        // oder gibt es kein Konto, geht es unten mit der Portal-Anmeldung
        // weiter; ein halber Zugang ist besser als gar keiner.
        if (req.body?.sso === true) {
            const anmeldelink = await authentikAnmeldelink(mitglied.authentik_user_id);
            if (anmeldelink) {
                await logAudit(pool, 'MEMBER_CODE_LOGIN_SUCCESS', mitglied.id, mitglied.email, clientIp, { umfang: 'sso' });
                return res.json({ authentik_link: anmeldelink, name: `${mitglied.vorname} ${mitglied.nachname}` });
            }
        }

        // Ueber denselben Helfer wie App- und QR-Login, damit es nur eine
        // Stelle gibt, an der ein Mitglieder-Token entsteht — nur laenger
        // gueltig: sieben Tage statt acht Stunden, weil der Bon an einem
        // mehrtaegigen Anlass ausgegeben wird.
        // Neue Apps (mit_erneuerung): wie Authentik 8 Stunden plus
        // Erneuerungs-Token (30 Tage, rollend). Aeltere Apps und die Kasse:
        // wie bisher sieben Tage ohne Erneuern.
        const mitErneuerung = req.body?.mit_erneuerung === true;
        const token = await issueMemberJwt(
            mitglied.id, mitglied.email,
            `${mitglied.vorname} ${mitglied.nachname}`.trim(),
            mitglied.benutzername, mitErneuerung ? MITGLIED_ZUGANG_DAUER : ANMELDEBON_SITZUNG);
        const refreshToken = mitErneuerung
            ? await mitgliedAnmeldung.ausstellen({ memberId: mitglied.id, quelle: 'bon' })
            : undefined;

        await logAudit(pool, 'MEMBER_CODE_LOGIN_SUCCESS', mitglied.id, mitglied.email, clientIp, {});
        res.json({ token, refresh_token: refreshToken, name: `${mitglied.vorname} ${mitglied.nachname}` });
    } catch (error) {
        console.error('POST /auth/member/code-login:', error.message);
        res.status(500).json({ error: 'Anmeldung fehlgeschlagen' });
    }
});

// DEUTSCH: Passwort manuell setzen (Vorstand gibt ein bestimmtes Passwort ein)
app.post('/members/:id/set-password', authenticateVorstand, async (req, res) => {
    try {
        const { id } = req.params;
        const { password } = req.body;

        if (!password || password.length < 8) {
            return res.status(400).json({ error: 'Passwort muss mindestens 8 Zeichen lang sein' });
        }

        const member = await pool.query('SELECT vorname, nachname, authentik_user_id FROM members WHERE id = $1', [id]);

        if (member.rows.length === 0) {
            return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        }

        const { vorname, nachname, authentik_user_id } = member.rows[0];

        if (!authentik_user_id) {
            return res.status(400).json({ error: 'Mitglied hat keinen Authentik-Account' });
        }

        await setAuthentikUserPassword(authentik_user_id, password);

        await logAudit(pool, 'MEMBER_PASSWORD_SET', null, req.user.email, getClientIp(req), {
            member_id: id, member_name: `${vorname} ${nachname}`
        });

        res.json({ success: true, message: `Passwort fuer ${vorname} ${nachname} gesetzt` });
    } catch (error) {
        console.error('Password set error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// ROLES ROUTES
// DEUTSCH: Rollen-Verwaltung (z.B. Vorstand, Admin etc.)
// ============================================

// DEUTSCH: Alle verfügbaren Rollen abrufen
app.get('/roles', authenticateAny, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM roles ORDER BY name');
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// DEUTSCH: Rollen eines bestimmten Mitglieds abrufen
app.get('/members/:id/roles', authenticateAny, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(`
            SELECT r.* FROM roles r
            JOIN member_roles mr ON r.id = mr.role_id
            WHERE mr.member_id = $1
        `, [id]);
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// AUDIT LOG
// DEUTSCH: Audit-Log-Endpunkte (Protokoll aller wichtigen Aktionen)
// ============================================

// Get audit log (Vorstand only)
// DEUTSCH: Audit-Log abrufen, filterbar nach Aktion, E-Mail und Zeitraum (nur Vorstand)
app.get('/audit', authenticateVorstand, async (req, res) => {
    try {
        const { limit = 100, offset = 0, action, email, since } = req.query;

        let query = 'SELECT * FROM audit_log WHERE 1=1';
        const params = [];

        if (action) {
            params.push(action);
            query += ` AND action = $${params.length}`;
        }

        if (email) {
            params.push(`%${email}%`);
            query += ` AND email ILIKE $${params.length}`;
        }

        if (since) {
            params.push(since);
            query += ` AND created_at > $${params.length}`;
        }

        query += ' ORDER BY created_at DESC';

        params.push(parseInt(limit));
        query += ` LIMIT $${params.length}`;

        params.push(parseInt(offset));
        query += ` OFFSET $${params.length}`;

        const result = await pool.query(query, params);

        // Log that someone viewed the audit log (skip for background polls)
        // Nur das erste Oeffnen protokollieren - nicht jedes Filtern, Suchen
        // oder "Mehr laden" (sonst fuellt sich das Log mit AUDIT_VIEW selbst)
        // und nicht das Abfragen neuer Eintraege (since).
        if (!since && !action && !email && !(parseInt(offset) > 0)) {
            await logAudit(pool, 'AUDIT_VIEW', null, req.user.email, getClientIp(req), { filters: { action, email } });
        }

        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// MEMBER REGISTRATIONS (Pending Applications)
// DEUTSCH: Mitglieder-Anmeldungen (öffentliches Formular -> Vorstand genehmigt/ablehnt)
// ============================================

// Get all pending registrations (Vorstand only)
// DEUTSCH: Alle Mitglieder-Anmeldungen abrufen, filterbar nach Status
app.get('/member-registrations', authenticateVorstand, async (req, res) => {
    try {
        const { status = 'pending' } = req.query;

        let query = 'SELECT * FROM member_registrations';
        const params = [];

        if (status && status !== 'all') {
            params.push(status);
            query += ` WHERE status = $${params.length}`;
        }

        query += ' ORDER BY created_at DESC';

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get single registration
// DEUTSCH: Einzelne Mitglieder-Anmeldung anhand der ID abrufen
app.get('/member-registrations/:id', authenticateVorstand, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query('SELECT * FROM member_registrations WHERE id = $1', [id]);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Registration not found' });
        }

        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Approve registration (creates member)
// DEUTSCH: Mitglieder-Anmeldung genehmigen - erstellt ein neues Mitglied in der Datenbank
app.post('/member-registrations/:id/approve', authenticateVorstand, async (req, res) => {
    try {
        const { id } = req.params;

        // Get registration
        const regResult = await pool.query('SELECT * FROM member_registrations WHERE id = $1', [id]);

        if (regResult.rows.length === 0) {
            return res.status(404).json({ error: 'Registration not found' });
        }

        const registration = regResult.rows[0];

        if (registration.status !== 'pending') {
            return res.status(400).json({ error: 'Registration already processed' });
        }

        // FW-Raura-Angehörige (aktiv) werden sofort Aktivmitglied; alle anderen
        // (ehemalig / kein) kommen als "Aufnahme pendent" und werden erst an der
        // GV definitiv aufgenommen (Status dort manuell auf Aktivmitglied gesetzt).
        // Der Vorstand kann den Status beim Genehmigen waehlen (App, Web,
        // Android schicken memberStatus) - nur diese zwei Werte; sonst wie
        // bisher nach der Feuerwehr-Angabe.
        const gewaehlt = req.body?.memberStatus;
        const memberStatus = ['Aktivmitglied', 'Aufnahme pendent'].includes(gewaehlt)
            ? gewaehlt
            : (registration.feuerwehr_status === 'Ja (aktiv)' ? 'Aktivmitglied' : 'Aufnahme pendent');

        // Create member from registration
        const memberResult = await pool.query(`
            INSERT INTO members
            (vorname, nachname, strasse, plz, ort, telefon, mobile, email,
             status, zustellung_email, zustellung_post, eintrittsdatum,
             anrede, geschlecht, geburtstag, adresszusatz, feuerwehr_zugehoerigkeit)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW(),
                    $12, $13, $14, $15,
                    CASE WHEN $16 = 'Ja (aktiv)' THEN 'feuerwehr_raurica' ELSE 'keine' END)
            RETURNING id
        `, [
            registration.vorname,
            registration.nachname,
            registration.strasse,
            registration.plz,
            registration.ort,
            registration.telefon,
            registration.mobile,
            registration.email,
            memberStatus,
            /mail/i.test(registration.korrespondenz_methode || ''),
            /post/i.test(registration.korrespondenz_methode || ''),
            registration.anrede || null,
            registration.geschlecht || null,
            registration.geburtstag || null,
            registration.korrespondenz_adresse || null,
            registration.feuerwehr_status || null
        ]);

        const memberId = memberResult.rows[0].id;

        // Auto-create Authentik user if email is provided
        // Login (Authentik) erst anlegen, wenn das Mitglied wirklich aktiv ist.
        // "Aufnahme pendent" (warten auf GV) bekommt noch KEINEN Login — der wird
        // erst beim Statuswechsel auf Aktivmitglied provisioniert (siehe PUT /members/:id).
        let authentikResult = null;
        let passwortLink = null;
        if (memberStatus === 'Aktivmitglied' && registration.email) {
            authentikResult = await createAuthentikUser({
                vorname: registration.vorname,
                nachname: registration.nachname,
                email: registration.email
            });

            if (authentikResult) {
                // Update member with Authentik user ID
                await pool.query(`
                    UPDATE members
                    SET authentik_user_id = $1, authentik_synced_at = NOW()
                    WHERE id = $2
                `, [authentikResult.pk.toString(), memberId]);

                // Create default notification preferences
                const notificationTypes = ['shift_reminder', 'event_update', 'newsletter', 'general'];
                for (const type of notificationTypes) {
                    await pool.query(`
                        INSERT INTO notification_preferences (member_id, notification_type, enabled)
                        VALUES ($1, $2, true)
                        ON CONFLICT (member_id, notification_type) DO NOTHING
                    `, [memberId, type]);
                }

                // Passwort-Setzen-Link (Authentik Recovery) für die Willkommensmail
                passwortLink = await getAuthentikRecoveryLink(authentikResult.pk);
            }
        }

        // Update registration status
        await pool.query(`
            UPDATE member_registrations
            SET status = 'approved', member_id = $1, processed_by = $2, processed_at = NOW()
            WHERE id = $3
        `, [memberId, req.user.email, id]);

        // Audit log
        await logAudit(pool, 'REGISTRATION_APPROVED', null, req.user.email, getClientIp(req), {
            registration_id: id,
            member_id: memberId,
            member_name: `${registration.vorname} ${registration.nachname}`,
            authentik_synced: !!authentikResult
        });

        // Send welcome email to new member
        const today = new Date().toLocaleDateString('de-CH');
        const istAktiv = memberStatus === 'Aktivmitglied';
        getAktuarName().then(aktuarName => {
            sendNotificationEmail(memberId,
                istAktiv ? 'Willkommen neues Mitglied' : 'Aufnahmeantrag angenommen', {
                mitgliedsnummer: memberId.substring(0, 8),
                status: memberStatus,
                eintrittsdatum: today,
                aktuar_name: aktuarName,
                email: registration.email || '',
                passwort_link: passwortLink || ''
            }, 'general',
               istAktiv ? 'Willkommen beim FWV Raura!' : 'Dein Aufnahmeantrag wurde angenommen',
               istAktiv
                 ? 'Deine Mitgliedschaft wurde bestaetigt.'
                 : 'Dein Aufnahmeantrag wurde vom Vorstand angenommen und wird an der naechsten Generalversammlung definitiv bestaetigt.'
            ).catch(err => console.error('Welcome email failed:', err));
        }).catch(err => console.error('getAktuarName failed:', err));

        // Vorstand über das neue Mitglied informieren (x-api-key wird vom
        // axios-Interceptor automatisch angehängt).
        const vorstandEmail = process.env.VORSTAND_EMAIL || 'vorstand@fwv-raura.ch';
        const vorstandInfoBody =
`Ein Mitgliedschaftsantrag wurde genehmigt.

Name: ${registration.vorname} ${registration.nachname}
Status: ${memberStatus}
E-Mail: ${registration.email || '-'}
Telefon: ${registration.telefon || '-'}
Ort: ${[registration.plz, registration.ort].filter(Boolean).join(' ') || '-'}
Feuerwehr-Status: ${registration.feuerwehr_status || '-'}
Aufgenommen am: ${today}

${istAktiv
  ? 'Aufgenommen als Aktivmitglied — Login + Willkommensmail wurden versandt.'
  : 'Status "Aufnahme pendent" — definitive Aufnahme an der nächsten Generalversammlung.'}`;
        axios.post(`${process.env.DISPATCH_API_URL || 'http://api-dispatch:3000'}/email/send`, {
            to: vorstandEmail,
            subject: `Neues Mitglied: ${registration.vorname} ${registration.nachname}`,
            body: vorstandInfoBody,
            sammeln: true
        }).catch(err => console.error('Vorstand-Info-Mail fehlgeschlagen:', err.message));

        res.json({
            success: true,
            message: 'Registration approved',
            member_id: memberId
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Reject registration
// DEUTSCH: Mitglieder-Anmeldung ablehnen und Ablehnungs-E-Mail senden
app.post('/member-registrations/:id/reject', authenticateVorstand, async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body;

        // Get registration
        const regResult = await pool.query('SELECT * FROM member_registrations WHERE id = $1', [id]);

        if (regResult.rows.length === 0) {
            return res.status(404).json({ error: 'Registration not found' });
        }

        const registration = regResult.rows[0];

        if (registration.status !== 'pending') {
            return res.status(400).json({ error: 'Registration already processed' });
        }

        // Update registration status
        await pool.query(`
            UPDATE member_registrations
            SET status = 'rejected', rejection_reason = $1, processed_by = $2, processed_at = NOW()
            WHERE id = $3
        `, [reason || null, req.user.email, id]);

        // Audit log
        await logAudit(pool, 'REGISTRATION_REJECTED', null, req.user.email, getClientIp(req), {
            registration_id: id,
            member_name: `${registration.vorname} ${registration.nachname}`,
            reason: reason
        });

        // Send rejection email to applicant and aktuar
        if (registration.email) {
            const DISPATCH_API = process.env.DISPATCH_API_URL || 'http://api-dispatch:3000';
            const AKTUAR_EMAIL = process.env.AKTUAR_EMAIL || 'aktuar@fwv-raura.ch';

            try {
                // Get template
                const templateResult = await pool.query('SELECT * FROM dispatch_templates WHERE name = $1', ['Registrierung abgelehnt']);
                if (templateResult.rows.length > 0) {
                    const template = templateResult.rows[0];
                    const aktuarName = await getAktuarName();
                    const variables = {
                        vorname: registration.vorname,
                        nachname: registration.nachname,
                        ablehnungsgrund: reason || 'Keine Begründung angegeben',
                        aktuar_name: aktuarName
                    };

                    // Send to applicant
                    await axios.post(`${DISPATCH_API}/email/send`, {
                        to: registration.email,
                        template_id: template.id,
                        variables
                    });

                    // Send to aktuar (Kopie fuer die Akten: Sammelmail)
                    await axios.post(`${DISPATCH_API}/email/send`, {
                        to: AKTUAR_EMAIL,
                        template_id: template.id,
                        variables,
                        sammeln: true
                    });

                    console.log(`Rejection email sent to ${registration.email} and ${AKTUAR_EMAIL}`);
                }
            } catch (err) {
                console.error('Rejection email failed:', err.message);
            }
        }

        res.json({
            success: true,
            message: 'Registration rejected'
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get registration count (for badge in UI)
// DEUTSCH: Anzahl ausstehender Registrierungen für Badge-Anzeige im UI
app.get('/member-registrations/count/pending', authenticateVorstand, async (req, res) => {
    try {
        const result = await pool.query(
            "SELECT COUNT(*) as count FROM member_registrations WHERE status = 'pending'"
        );
        res.json({ count: parseInt(result.rows[0].count) });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// STATISTICS
// DEUTSCH: Mitglieder-Statistiken
// ============================================

// DEUTSCH: Übersicht: Anzahl Aktiv-/Passiv-/Ehrenmitglieder und Zustellungspräferenzen
app.get('/members/stats/overview', authenticateAny, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                -- Testkonten (z.B. der Zugang fuer die Google-Play-Pruefung)
                -- sind keine Mitglieder.
                COUNT(*) FILTER (WHERE status IS DISTINCT FROM 'Testkonto') as total,
                COUNT(*) FILTER (WHERE status = 'Aktivmitglied') as aktiv,
                COUNT(*) FILTER (WHERE status = 'Passivmitglied') as passiv,
                COUNT(*) FILTER (WHERE status = 'Aufnahme pendent') as pendent,
                COUNT(*) FILTER (WHERE status = 'Ehrenmitglied') as ehren,
                COUNT(*) FILTER (WHERE zustellung_email = true) as email_zustellung,
                COUNT(*) FILTER (WHERE zustellung_post = true) as post_zustellung
            FROM members
        `);
        res.json(result.rows[0]);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// EMAIL LIST FOR DISPATCH
// DEUTSCH: E-Mail-Listen für den Versand (Mailcow-Alias-Synchronisation)
// ============================================

// Get all email addresses with zustellung_email = true
// DEUTSCH: Alle Mitglieder-E-Mails mit aktivierter E-Mail-Zustellung abrufen
app.get('/members/emails/zustellung', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                id,
                vorname,
                nachname,
                COALESCE(versand_email, email) as email,
                status
            FROM members
            WHERE zustellung_email = true
            AND (email IS NOT NULL AND email != '')
            AND status NOT IN ('Ausgetreten', 'Verstorben')
            ORDER BY nachname, vorname
        `);

        // Return emails as array and formatted list
        const emails = result.rows.map(r => r.email).filter(e => e);
        const members = result.rows;

        res.json({
            count: emails.length,
            emails: emails,
            formatted: emails.join(', '),
            members: members
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get email alias configuration (for Mailcow/Mailserver)
// DEUTSCH: E-Mail-Alias-Konfiguration für Mailcow (Komma-getrennte Liste aller Zustellungs-E-Mails)
app.get('/members/emails/alias-config', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT COALESCE(versand_email, email) as email
            FROM members
            WHERE zustellung_email = true
            AND (email IS NOT NULL AND email != '')
            AND status NOT IN ('Ausgetreten', 'Verstorben')
            ORDER BY email
        `);

        const emails = result.rows.map(r => r.email).filter(e => e);

        // Format for different mail systems
        res.json({
            count: emails.length,
            // For Mailcow/Postfix alias format
            alias_destinations: emails.join(','),
            // For DNS/MX records (one per line)
            alias_list: emails.join('\n'),
            // JSON array for API integration
            emails: emails
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Allowed senders for mitglieder@ alias (for Rspamd sender restriction)
// DEUTSCH: Erlaubte Absender für mitglieder@fwv-raura.ch - wird von Rspamd als HTTP-Map abgefragt
// Authentifizierung via INTERNAL_API_KEY Query-Parameter (kein JWT nötig, da Rspamd die URL direkt abruft)
// --- Push an den Vorstand -------------------------------------------------
//
// Siehe src/vorstand-melder.js: Antraege, Austritte, Loeschungen und neue
// Anlass-Anmeldungen. Empfaenger nach Funktion (wie die Authentik-Gruppen
// Vorstand/admin), Abschalter "vorstand_mitteilungen" in der App.

async function vorstandKandidaten() {
    const r = await pool.query(`
        SELECT m.id, m.funktion, m.status,
               EXISTS (SELECT 1 FROM notification_preferences p
                        WHERE p.member_id = m.id AND p.notification_type = $1
                          AND p.enabled = false) AS abgeschaltet
          FROM members m
         WHERE COALESCE(TRIM(m.funktion), '') <> ''
    `, [VORSTAND_ABSCHALT_ART]);
    return r.rows;
}

async function vorstandPushSenden(memberIds, nachricht) {
    if (!memberIds.length) return;
    const r = await pool.query(
        'SELECT token, platform FROM fcm_tokens WHERE member_id = ANY($1::uuid[])', [memberIds]);
    const { tokens: _, ...fcm } = fcmNachricht(nachricht, []);
    await pushVersand.senden(r.rows, fcm);
}

const vorstandMeldung = vorstandMelder({ kandidaten: vorstandKandidaten, senden: vorstandPushSenden });

// Fuer api-dispatch (Mitgliedschaftsantrag) und api-events (Anmeldung).
// Body: { art: 'antrag'|'anmeldung'|..., angaben: { id, name, anlass, ... },
// ausloeser?: Mitglieds-Id }. Antwortet sofort; der Versand laeuft danach.
app.post('/internal/vorstand-meldung', (req, res) => {
    // Interne Dienste: X-Internal-Key (INTERNAL_API_KEY) oder x-api-key
    // (API_KEY, den alle Dienste haben - api-dispatch kennt nur diesen).
    const intern = process.env.INTERNAL_API_KEY;
    const dienst = process.env.API_KEY;
    const ok = (intern && req.headers['x-internal-key'] === intern) ||
        (dienst && req.headers['x-api-key'] === dienst);
    if (!ok) return res.status(403).json({ error: 'Forbidden' });
    const { art, angaben, ausloeser } = req.body || {};
    if (!Object.prototype.hasOwnProperty.call(VORSTAND_ARTEN, art)) {
        return res.status(400).json({ error: 'art unbekannt' });
    }
    vorstandMeldung.melden(art, angaben && typeof angaben === 'object' ? angaben : {},
        { ausloeser: ausloeser || null });
    res.status(202).json({ success: true });
});

// DEUTSCH: Interner Endpoint fuer andere Backends (api-events, api-dispatch),
// um Push-Notifications an ein Mitglied zu senden. Authentifiziert per
// INTERNAL_API_KEY (nur Header X-Internal-Key - in der Adresse landete er in
// Logs). Body:
// { memberId, notificationType, title, body, data? }
app.post('/internal/push-to-member', async (req, res) => {
    const apiKey = process.env.INTERNAL_API_KEY;
    const provided = req.headers['x-internal-key'];
    if (!apiKey || provided !== apiKey) {
        return res.status(403).json({ error: 'Forbidden' });
    }
    const { memberId, notificationType, title, body, data } = req.body || {};
    if (!memberId || !notificationType || !title) {
        return res.status(400).json({ error: 'memberId, notificationType, title required' });
    }
    try {
        await sendPushToMember(memberId, notificationType, title, body || '', data || {});
        res.json({ success: true });
    } catch (err) {
        console.error('Internal push failed:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * DEUTSCH: Push-Broadcast an alle Mitglieder (PUSH_AN_ALLE_STATUS), die diesen
 * Notification-Type nicht deaktiviert haben - Handy, Browser und Desktop
 * (src/push-versand.js).
 */
app.post('/internal/push-broadcast', async (req, res) => {
    const apiKey = process.env.INTERNAL_API_KEY;
    const provided = req.headers['x-internal-key'];
    if (!apiKey || provided !== apiKey) return res.status(403).json({ error: 'Forbidden' });

    const { notificationType, title, body, data } = req.body || {};
    if (!notificationType || !title) {
        return res.status(400).json({ error: 'notificationType, title required' });
    }

    try {
        // Ehren- und Passivmitglieder wie Aktivmitglieder (Vorgabe 05.11.2026).
        const tokens = await pool.query(`
            SELECT t.token, t.platform FROM fcm_tokens t
            JOIN members m ON t.member_id = m.id
            LEFT JOIN notification_preferences p
              ON p.member_id = m.id AND p.notification_type = $1
            WHERE m.status = ANY($2::text[])
              AND (p.enabled IS NULL OR p.enabled = true)
        `, [notificationType, PUSH_AN_ALLE_STATUS]);
        if (tokens.rows.length === 0) return res.json({ success: true, sent: 0 });
        const r = await pushVersand.senden(tokens.rows, {
            notification: { title, body },
            data: fcmDaten(notificationType, data)
        });
        console.log(`push-broadcast (${notificationType}): ${r.gesendet}/${tokens.rows.length} delivered`);
        res.json({ success: true, sent: r.gesendet, total: tokens.rows.length });
    } catch (err) {
        console.error('push-broadcast failed:', err);
        res.status(500).json({ error: err.message });
    }
});

// DEUTSCH: Lookup memberId per E-Mail — fuer Backends, die nur die Mailadresse haben.
app.get('/internal/member-id-by-email', async (req, res) => {
    const apiKey = process.env.INTERNAL_API_KEY;
    const provided = req.headers['x-internal-key'];
    if (!apiKey || provided !== apiKey) {
        return res.status(403).json({ error: 'Forbidden' });
    }
    const email = (req.query.email || '').toString().toLowerCase();
    if (!email) return res.status(400).json({ error: 'email required' });
    try {
        const result = await pool.query(
            'SELECT id FROM members WHERE LOWER(email) = $1 LIMIT 1',
            [email]
        );
        res.json({ memberId: result.rows[0]?.id || null });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/internal/allowed-senders', async (req, res) => {
    const apiKey = process.env.INTERNAL_API_KEY;
    if (!apiKey || req.query.key !== apiKey) {
        return res.status(403).send('Forbidden');
    }

    try {
        // Get all member emails with zustellung_email enabled
        const result = await pool.query(`
            SELECT COALESCE(versand_email, email) as email
            FROM members
            WHERE zustellung_email = true
            AND (email IS NOT NULL AND email != '')
            AND status NOT IN ('Ausgetreten', 'Verstorben')
            ORDER BY email
        `);
        const emails = result.rows.map(r => r.email).filter(e => e);

        // Return plain text (one email per line) for Rspamd multimap
        res.type('text/plain').send(emails.join('\n'));
    } catch (error) {
        console.error('Failed to get allowed senders:', error.message);
        res.status(500).send('Internal server error');
    }
});

// Sync mitglieder@fwv-raura.ch alias with all zustellung emails
// DEUTSCH: Manueller Trigger: Synchronisiert den Mailcow-Alias mitglieder@fwv-raura.ch mit allen E-Mail-Zustellungen
app.post('/members/emails/sync-alias', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const DISPATCH_API = process.env.DISPATCH_API || 'http://fwv-api-dispatch:3000';
        const ALIAS_ADDRESS = 'mitglieder@fwv-raura.ch';

        // Get all zustellung emails
        const result = await pool.query(`
            SELECT COALESCE(versand_email, email) as email
            FROM members
            WHERE zustellung_email = true
            AND (email IS NOT NULL AND email != '')
            AND status NOT IN ('Ausgetreten', 'Verstorben')
            ORDER BY email
        `);
        const emails = result.rows.map(r => r.email).filter(e => e);

        if (emails.length === 0) {
            return res.status(400).json({ error: 'No emails with zustellung_email enabled' });
        }

        // Get existing aliases to find the mitglieder alias ID
        // DEUTSCH: API-Key verwenden statt User-Token weiterzuleiten (Service-zu-Service)
        const internalHeaders = process.env.API_KEY
            ? { 'x-api-key': process.env.API_KEY }
            : { 'Authorization': req.headers.authorization };

        const aliasesResponse = await axios.get(`${DISPATCH_API}/mailcow/aliases`, {
            headers: internalHeaders
        });

        const existingAlias = aliasesResponse.data.find(a => a.address === ALIAS_ADDRESS);

        if (existingAlias) {
            // Update existing alias
            await axios.put(`${DISPATCH_API}/mailcow/aliases/${existingAlias.id}`, {
                goto: emails.join(','),
                active: true
            }, {
                headers: internalHeaders
            });
            res.json({
                success: true,
                action: 'updated',
                alias: ALIAS_ADDRESS,
                recipients: emails.length,
                emails: emails
            });
        } else {
            // Create new alias
            await axios.post(`${DISPATCH_API}/mailcow/aliases`, {
                address: ALIAS_ADDRESS,
                goto: emails.join(','),
                active: true
            }, {
                headers: internalHeaders
            });
            res.json({
                success: true,
                action: 'created',
                alias: ALIAS_ADDRESS,
                recipients: emails.length,
                emails: emails
            });
        }
    } catch (error) {
        console.error('Alias sync error:', error.response?.data || error.message);
        res.status(500).json({ error: error.response?.data?.error || error.message });
    }
});

// ============================================
// AUTHENTIK SYNC
// DEUTSCH: Authentik-Synchronisation und Nextcloud-Admin-Verwaltung
// ============================================

// Toggle Nextcloud admin status for a member
// DEUTSCH: Nextcloud-Admin-Rechte für ein Mitglied ein-/ausschalten (via Authentik Admin-Gruppe)
app.post('/members/:id/nextcloud-admin', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { id } = req.params;
        const { enabled } = req.body;

        // Get member's Authentik user ID
        const memberResult = await pool.query(
            'SELECT authentik_user_id, vorname, nachname FROM members WHERE id = $1',
            [id]
        );

        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        }

        const member = memberResult.rows[0];
        if (!member.authentik_user_id) {
            return res.status(400).json({ error: 'Mitglied hat keinen Authentik-Account' });
        }

        let success;
        if (enabled) {
            success = await addUserToAuthentikGroup(member.authentik_user_id, ADMIN_GROUP);
        } else {
            success = await removeUserFromAuthentikGroup(member.authentik_user_id, ADMIN_GROUP);
        }

        if (!success) {
            return res.status(500).json({ error: 'Fehler bei der Authentik-Gruppenanpassung' });
        }

        // Audit log
        await logAudit(pool, 'MEMBER_NEXTCLOUD_ADMIN', null, req.user.email, getClientIp(req), {
            member_id: id,
            member_name: `${member.vorname} ${member.nachname}`,
            nextcloud_admin: enabled
        });

        res.json({
            success: true,
            member_id: id,
            nextcloud_admin: enabled,
            message: enabled ? 'Nextcloud-Admin-Rechte erteilt' : 'Nextcloud-Admin-Rechte entzogen'
        });
    } catch (error) {
        console.error('Nextcloud admin toggle error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// Get Nextcloud admin status for a member
// DEUTSCH: Prüft ob ein Mitglied Nextcloud-Admin-Rechte hat
app.get('/members/:id/nextcloud-admin', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { id } = req.params;

        // Get member's Authentik user ID
        const memberResult = await pool.query(
            'SELECT authentik_user_id FROM members WHERE id = $1',
            [id]
        );

        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        }

        const member = memberResult.rows[0];
        if (!member.authentik_user_id) {
            return res.json({ has_authentik: false, nextcloud_admin: false });
        }

        const isAdmin = await isUserInAuthentikGroup(member.authentik_user_id, ADMIN_GROUP);

        res.json({
            has_authentik: true,
            nextcloud_admin: isAdmin
        });
    } catch (error) {
        console.error('Nextcloud admin check error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// Mapping from functions to Authentik groups (constants defined at top of group section)
// DEUTSCH: Zuordnung von Vereinsfunktionen zu Authentik-Gruppen
const FUNCTION_TO_GROUPS = {
    // Vorstand functions -> Vorstand group
    'präsident': VORSTAND_GROUP,
    'praesident': VORSTAND_GROUP,
    'aktuar': VORSTAND_GROUP,
    'kassier': VORSTAND_GROUP,
    'materialwart': VORSTAND_GROUP,
    'beisitzer': VORSTAND_GROUP,
    'vorstand': VORSTAND_GROUP,
    // Social Media function -> Social Media group
    'social media': SOCIAL_MEDIA_GROUP,
    'social-media': SOCIAL_MEDIA_GROUP,
    'socialmedia': SOCIAL_MEDIA_GROUP,
    // Admin function -> admin group (grants Nextcloud admin rights)
    'admin': ADMIN_GROUP,
};

// Sync Authentik groups based on member's functions
// DEUTSCH: Synchronisiert die Authentik-Gruppenzugehörigkeit basierend auf den Vereinsfunktionen des Mitglieds
async function syncMemberAuthentikGroups(authentikUserId, funktion) {
    if (!authentikUserId) {
        console.warn('No Authentik user ID - skipping group sync');
        return false;
    }

    try {
        // Parse functions (comma-separated)
        const funktionen = funktion ? funktion.split(',').map(f => f.trim().toLowerCase()).filter(f => f) : [];

        // Determine which groups the member should be in
        const shouldBeInGroups = new Set([MITGLIEDER_GROUP]); // Everyone gets Mitglieder

        for (const f of funktionen) {
            for (const [key, groupId] of Object.entries(FUNCTION_TO_GROUPS)) {
                if (f.includes(key)) {
                    shouldBeInGroups.add(groupId);
                }
            }
        }

        // Get current groups from Authentik
        const AUTHENTIK_API_URL = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
        const AUTHENTIK_API_TOKEN = process.env.AUTHENTIK_API_TOKEN;

        if (!AUTHENTIK_API_TOKEN) {
            console.warn('AUTHENTIK_API_TOKEN not configured - skipping group sync');
            return false;
        }

        const userResponse = await axios.get(
            `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUserId}/`,
            { headers: { 'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}` } }
        );

        const currentGroups = new Set(userResponse.data.groups || []);

        // Groups we manage (only sync these, leave others untouched)
        const managedGroups = [MITGLIEDER_GROUP, VORSTAND_GROUP, SOCIAL_MEDIA_GROUP, ADMIN_GROUP];

        // Calculate changes
        let changed = false;
        for (const groupId of managedGroups) {
            const shouldBeIn = shouldBeInGroups.has(groupId);
            const isIn = currentGroups.has(groupId);

            if (shouldBeIn && !isIn) {
                currentGroups.add(groupId);
                changed = true;
                console.log(`Adding user ${authentikUserId} to group ${groupId}`);
            } else if (!shouldBeIn && isIn) {
                currentGroups.delete(groupId);
                changed = true;
                console.log(`Removing user ${authentikUserId} from group ${groupId}`);
            }
        }

        if (changed) {
            await axios.patch(
                `${AUTHENTIK_API_URL}/api/v3/core/users/${authentikUserId}/`,
                { groups: Array.from(currentGroups) },
                {
                    headers: {
                        'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}`,
                        'Content-Type': 'application/json'
                    }
                }
            );
            console.log(`Synced Authentik groups for user ${authentikUserId}: ${Array.from(shouldBeInGroups).join(', ')}`);
            // Neue Mitglieder-Tokens und /auth/member/pruefen sollen die
            // geaenderten Gruppen sofort sehen, nicht erst nach 60 s.
            authentikGruppenFuer.vergessen(authentikUserId);
        }

        return true;
    } catch (error) {
        console.error(`Failed to sync Authentik groups for user ${authentikUserId}:`, error.response?.data || error.message);
        return false;
    }
}

// Toggle Vorstand group status for a member
// DEUTSCH: Vorstand-Gruppenzugehörigkeit für ein Mitglied ein-/ausschalten
app.post('/members/:id/vorstand-group', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { id } = req.params;
        const { enabled } = req.body;

        // Get member's Authentik user ID
        const memberResult = await pool.query(
            'SELECT authentik_user_id, vorname, nachname FROM members WHERE id = $1',
            [id]
        );

        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        }

        const member = memberResult.rows[0];
        if (!member.authentik_user_id) {
            return res.status(400).json({ error: 'Mitglied hat keinen Authentik-Account' });
        }

        let success;
        if (enabled) {
            success = await addUserToAuthentikGroup(member.authentik_user_id, VORSTAND_GROUP);
        } else {
            success = await removeUserFromAuthentikGroup(member.authentik_user_id, VORSTAND_GROUP);
        }

        if (!success) {
            return res.status(500).json({ error: 'Fehler bei der Authentik-Gruppenanpassung' });
        }

        // Audit log
        await logAudit(pool, 'MEMBER_VORSTAND_GROUP', null, req.user.email, getClientIp(req), {
            member_id: id,
            member_name: `${member.vorname} ${member.nachname}`,
            vorstand_group: enabled
        });

        res.json({
            success: true,
            member_id: id,
            vorstand_group: enabled,
            message: enabled ? 'Zur Vorstand-Gruppe hinzugefuegt' : 'Aus Vorstand-Gruppe entfernt'
        });
    } catch (error) {
        console.error('Vorstand group toggle error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// Get Vorstand group status for a member
// DEUTSCH: Prüft ob ein Mitglied in der Vorstand-Gruppe ist
app.get('/members/:id/vorstand-group', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { id } = req.params;

        // Get member's Authentik user ID
        const memberResult = await pool.query(
            'SELECT authentik_user_id FROM members WHERE id = $1',
            [id]
        );

        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        }

        const member = memberResult.rows[0];
        if (!member.authentik_user_id) {
            return res.json({ has_authentik: false, vorstand_group: false });
        }

        const inGroup = await isUserInAuthentikGroup(member.authentik_user_id, VORSTAND_GROUP);

        res.json({
            has_authentik: true,
            vorstand_group: inGroup
        });
    } catch (error) {
        console.error('Vorstand group check error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// Social Media group management
// DEUTSCH: Social-Media-Gruppenzugehörigkeit für ein Mitglied ein-/ausschalten
app.post('/members/:id/social-media-group', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { id } = req.params;
        const { enabled } = req.body;

        const memberResult = await pool.query(
            'SELECT authentik_user_id, vorname, nachname FROM members WHERE id = $1',
            [id]
        );

        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        }

        const member = memberResult.rows[0];
        if (!member.authentik_user_id) {
            return res.status(400).json({ error: 'Mitglied hat keinen Authentik-Account' });
        }

        let success;
        if (enabled) {
            success = await addUserToAuthentikGroup(member.authentik_user_id, SOCIAL_MEDIA_GROUP);
        } else {
            success = await removeUserFromAuthentikGroup(member.authentik_user_id, SOCIAL_MEDIA_GROUP);
        }

        if (!success) {
            return res.status(500).json({ error: 'Fehler bei der Authentik-Gruppenanpassung' });
        }

        await logAudit(pool, 'MEMBER_SOCIAL_MEDIA_GROUP', null, req.user.email, getClientIp(req), {
            member_id: id,
            member_name: `${member.vorname} ${member.nachname}`,
            social_media_group: enabled
        });

        res.json({
            success: true,
            member_id: id,
            social_media_group: enabled,
            message: enabled ? 'Zur Social-Media-Gruppe hinzugefuegt' : 'Aus Social-Media-Gruppe entfernt'
        });
    } catch (error) {
        console.error('Social media group toggle error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// DEUTSCH: Prüft ob ein Mitglied in der Social-Media-Gruppe ist
app.get('/members/:id/social-media-group', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const { id } = req.params;

        const memberResult = await pool.query(
            'SELECT authentik_user_id FROM members WHERE id = $1',
            [id]
        );

        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        }

        const member = memberResult.rows[0];
        if (!member.authentik_user_id) {
            return res.json({ has_authentik: false, social_media_group: false });
        }

        const inGroup = await isUserInAuthentikGroup(member.authentik_user_id, SOCIAL_MEDIA_GROUP);

        res.json({
            has_authentik: true,
            social_media_group: inGroup
        });
    } catch (error) {
        console.error('Social media group check error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// DEUTSCH: Namen vergleichbar machen — Umlaute, Gross-/Kleinschreibung und
// doppelte Leerzeichen sollen keinen Unterschied machen.
//
// Deutsche Umlaute werden ausgeschrieben (ü -> ue), alle anderen Akzente
// nur entfernt (ç -> c, à -> a). Frueher fiel alles ausser é/è/ê einfach
// weg - aus "François Bach" wurde der Benutzername "fran.ois.bach".
function normName(wert) {
    return (wert || '')
        .toLowerCase()
        .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
        .replace(/ß/g, 'ss')
        // Buchstaben, die sich nicht in Grundbuchstabe + Akzent zerlegen
        .replace(/ı/g, 'i').replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/œ/g, 'oe').replace(/ł/g, 'l')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

// DEUTSCH: Sucht einen freien Benutzernamen nach dem Muster vorname.nachname.
// Ist er vergeben (Namensvetter), wird durchnummeriert.
async function freierBenutzername(member, apiUrl, headers) {
    const basis = normName(`${member.vorname} ${member.nachname}`).replace(/ /g, '.');
    for (let i = 0; i < 20; i++) {
        const kandidat = i === 0 ? basis : `${basis}${i + 1}`;
        const belegt = await axios.get(`${apiUrl}/api/v3/core/users/`, {
            params: { username: kandidat }, headers
        });
        if ((belegt.data?.results || []).length === 0) return kandidat;
    }
    // Sehr unwahrscheinlich — dann lieber die Adresse als frueher.
    return member.email;
}

// Sync all members with email to Authentik
// DEUTSCH: Erstellt Authentik-Benutzer für alle Mitglieder die noch nicht synchronisiert sind (Bulk-Sync)
app.post('/members/sync-authentik', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const AUTHENTIK_API_URL = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
        const AUTHENTIK_API_TOKEN = process.env.AUTHENTIK_API_TOKEN;

        if (!AUTHENTIK_API_TOKEN) {
            return res.status(500).json({ error: 'AUTHENTIK_API_TOKEN not configured' });
        }

        // Get all members with email that haven't been synced yet
        // Ohne die E-Mail-Bedingung: Auch Mitglieder ohne Adresse brauchen ein
        // Konto, sonst kommen sie an keine der Anwendungen hinter Authentik.
        const result = await pool.query(`
            SELECT id, vorname, nachname, email, benutzername
            FROM members
            WHERE authentik_user_id IS NULL
            ORDER BY nachname, vorname
        `);

        const members = result.rows;
        const synced = [];
        const errors = [];

        for (const member of members) {
            try {
                const authHeaders = {
                    'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}`,
                    'Content-Type': 'application/json'
                };

                // DEUTSCH: ERST nachsehen, ob zu dieser Adresse schon ein
                // Authentik-Konto existiert.
                //
                // Ohne diese Suche legte der Sync fuer jedes Mitglied ohne
                // authentik_user_id ein NEUES Konto an — auch dann, wenn zu
                // derselben Adresse laengst eines bestand. Ergebnis: zwei
                // Konten, die Anmeldung blieb am alten haengen, gepflegt
                // wurde das neue. Genau so entstand im August 2026 die
                // Dublette stefan.mueller / stefan.mueller.1694.
                let authentikUser = null;
                let verknuepft = false;

                // Ohne E-Mail gibt es nichts zu suchen. Frueher ging die Suche
                // trotzdem raus - mit leerem Begriff lieferte Authentik ALLE
                // Konten, und member.email.toLowerCase() warf auf null. So
                // landeten genau die sieben Mitglieder ohne Adresse bei jedem
                // Lauf in der Fehlerliste und bekamen nie ein Konto.
                const suche = member.email
                    ? await axios.get(
                        `${AUTHENTIK_API_URL}/api/v3/core/users/`,
                        { params: { search: member.email }, headers: authHeaders }
                    )
                    : { data: { results: [] } };
                // E-Mail allein genuegt NICHT: Ehepaare teilen sich hier Adressen,
                // und die Benutzernamen sind irrefuehrend — hinter "franz.kaeslin"
                // steckt Margrits Konto, hinter "reinerberg47" das von Helen.
                // Nur wenn zusaetzlich der Name uebereinstimmt, ist es dieselbe
                // Person; sonst gehoert das Konto dem Partner und es braucht ein
                // eigenes.
                const nameGleich = (a, b) => normName(a) === normName(b);
                const treffer = (suche.data?.results || []).filter(
                    u => (u.email || '').toLowerCase().trim() === member.email.toLowerCase().trim()
                        && nameGleich(u.name, `${member.vorname} ${member.nachname}`)
                );

                if (treffer.length > 0) {
                    // Vorhandenes Konto uebernehmen statt ein zweites anlegen.
                    // Bei mehreren gewinnt das aelteste (kleinste pk) — das ist
                    // erfahrungsgemaess jenes, mit dem sich die Person anmeldet.
                    // Deaktivierte Konten scheiden aus: Wer gesperrt wurde, soll
                    // nicht durch einen Sync stillschweigend wieder angebunden
                    // werden.
                    const aktive = treffer.filter(u => u.is_active !== false);
                    authentikUser = (aktive.length > 0 ? aktive : treffer)
                        .sort((a, b) => a.pk - b.pk)[0];
                    verknuepft = true;

                    if (treffer.length > 1) {
                        console.warn(`[SYNC] ${member.email}: ${treffer.length} Authentik-Konten ` +
                            `(pk ${treffer.map(u => u.pk).join(', ')}) — verknuepft mit pk ${authentikUser.pk}`);
                    }
                }

                // Der Benutzername muss eindeutig sein. Frueher stand hier die
                // E-Mail — bei geteilten Adressen scheiterte das Anlegen des
                // zweiten Kontos daran, und der Fehler blieb unbemerkt.
                const benutzername = authentikUser ? null : await freierBenutzername(
                    member, AUTHENTIK_API_URL, authHeaders);

                const authentikResponse = authentikUser ? { data: authentikUser } : await axios.post(
                    `${AUTHENTIK_API_URL}/api/v3/core/users/`,
                    {
                        username: benutzername,
                        name: `${member.vorname} ${member.nachname}`,
                        // Leer statt null, wie in createAuthentikUser.
                        email: member.email || '',
                        is_active: true,
                        // Gleich in "Mitglieder" - wie createAuthentikUser.
                        // Frueher leer: Das Konto existierte, fehlte aber in
                        // der Gruppe, an der Nextcloud, Kasse & Co. haengen.
                        groups: [MITGLIEDER_GROUP],
                        type: 'internal' // Regular user (not service account)
                    },
                    { headers: authHeaders }
                );

                authentikUser = authentikResponse.data;

                // Update member with Authentik user ID
                await pool.query(`
                    UPDATE members
                    SET authentik_user_id = $1, authentik_synced_at = NOW()
                    WHERE id = $2
                `, [authentikUser.pk.toString(), member.id]);

                // Create default notification preferences
                const notificationTypes = ['shift_reminder', 'event_update', 'newsletter', 'general'];
                for (const type of notificationTypes) {
                    await pool.query(`
                        INSERT INTO notification_preferences (member_id, notification_type, enabled)
                        VALUES ($1, $2, true)
                        ON CONFLICT (member_id, notification_type) DO NOTHING
                    `, [member.id, type]);
                }

                synced.push({
                    member_id: member.id,
                    name: `${member.vorname} ${member.nachname}`,
                    email: member.email,
                    authentik_user_id: authentikUser.pk,
                    // DEUTSCH: "linked" = vorhandenes Konto uebernommen,
                    // "created" = es gab noch keines
                    action: verknuepft ? 'linked' : 'created'
                });

            } catch (error) {
                console.error(`Failed to sync member ${member.email}:`, error.response?.data || error.message);
                errors.push({
                    member_id: member.id,
                    name: `${member.vorname} ${member.nachname}`,
                    email: member.email,
                    error: error.response?.data?.username?.[0] || error.message
                });
            }
        }

        res.json({
            success: true,
            total: members.length,
            synced: synced.length,
            errors: errors.length,
            synced_members: synced,
            error_details: errors
        });

    } catch (error) {
        console.error('Authentik sync error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Sync Authentik groups for all members based on their functions
// DEUTSCH: Synchronisiert die Authentik-Gruppen aller Mitglieder basierend auf ihren Funktionen (Bulk-Gruppen-Sync)
app.post('/members/sync-authentik-groups', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        // Get all members with Authentik user ID
        const result = await pool.query(`
            SELECT id, vorname, nachname, email, funktion, authentik_user_id
            FROM members
            WHERE authentik_user_id IS NOT NULL
            ORDER BY nachname, vorname
        `);

        const members = result.rows;
        const synced = [];
        const errors = [];

        for (const member of members) {
            try {
                const success = await syncMemberAuthentikGroups(member.authentik_user_id, member.funktion);
                if (success) {
                    synced.push({
                        member_id: member.id,
                        name: `${member.vorname} ${member.nachname}`,
                        funktion: member.funktion
                    });
                } else {
                    errors.push({
                        member_id: member.id,
                        name: `${member.vorname} ${member.nachname}`,
                        error: 'Sync returned false'
                    });
                }
            } catch (error) {
                console.error(`Failed to sync groups for member ${member.email}:`, error.message);
                errors.push({
                    member_id: member.id,
                    name: `${member.vorname} ${member.nachname}`,
                    error: error.message
                });
            }
        }

        res.json({
            success: true,
            total: members.length,
            synced: synced.length,
            errors: errors.length,
            synced_members: synced,
            error_details: errors
        });

    } catch (error) {
        console.error('Authentik groups sync error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Sync Vorstand members to Vaultwarden organization
// DEUTSCH: Synchronisiert Vorstand-Mitglieder mit der Vaultwarden-Organisation FWV-Raura
app.post('/members/sync-vaultwarden', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        const results = await syncVorstandToVaultwarden(pool);
        res.json({ success: true, ...results });
    } catch (error) {
        console.error('Vaultwarden sync error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// NOTIFICATION PREFERENCES (Self-service)
// DEUTSCH: Benachrichtigungs-Einstellungen (Schicht-Erinnerung, Event-Updates, Newsletter etc.)
// ============================================

// Note: GET /members/me and PUT /members/me are defined earlier (before /members/:id) to avoid route conflicts

// Get own notification preferences
// DEUTSCH: Eigene Benachrichtigungseinstellungen abrufen
app.get('/members/me/notifications', authenticateToken, async (req, res) => {
    try {
        // Get member ID from email
        const _m = await mitgliedZurAnmeldung(req);
        // Ueber die zentrale Aufloesung: Mitglieder ohne E-Mail
        // werden ueber ihre Kennung oder den Benutzernamen gefunden.
        const memberResult = { rows: _m ? [_m] : [] };

        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Member profile not found' });
        }

        const memberId = memberResult.rows[0].id;

        // Get notification preferences
        const result = await pool.query(
            'SELECT * FROM notification_preferences WHERE member_id = $1 ORDER BY notification_type',
            [memberId]
        );

        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// DEUTSCH: Geraete der Mitglieder-App (src/app-geraete.js, Tabelle
// app_geraete): welche Version auf welchem Geraet? Die App meldet sich
// einmal pro Start; der Vorstand sieht die Liste unter GET /vorstand/app-geraete.
// Neuste Version: env APP_NEUSTE_VERSION, sonst hoechste Android-Meldung.
const appGeraeteDienst = appGeraete({ pool });
appGeraeteDienst.tabelleAnlegen().catch(e => console.error('app_geraete anlegen:', e.message));

// Body: { geraet_id, plattform, quelle?, app_version?, build_nummer?,
// os_version?, geraet_modell? }. Nur Mitglieder (externe Organisatoren
// haben kein Mitgliederkonto -> 404).
app.post('/members/me/geraet', authenticateToken, async (req, res) => {
    try {
        const { werte, fehler } = geraetAusEingabe(req.body);
        if (fehler) return res.status(400).json({ error: fehler });
        const m = await mitgliedZurAnmeldung(req);
        if (!m) return res.status(404).json({ error: 'Member profile not found' });
        await appGeraeteDienst.melden(m.id, werte);
        res.json({ success: true });
    } catch (error) {
        console.error('POST /members/me/geraet:', error.message);
        res.status(500).json({ error: 'Geraet konnte nicht gespeichert werden' });
    }
});

app.get('/vorstand/app-geraete', authenticateAny, requireRole('vorstand', 'admin'), async (req, res) => {
    try {
        res.json(await appGeraeteDienst.liste());
    } catch (error) {
        console.error('GET /vorstand/app-geraete:', error.message);
        res.status(500).json({ error: 'Geraete konnten nicht gelesen werden' });
    }
});

// DEUTSCH: FCM-Token-Registrierung (api-members v0.23.0+) — Mitglieder-App
// ruft das beim Login + bei Token-Refresh auf, damit der Server Push-
// Notifications an dieses Geraet senden kann.
//
// Tabelle wird inline angelegt (idempotent), damit kein separates Migration-File
// noetig ist. UNIQUE(member_id, token) → Re-Login speichert nichts doppelt.
app.post('/members/me/fcm-token', authenticateToken, async (req, res) => {
    try {
        const { token, device_id, platform } = req.body || {};
        if (!token || typeof token !== 'string') {
            return res.status(400).json({ error: 'token erforderlich' });
        }

        // Get member ID from email
        const _m = await mitgliedZurAnmeldung(req);
        // Ueber die zentrale Aufloesung: Mitglieder ohne E-Mail
        // werden ueber ihre Kennung oder den Benutzernamen gefunden.
        const memberResult = { rows: _m ? [_m] : [] };
        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Member profile not found' });
        }
        const memberId = memberResult.rows[0].id;

        // Tabelle anlegen falls noch nicht vorhanden (idempotent)
        await pool.query(`
            CREATE TABLE IF NOT EXISTS fcm_tokens (
                id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                member_id UUID REFERENCES members(id) ON DELETE CASCADE,
                token TEXT NOT NULL,
                device_id VARCHAR(255),
                platform VARCHAR(20) DEFAULT 'android',
                created_at TIMESTAMP DEFAULT NOW(),
                updated_at TIMESTAMP DEFAULT NOW(),
                UNIQUE(member_id, token)
            );
            CREATE INDEX IF NOT EXISTS idx_fcm_tokens_member ON fcm_tokens(member_id);
        `);

        // Upsert: gleicher token + member_id => updated_at refresh
        await pool.query(`
            INSERT INTO fcm_tokens (member_id, token, device_id, platform)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (member_id, token) DO UPDATE
              SET device_id = COALESCE($3, fcm_tokens.device_id),
                  platform = COALESCE($4, fcm_tokens.platform),
                  updated_at = NOW()
        `, [memberId, token, device_id || null, platform || 'android']);

        // Ab App 1.0.36: die App baut Tiefkuehler-Alarme selbst (Knopf
        // "Ich gehe schauen") und braucht dafuer reine Daten-Pushes.
        await pool.query('ALTER TABLE fcm_tokens ADD COLUMN IF NOT EXISTS alarm_knopf BOOLEAN NOT NULL DEFAULT false');
        await pool.query('UPDATE fcm_tokens SET alarm_knopf = $3 WHERE member_id = $1 AND token = $2',
            [memberId, token, req.body.alarm_knopf === true]);

        // Ab App 1.0.24 kommen Version, Quelle usw. mit (src/app-geraete.js).
        // Nur Beiwerk: ein Fehler dort laesst die Token-Anmeldung gelingen.
        const geraet = geraetAusFcmEingabe(req.body);
        if (geraet) await appGeraeteDienst.leiseMelden(memberId, geraet);

        res.json({ success: true });
    } catch (error) {
        console.error('/members/me/fcm-token error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Web-Push (mein.html): oeffentlicher VAPID-Schluessel fuer das Abo im
// Browser. Das Abo selbst meldet die App wie ein FCM-Token an (platform web).
// Unter /members: /push auf api.fwv-raura.ch gehoert api-events (Traefik).
app.get('/members/me/web-push-schluessel', authenticateToken, async (req, res) => {
    try {
        res.json({ schluessel: await pushVersand.oeffentlicherSchluessel() });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Desktop-Programm: neue Mitteilungen fuer dieses Geraet abholen (danach
// geleert). ?token= ist die Geraete-Kennung, angemeldet mit platform desktop.
app.get('/members/me/push-postfach', authenticateToken, async (req, res) => {
    try {
        const token = String(req.query.token || '');
        if (!token) return res.status(400).json({ error: 'token erforderlich' });
        const m = await mitgliedZurAnmeldung(req);
        if (!m) return res.status(404).json({ error: 'Member profile not found' });
        const liste = await pushVersand.abholen(m.id, token);
        if (!liste) return res.status(404).json({ error: 'Geraet nicht angemeldet' });
        res.json({ mitteilungen: liste });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// DEUTSCH: FCM-Token abmelden — die Mitglieder-App ruft das beim Abmelden auf,
// damit auf diesem Geraet keine Push-Nachrichten fuer das bisherige Konto mehr
// ankommen. Body: { token } (alternativ ?token=). Loescht nur die Zeile dieses
// Mitglieds mit genau diesem Token. Idempotent: ein unbekannter Token (oder
// eine noch nicht angelegte Tabelle) ist kein Fehler.
app.delete('/members/me/fcm-token', authenticateToken, async (req, res) => {
    try {
        const token = (req.body && req.body.token) || req.query.token;
        if (!token || typeof token !== 'string') {
            return res.status(400).json({ error: 'token erforderlich' });
        }

        const _m = await mitgliedZurAnmeldung(req);
        if (!_m) {
            return res.status(404).json({ error: 'Member profile not found' });
        }

        let removed = 0;
        try {
            const result = await pool.query(
                'DELETE FROM fcm_tokens WHERE member_id = $1 AND token = $2',
                [_m.id, token]
            );
            removed = result.rowCount || 0;
        } catch (dbErr) {
            // 42P01 = Tabelle existiert nicht: dann gibt es auch nichts zu loeschen.
            if (dbErr.code !== '42P01') throw dbErr;
        }

        res.json({ success: true, removed });
    } catch (error) {
        console.error('DELETE /members/me/fcm-token error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Update notification preferences
// DEUTSCH: Eigene Benachrichtigungseinstellungen aktualisieren
app.put('/members/me/notifications', authenticateToken, async (req, res) => {
    try {
        const { preferences } = req.body; // Array of { notification_type, enabled, alternative_email }

        if (!Array.isArray(preferences)) {
            return res.status(400).json({ error: 'preferences must be an array' });
        }

        // Get member ID from email
        const _m = await mitgliedZurAnmeldung(req);
        // Ueber die zentrale Aufloesung: Mitglieder ohne E-Mail
        // werden ueber ihre Kennung oder den Benutzernamen gefunden.
        const memberResult = { rows: _m ? [_m] : [] };

        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Member profile not found' });
        }

        const memberId = memberResult.rows[0].id;

        // Update each preference
        for (const pref of preferences) {
            await pool.query(`
                INSERT INTO notification_preferences (member_id, notification_type, enabled, alternative_email)
                VALUES ($1, $2, $3, $4)
                ON CONFLICT (member_id, notification_type)
                DO UPDATE SET
                    enabled = $3,
                    -- Bestehende alternative_email NICHT leeren, wenn der Client sie
                    -- nicht mitschickt (die App sendet nur enabled) — COALESCE behaelt sie.
                    alternative_email = COALESCE($4, notification_preferences.alternative_email),
                    updated_at = NOW()
            `, [memberId, pref.notification_type, pref.enabled, pref.alternative_email || null]);
        }

        // Return updated preferences
        const result = await pool.query(
            'SELECT * FROM notification_preferences WHERE member_id = $1 ORDER BY notification_type',
            [memberId]
        );

        res.json(result.rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// FUNCTION EMAIL PASSWORD CHANGE
// DEUTSCH: Passwort-Änderung für Funktions-E-Mail-Adressen (z.B. praesident@, aktuar@)
// ============================================

// Map functions to email addresses
// DEUTSCH: Zuordnung von Vereinsfunktionen zu offiziellen E-Mail-Adressen
const FUNCTION_EMAIL_MAP = {
    'Präsident': 'praesident@fwv-raura.ch',
    'Praesident': 'praesident@fwv-raura.ch',
    'Aktuar': 'aktuar@fwv-raura.ch',
    'Kassier': 'kassier@fwv-raura.ch',
    'Beisitzer': 'beisitzer@fwv-raura.ch',
    'Beisitzerin': 'beisitzer@fwv-raura.ch',
    'Materialwart': 'materialwart@fwv-raura.ch',
    'Admin': 'admin@fwv-raura.ch',
    'Social Media': 'social-media@fwv-raura.ch',
    'Social-Media': 'social-media@fwv-raura.ch',
    'SocialMedia': 'social-media@fwv-raura.ch'
};

// Change function email password (self-service)
// DEUTSCH: Passwort der eigenen Funktions-E-Mail ändern (Mailcow), speichert verschlüsseltes Passwort für geteilten Zugang
app.put('/members/me/function-email-password', authenticateToken, async (req, res) => {
    try {
        const { password, email: targetEmail } = req.body;

        if (!password || password.length < 8) {
            return res.status(400).json({ error: 'Passwort muss mindestens 8 Zeichen lang sein' });
        }

        // Get member with function
        const _m = await mitgliedZurAnmeldung(req);
        // Ueber die zentrale Aufloesung: Mitglieder ohne E-Mail
        // werden ueber ihre Kennung oder den Benutzernamen gefunden.
        const memberResult = { rows: _m ? [_m] : [] };

        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        }

        const member = memberResult.rows[0];
        const funktion = member.funktion;

        if (!funktion) {
            return res.status(403).json({ error: 'Sie haben keine Funktion mit E-Mail-Adresse' });
        }

        // Parse multiple functions (comma-separated)
        const funktionen = funktion.split(',').map(f => f.trim()).filter(f => f);
        const allowedEmails = funktionen
            .filter(f => FUNCTION_EMAIL_MAP[f])
            .map(f => FUNCTION_EMAIL_MAP[f]);

        if (allowedEmails.length === 0) {
            return res.status(403).json({ error: 'Sie haben keine Funktion mit E-Mail-Adresse' });
        }

        // Determine which email to change
        let functionEmail;
        if (targetEmail) {
            // Validate user has access to this specific email
            if (!allowedEmails.includes(targetEmail)) {
                return res.status(403).json({ error: 'Sie haben keinen Zugriff auf diese E-Mail-Adresse' });
            }
            functionEmail = targetEmail;
        } else {
            // Backward compatibility: use first email
            functionEmail = allowedEmails[0];
        }

        // Call Mailcow API via dispatch service
        const DISPATCH_API = process.env.DISPATCH_API_URL || 'http://api-dispatch:3000';

        const mailcowResponse = await fetch(`${DISPATCH_API}/mailcow/mailboxes/${encodeURIComponent(functionEmail)}`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': process.env.API_KEY || ''
            },
            body: JSON.stringify({ password })
        });

        if (!mailcowResponse.ok) {
            const errorData = await mailcowResponse.json().catch(() => ({}));
            console.error('Mailcow password change failed:', mailcowResponse.status, errorData);
            throw new Error(errorData.error || 'Passwortänderung fehlgeschlagen');
        }

        // Save encrypted password for shared mailbox access
        const encryptedPassword = encryptPassword(password);
        await pool.query(`
            INSERT INTO shared_mailbox_passwords (email, encrypted_password, updated_at, updated_by)
            VALUES ($1, $2, NOW(), $3)
            ON CONFLICT (email)
            DO UPDATE SET encrypted_password = $2, updated_at = NOW(), updated_by = $3
        `, [functionEmail, encryptedPassword, member.id]);

        // Log the change with real client IP
        await logAudit(pool, 'FUNCTION_EMAIL_PASSWORD_CHANGED', member.id, req.user.email, getClientIp(req), {
            function_email: functionEmail,
            funktion
        });

        res.json({ success: true, message: 'Passwort erfolgreich geändert' });

    } catch (error) {
        console.error('Function email password change error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// NEXTCLOUD GROUPFOLDERS API
// DEUTSCH: Nextcloud-Gruppenordner-Zugriff (zeigt dem Benutzer seine verfügbaren Cloud-Ordner)
// ============================================

// DEUTSCH: Holt alle Nextcloud-Gruppenordner, die für die angegebenen Gruppen zugänglich sind
async function getNextcloudGroupFolders(userGroups) {
    if (!NEXTCLOUD_PASSWORD) {
        console.warn('NEXTCLOUD_PASSWORD not configured');
        return [];
    }

    try {
        const response = await fetch(
            `${NEXTCLOUD_URL}/index.php/apps/groupfolders/folders`,
            {
                headers: {
                    'Authorization': `Basic ${Buffer.from(`${NEXTCLOUD_USER}:${NEXTCLOUD_PASSWORD}`).toString('base64')}`,
                    'OCS-APIRequest': 'true',
                    'Accept': 'application/json'
                }
            }
        );

        if (!response.ok) {
            console.error('Nextcloud GroupFolders API error:', response.status);
            return [];
        }

        const data = await response.json();
        const folders = data.ocs?.data || {};

        // Convert object to array and filter by user groups
        // The API returns groups as hash IDs, but we have group names like "vorstand"
        // So we need to use group_details to get the display names
        return Object.values(folders)
            .filter(folder => {
                const groupDetails = folder.group_details || {};
                // Get display names of all groups that have access to this folder
                const folderGroupNames = Object.values(groupDetails)
                    .map(g => g.displayName?.toLowerCase())
                    .filter(Boolean);
                // Check if any of the user's groups match
                return userGroups.some(ug =>
                    folderGroupNames.includes(ug.toLowerCase()) ||
                    folderGroupNames.some(fg => fg.includes(ug.toLowerCase()))
                );
            })
            .map(folder => {
                const groupDetails = folder.group_details || {};
                const groupNames = Object.values(groupDetails)
                    .map(g => g.displayName)
                    .filter(Boolean);
                return {
                    id: folder.id,
                    name: folder.mount_point,
                    quota: folder.quota,
                    size: folder.size,
                    groups: groupNames,
                    acl: folder.acl
                };
            });
    } catch (error) {
        console.error('Nextcloud GroupFolders fetch error:', error.message);
        return [];
    }
}

// ============================================
// USER ACCESSES ENDPOINT
// DEUTSCH: Zeigt dem Benutzer alle seine Zugänge (E-Mail, Nextcloud, Systeme, Events)
// ============================================

// Get all accesses for the current user
// DEUTSCH: Sammelt alle Zugänge eines Mitglieds: Funktions-E-Mails, Nextcloud-Ordner, System-Zugänge und Organisator-Events
// ---------------------------------------------------------------------------
// Blick auf den Bildschirm im Roten Schopf (noVNC)
//
// Zwei Stufen, und die Trennung liegt auf dem Laptop selbst: Dort laufen
// zwei x11vnc-Dienste mit eigenen Passwoertern — 5900 nur zuschauen, 5901
// mit Steuerung. Wer den Zuschau-Link weitergibt, gibt damit keine
// Steuerung weiter.
//
// Dieser Endpunkt entscheidet, WELCHES Passwort jemand bekommt. Er gibt
// das Passwort fuer die Steuerung nur an Vorstand und Administration
// heraus — die Entscheidung faellt hier im Backend und nicht in der
// Oberflaeche, wo sie sich umgehen liesse.
app.get('/members/me/bildschirm', authenticateToken, async (req, res) => {
    try {
        const member = await mitgliedAusToken(req, res);
        if (!member) return;

        // Die Rollen stecken in den Gruppen des Anmelde-Tokens — dieselbe
        // Quelle, die requireRole im ganzen uebrigen Backend benutzt.
        // Gross-/Kleinschreibung ist in Authentik uneinheitlich ("Vorstand",
        // aber "admin"), deshalb wird hier verglichen, nicht gematcht.
        const gruppen = (req.user.groups || []).map(g => String(g).toLowerCase());
        const darfSteuern = gruppen.includes('vorstand') || gruppen.includes('admin');

        const schauen = process.env.VNC_PASSWORT_SCHAUEN || '';
        const steuern = process.env.VNC_PASSWORT_STEUERN || '';

        if (!schauen) {
            return res.status(503).json({ error: 'Bildschirmzugriff ist nicht eingerichtet' });
        }

        // autoconnect+resize: der Betrachter soll nichts einstellen muessen,
        // und 1280x800 vom Laptop passt sonst auf keinem Handy aufs Bild.
        const parameter = 'autoconnect=true&resize=scale&reconnect=true';

        res.json({
            schauen: {
                url: `/bildschirm/vnc.html?${parameter}&password=${encodeURIComponent(schauen)}`,
                beschreibung: 'Zuschauen, ohne eingreifen zu koennen'
            },
            steuern: darfSteuern && steuern ? {
                url: `/bildschirm-steuern/vnc.html?${parameter}&password=${encodeURIComponent(steuern)}`,
                beschreibung: 'Mit Tastatur und Maus eingreifen'
            } : null
        });
    } catch (error) {
        console.error('GET /members/me/bildschirm:', error.message);
        res.status(500).json({ error: 'Bildschirmzugriff konnte nicht geladen werden' });
    }
});

// ---------------------------------------------------------------------------
// VPN-Zugaenge (WireGuard) zur Selbstbedienung
//
// Der Weg dahin: Diese API fasst den Netzwerkstapel NICHT selbst an — sie
// laeuft in einem Container und kaeme an die WireGuard-Schnittstelle des
// Servers ohnehin nicht heran. Stattdessen ruft sie wg-agent auf, einen
// schmalen Dienst auf dem Server, der nur an 172.18.0.1 lauscht und den
// Kopf X-Internal-Key verlangt. So braucht kein Container erweiterte Rechte.
//
// Jeder Zugang traegt ein Praefix aus der Mitglieder-Kennung. Damit ist ohne
// zusaetzliche Tabelle klar, wem er gehoert — und ein Mitglied kann keinen
// fremden Zugang loeschen, weil das Praefix beim Entfernen geprueft wird.
const WG_AGENT = process.env.WG_AGENT_URL || 'http://172.18.0.1:8787';
const VPN_MAX_PRO_MITGLIED = 5;

function vpnPraefix(memberId) {
    // UUID auf acht Zeichen kuerzen: eindeutig genug fuer einen Verein und
    // kurz genug, dass daneben noch ein Geraetename Platz hat.
    return 'm' + String(memberId).replace(/-/g, '').slice(0, 8);
}

async function agentAufruf(methode, pfad, daten) {
    return axios({
        method: methode,
        url: WG_AGENT + pfad,
        data: daten,
        headers: { 'X-Internal-Key': process.env.INTERNAL_API_KEY || '' },
        timeout: 15000,
        validateStatus: () => true
    });
}

async function mitgliedAusToken(req, res) {
    // Ueber mitgliedZurAnmeldung statt direkt ueber die E-Mail: Mitglieder
    // ohne E-Mail-Adresse werden sonst nie gefunden.
    const m = await mitgliedZurAnmeldung(req);
    if (!m) {
        res.status(404).json({ error: 'Mitglied nicht gefunden' });
        return null;
    }
    return m;
}

// Eigene Zugaenge auflisten
app.get('/members/me/vpn', authenticateToken, async (req, res) => {
    try {
        const member = await mitgliedAusToken(req, res);
        if (!member) return;
        const praefix = vpnPraefix(member.id) + '-';

        const antwort = await agentAufruf('get', '/peers');
        if (antwort.status !== 200) {
            return res.status(502).json({ error: 'VPN-Dienst nicht erreichbar' });
        }
        const eigene = (antwort.data || [])
            .filter(z => z.name.startsWith(praefix))
            .map(z => ({
                name: z.name,
                geraet: z.name.slice(praefix.length),
                adresse: z.adresse,
                // 0 = noch nie verbunden
                zuletzt: z.zuletzt ? new Date(z.zuletzt * 1000).toISOString() : null
            }));
        res.json(eigene);
    } catch (error) {
        console.error('GET /members/me/vpn:', error.message);
        res.status(500).json({ error: 'VPN-Zugaenge konnten nicht geladen werden' });
    }
});

// Neuen Zugang anlegen
app.post('/members/me/vpn', authenticateToken, async (req, res) => {
    try {
        const member = await mitgliedAusToken(req, res);
        if (!member) return;

        const geraet = String(req.body.geraet || '').trim().toLowerCase()
            .replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
        if (geraet.length < 2 || geraet.length > 20) {
            return res.status(400).json({ error: 'Geraetename: 2 bis 20 Zeichen, Buchstaben und Ziffern' });
        }

        const praefix = vpnPraefix(member.id) + '-';

        // Obergrenze je Mitglied: das Tunnelnetz hat rund 150 Adressen, und
        // niemand braucht unbegrenzt viele Geraete.
        const liste = await agentAufruf('get', '/peers');
        if (liste.status === 200) {
            const eigene = (liste.data || []).filter(z => z.name.startsWith(praefix));
            if (eigene.length >= VPN_MAX_PRO_MITGLIED) {
                return res.status(400).json({
                    error: `Mehr als ${VPN_MAX_PRO_MITGLIED} Zugaenge sind nicht vorgesehen. Bitte einen alten entfernen.`
                });
            }
            if (eigene.some(z => z.name === praefix + geraet)) {
                return res.status(400).json({ error: 'Ein Zugang mit diesem Geraetenamen existiert bereits' });
            }
        }

        const antwort = await agentAufruf('post', '/peers', { name: praefix + geraet });
        if (antwort.status !== 201) {
            const grund = (antwort.data && antwort.data.fehler) || 'unbekannt';
            return res.status(502).json({ error: 'Zugang konnte nicht angelegt werden: ' + grund });
        }

        // Die Konfiguration enthaelt den privaten Schluessel und wird bewusst
        // NUR hier, genau einmal, herausgegeben. Der Server speichert sie zwar
        // unter /etc/wireguard/clients, die API liefert sie aber kein zweites
        // Mal aus — wer sie verliert, legt einen neuen Zugang an.
        res.status(201).json({
            name: antwort.data.name,
            geraet,
            adresse: antwort.data.adresse,
            konfiguration: antwort.data.konfiguration
        });
    } catch (error) {
        console.error('POST /members/me/vpn:', error.message);
        res.status(500).json({ error: 'Zugang konnte nicht angelegt werden' });
    }
});

// Eigenen Zugang entfernen
app.delete('/members/me/vpn/:name', authenticateToken, async (req, res) => {
    try {
        const member = await mitgliedAusToken(req, res);
        if (!member) return;

        const name = String(req.params.name || '').toLowerCase();
        const praefix = vpnPraefix(member.id) + '-';
        // Der Kern der Zugriffspruefung: ohne passendes Praefix gehoert der
        // Zugang jemand anderem.
        if (!name.startsWith(praefix)) {
            return res.status(403).json({ error: 'Dieser Zugang gehoert nicht zu Ihrem Konto' });
        }

        const antwort = await agentAufruf('delete', '/peers/' + encodeURIComponent(name));
        if (antwort.status !== 200) {
            return res.status(404).json({ error: 'Zugang nicht gefunden' });
        }
        res.json({ success: true });
    } catch (error) {
        console.error('DELETE /members/me/vpn:', error.message);
        res.status(500).json({ error: 'Zugang konnte nicht entfernt werden' });
    }
});

// ---------------------------------------------------------------------------
// Kiosk im Roten Schopf — Playlists, Sender, Musikbibliothek
//
// Wer was macht:
//
//   Der Laptop meldet, welche Titel er hat (POST /kiosk/bibliothek) und holt
//   sich, was gespielt werden soll (GET /kiosk/daten). Beides mit einem
//   Schluessel, nicht mit einem Mitgliederkonto — der Laptop steht im
//   Festbetrieb ohne angemeldete Person da.
//
//   Mitglieder stellen im Mitgliederbereich zusammen, was auf dem Laptop
//   landet. Sie sehen die Bibliothek, die der Laptop gemeldet hat, und
//   bauen daraus Playlists.
//
// Warum die Bibliothek hier liegt und nicht im Browser zusammengesucht wird:
// Die Musik liegt auf dem Laptop im Roten Schopf, nicht auf dem Server. Ohne
// diese Meldung wuesste der Mitgliederbereich nicht, welche Titel es zur
// Auswahl gibt, und man muesste Dateinamen abtippen.
// ---------------------------------------------------------------------------

// Tabellen anlegen, falls noch nicht vorhanden. Wie im uebrigen Backend
// idempotent beim ersten Zugriff, nicht ueber ein Migrationswerkzeug.
async function kioskTabellen() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS kiosk_sender (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            name VARCHAR(120) NOT NULL,
            url TEXT NOT NULL,
            sortierung INT DEFAULT 0,
            erstellt_von UUID REFERENCES members(id) ON DELETE SET NULL,
            erstellt_am TIMESTAMP DEFAULT NOW()
        );
        -- Senderlogo aus radio-browser.info, im Hintergrund nachgetragen
        -- (src/sender-logo.js). NULL: keines gefunden, die App zeigt ein Symbol.
        ALTER TABLE kiosk_sender ADD COLUMN IF NOT EXISTS logo_url TEXT;

        -- Was der Laptop an Musik hat. Der Pfad ist der Schluessel, weil MPD
        -- Titel ueber genau diesen Pfad anspricht.
        CREATE TABLE IF NOT EXISTS kiosk_titel (
            pfad TEXT PRIMARY KEY,
            interpret VARCHAR(250),
            titel VARCHAR(250),
            gemeldet_am TIMESTAMP DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_kiosk_titel_suche
            ON kiosk_titel (lower(interpret), lower(titel));

        CREATE TABLE IF NOT EXISTS kiosk_playlists (
            id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
            name VARCHAR(120) NOT NULL UNIQUE,
            erstellt_von UUID REFERENCES members(id) ON DELETE SET NULL,
            erstellt_am TIMESTAMP DEFAULT NOW(),
            geaendert_am TIMESTAMP DEFAULT NOW()
        );

        -- Kein Fremdschluessel auf kiosk_titel: Verschwindet eine Datei vom
        -- Laptop, soll die Playlist bestehen bleiben und den Titel nur nicht
        -- mehr abspielen. Ein CASCADE wuerde hier still Playlists ausduennen.
        CREATE TABLE IF NOT EXISTS kiosk_playlist_titel (
            playlist_id UUID REFERENCES kiosk_playlists(id) ON DELETE CASCADE,
            pfad TEXT NOT NULL,
            sortierung INT NOT NULL,
            PRIMARY KEY (playlist_id, pfad)
        );
    `);
}

// Der Laptop weist sich mit einem Schluessel aus, nicht mit einem Konto.
function kioskSchluessel(req, res, next) {
    const schluessel = req.headers['x-kiosk-key'];
    if (!process.env.KIOSK_KEY || schluessel !== process.env.KIOSK_KEY) {
        return res.status(401).json({ error: 'Kein gueltiger Kiosk-Schluessel' });
    }
    next();
}

// --- Was der Laptop ruft ---------------------------------------------------

// Der Laptop meldet seine Musikbibliothek. Vollstaendig, nicht als Zuwachs:
// So verschwinden geloeschte Dateien auch aus der Auswahl im
// Mitgliederbereich, statt dort ewig als tote Eintraege zu stehen.
app.post('/kiosk/bibliothek', kioskSchluessel, express.json({ limit: '4mb' }), async (req, res) => {
    const client = await pool.connect();
    try {
        await kioskTabellen();
        const titel = Array.isArray(req.body?.titel) ? req.body.titel : [];
        if (!titel.length) {
            return res.status(400).json({ error: 'Keine Titel uebermittelt' });
        }

        await client.query('BEGIN');
        // Erst leeren, dann fuellen — in einer Transaktion, damit der
        // Mitgliederbereich nie eine halb gefuellte Bibliothek sieht.
        await client.query('DELETE FROM kiosk_titel');
        for (const t of titel) {
            const pfad = String(t?.pfad || '').slice(0, 2000);
            if (!pfad) continue;
            await client.query(
                'INSERT INTO kiosk_titel (pfad, interpret, titel) VALUES ($1, $2, $3) ' +
                'ON CONFLICT (pfad) DO NOTHING',
                [pfad, String(t?.interpret || '').slice(0, 250) || null,
                 String(t?.titel || '').slice(0, 250) || null]
            );
        }
        await client.query('COMMIT');

        const anzahl = await pool.query('SELECT COUNT(*)::int AS n FROM kiosk_titel');
        res.json({ success: true, titel: anzahl.rows[0].n });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('POST /kiosk/bibliothek:', error.message);
        res.status(500).json({ error: 'Bibliothek konnte nicht uebernommen werden' });
    } finally {
        client.release();
    }
});

// Alles, was der Laptop zum Abspielen braucht, in einem Zug. Ein Aufruf statt
// mehrerer: Bricht die Verbindung mittendrin ab, hat der Laptop entweder den
// alten oder den neuen Stand, nie eine Mischung.
app.get('/kiosk/daten', kioskSchluessel, async (req, res) => {
    try {
        await kioskTabellen();

        const playlists = await pool.query(`
            SELECT p.name,
                   COALESCE(
                       json_agg(t.pfad ORDER BY t.sortierung)
                       FILTER (WHERE t.pfad IS NOT NULL),
                       '[]'
                   ) AS titel
            FROM kiosk_playlists p
            LEFT JOIN kiosk_playlist_titel t ON t.playlist_id = p.id
            GROUP BY p.id, p.name
            ORDER BY p.name
        `);

        const sender = await pool.query(
            'SELECT name, url FROM kiosk_sender ORDER BY sortierung, name'
        );

        res.json({ playlists: playlists.rows, sender: sender.rows });
    } catch (error) {
        console.error('GET /kiosk/daten:', error.message);
        res.status(500).json({ error: 'Kiosk-Daten konnten nicht geladen werden' });
    }
});

// Zugang zu den Bestellansichten fuer den Kiosk (Bar und Kasse).
//
// Die Schirme im Vereinslokal gehoeren keiner Person — dort meldet sich
// niemand an, und niemand soll es muessen. Sie bekommen deshalb denselben
// Zugang wie Kasse und Kueche ueberall sonst: das gemeinsame Passwort, das
// das Bestellsystem woechentlich selbst rotiert.
//
// Der Tausch passiert hier und nicht auf dem Laptop. So liegt das Passwort
// nie auf dem Geraet im Vereinslokal; der Laptop kennt nur seinen
// KIOSK_KEY und bekommt eine fertige Adresse zurueck.
//
// Das Token laeuft 30 Tage. Der Laptop holt es sich neu, wenn er es
// braucht — eine Rotation faellt damit nicht auf.
app.get('/kiosk/bestellsystem', kioskSchluessel, async (req, res) => {
    const ORDER_URL = process.env.ORDER_INTERNAL_URL || 'http://order-backend:3000';
    const ORDER_API_KEY = process.env.ORDER_API_KEY;
    if (!ORDER_API_KEY) {
        return res.status(503).json({ error: 'Bestellsystem ist nicht angebunden' });
    }
    try {
        const zugang = await axios.get(`${ORDER_URL}/api/internal/pos-credential`, {
            headers: { 'X-Order-API-Key': ORDER_API_KEY },
            timeout: 5000
        });
        const anmeldung = await axios.post(`${ORDER_URL}/api/auth/login`,
            { password: zugang.data.password }, { timeout: 5000 });

        // Ein Token fuer beide: Es ist dasselbe gemeinsame Konto, und ein
        // zweiter Anmeldevorgang brachte nichts ausser einer weiteren
        // Gelegenheit zu scheitern.
        const token = encodeURIComponent(anmeldung.data.token);
        res.json({
            bar: 'https://kitchen.fwv-raura.ch/?station=bar&token=' + token,
            kasse: 'https://order.fwv-raura.ch/?token=' + token
        });
    } catch (error) {
        console.error('GET /kiosk/bestellsystem:', error.message);
        res.status(502).json({ error: 'Bestellsystem antwortet nicht' });
    }
});

// --- Was der Mitgliederbereich ruft ----------------------------------------

// Die Bibliothek zum Durchsuchen. Ohne Suchbegriff kommen nicht alle 1153
// Titel: Diese Liste wandert sonst bei jedem Oeffnen der Seite ueber die
// Leitung, und niemand scrollt durch 1153 Zeilen.
// Die ganze Sammlung - fuer "Alle Titel" im Player der App (das Handy als
// Ersatz fuer den Laptop). Nur Pfad und Tags, rund 100 Bytes pro Titel.
app.get('/kiosk/bibliothek/alle', authenticateToken, async (req, res) => {
    try {
        await kioskTabellen();
        const alle = await pool.query(
            'SELECT pfad, interpret, titel FROM kiosk_titel ORDER BY lower(interpret), lower(titel)'
        );
        res.json(alle.rows);
    } catch (error) {
        console.error('GET /kiosk/bibliothek/alle:', error.message);
        res.status(500).json({ error: 'Sammlung konnte nicht geladen werden' });
    }
});

app.get('/kiosk/bibliothek', authenticateToken, async (req, res) => {
    try {
        await kioskTabellen();
        const suche = String(req.query.suche || '').trim();
        const grenze = Math.min(parseInt(req.query.grenze, 10) || 100, 500);

        if (!suche) {
            const gesamt = await pool.query('SELECT COUNT(*)::int AS n FROM kiosk_titel');
            const anfang = await pool.query(
                'SELECT pfad, interpret, titel FROM kiosk_titel ' +
                'ORDER BY lower(interpret), lower(titel) LIMIT $1', [grenze]
            );
            return res.json({ gesamt: gesamt.rows[0].n, titel: anfang.rows });
        }

        const muster = '%' + suche.toLowerCase() + '%';
        const treffer = await pool.query(
            'SELECT pfad, interpret, titel FROM kiosk_titel ' +
            'WHERE lower(coalesce(interpret, \'\')) LIKE $1 ' +
            '   OR lower(coalesce(titel, \'\')) LIKE $1 ' +
            '   OR lower(pfad) LIKE $1 ' +
            'ORDER BY lower(interpret), lower(titel) LIMIT $2',
            [muster, grenze]
        );
        const gesamt = await pool.query('SELECT COUNT(*)::int AS n FROM kiosk_titel');
        res.json({ gesamt: gesamt.rows[0].n, titel: treffer.rows });
    } catch (error) {
        console.error('GET /kiosk/bibliothek:', error.message);
        res.status(500).json({ error: 'Bibliothek konnte nicht geladen werden' });
    }
});

// --- Titelliste abgleichen -------------------------------------------------
//
// Eine Playlist aus 300 Titeln von Hand zusammenzusuchen macht niemand
// zweimal. Aus Spotify, Apple Music und YouTube Music kommt man mit Kopieren
// oder einem Exportwerkzeug an eine Titelliste — die wird hier gegen das
// gehalten, was auf dem Laptop wirklich liegt.
//
// Was hier NICHT passiert: Musik holen. Der Laptop spielt seine eigenen
// Dateien; von den Streamingdiensten kommt nur, wie die Titel heissen. Die
// Fehlliste ist deshalb kein Mangel, sondern die Antwort auf die Frage,
// was der Sammlung noch fehlt.
//
// Der Vergleich selbst steht in src/kiosk-abgleich.js.

app.post('/kiosk/abgleich', authenticateToken, async (req, res) => {
    try {
        await kioskTabellen();
        const text = String(req.body?.text || '');
        if (!text.trim()) return res.status(400).json({ error: 'Keine Liste uebermittelt' });

        // Obergrenze, damit eine versehentlich eingefuegte Datenbank nicht
        // die API beschaeftigt. 2000 Zeilen sind mehr als jede Festplaylist.
        const zeilen = text.split(/\r?\n/).map(kioskZeileSaeubern)
            .filter(Boolean).slice(0, 2000);
        if (!zeilen.length) return res.status(400).json({ error: 'Keine brauchbaren Zeilen gefunden' });

        const sammlung = await pool.query('SELECT pfad, interpret, titel FROM kiosk_titel');
        if (!sammlung.rows.length) {
            return res.status(409).json({ error: 'Der Laptop hat noch keine Titel gemeldet' });
        }
        // Wortmengen einmal vorbereiten statt fuer jede Zeile neu: 1153 Titel
        // mal 300 Zeilen sind sonst 350'000 Normalisierungen.
        const { gefunden, fehlend } = kioskAbgleichen(zeilen, sammlung.rows.map(kioskKandidat));

        res.json({ gelesen: zeilen.length, gefunden, fehlend });
    } catch (error) {
        console.error('POST /kiosk/abgleich:', error.message);
        res.status(500).json({ error: 'Abgleich fehlgeschlagen' });
    }
});

// --- Titel vorhoeren -------------------------------------------------------
//
// Beim Zusammenstellen will man wissen, ob "Zeitflug - Ich kann mir vertrau'n"
// wirklich der Titel ist, den man meint. Die Dateien liegen ohnehin schon im
// Nextcloud-Gruppenordner; von dort werden sie gelesen, schreibgeschuetzt
// eingehaengt.
//
// Zwei Schranken gegen Pfadtricks, absichtlich beide:
//   1. Der Pfad muss in kiosk_titel stehen — was der Laptop nicht gemeldet
//      hat, gibt es hier nicht.
//   2. Der aufgeloeste Pfad muss unterhalb des Musikordners liegen.
// Die erste allein genuegte; die zweite faengt ab, was passiert, wenn jemand
// spaeter die erste lockert.
async function titelSenden(req, res) {
    const WURZEL = process.env.KIOSK_MUSIK_PFAD || '/app/musik';
    try {
        await kioskTabellen();
        const pfad = String(req.query.pfad || '');
        if (!pfad) return res.status(400).json({ error: 'Kein Titel angegeben' });

        const bekannt = await pool.query('SELECT 1 FROM kiosk_titel WHERE pfad = $1', [pfad]);
        if (!bekannt.rows.length) {
            return res.status(404).json({ error: 'Dieser Titel ist nicht in der Sammlung' });
        }

        const path = require('path');
        const fs = require('fs');
        const ziel = path.resolve(WURZEL, pfad);
        if (!ziel.startsWith(path.resolve(WURZEL) + path.sep)) {
            return res.status(400).json({ error: 'Ungueltiger Pfad' });
        }
        if (!fs.existsSync(ziel)) {
            return res.status(404).json({ error: 'Die Datei liegt nicht auf dem Server' });
        }

        // sendFile beherrscht Range von sich aus — noetig, damit gesprungen
        // und gestreamt werden kann, statt jedes Mal von vorn zu laden.
        const TYPEN = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
            '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav' };
        res.sendFile(ziel, {
            headers: {
                'Content-Type': TYPEN[path.extname(ziel).toLowerCase()] || 'audio/mpeg',
                'Cache-Control': 'private, max-age=300'
            }
        }, (err) => {
            if (err && !res.headersSent) res.status(500).end();
        });
    } catch (error) {
        console.error('Titel senden:', error.message);
        if (!res.headersSent) res.status(500).json({ error: 'Titel konnte nicht geladen werden' });
    }
}

app.get('/kiosk/anhoeren', authenticateToken, titelSenden);

// Der Player der App streamt ohne Anmelde-Kopfzeile - mit einer Freigabe in
// der Adresse, die nur zum Hoeren taugt (src/kiosk-musik.js).
app.post('/kiosk/hoeren/freigabe', authenticateToken, (req, res) => {
    try {
        res.json(hoerFreigabe(process.env.JWT_SECRET, req.user?.email || req.user?.sub));
    } catch (error) {
        console.error('POST /kiosk/hoeren/freigabe:', error.message);
        res.status(500).json({ error: 'Freigabe nicht moeglich' });
    }
});

// Desktop-App: wie viel Platz das Speichern braucht, bevor es losgeht. Nur
// Titel der Sammlung, hoechstens 20000 auf einmal.
app.post('/kiosk/hoeren/groesse', authenticateToken, async (req, res) => {
    try {
        await kioskTabellen();
        const pfade = Array.isArray(req.body?.pfade) ? req.body.pfade.map(String) : null;
        if (!pfade) return res.status(400).json({ error: 'pfade fehlt' });
        if (pfade.length > 20000) return res.status(400).json({ error: 'Zu viele Titel' });
        const bekannt = await pool.query('SELECT pfad FROM kiosk_titel WHERE pfad = ANY($1)', [pfade]);
        const ergebnis = await dateienGroesse(
            process.env.KIOSK_MUSIK_PFAD || '/app/musik',
            bekannt.rows.map(r => r.pfad)
        );
        res.json({ ...ergebnis, anzahl: pfade.length });
    } catch (error) {
        console.error('POST /kiosk/hoeren/groesse:', error.message);
        res.status(500).json({ error: 'Groesse konnte nicht bestimmt werden' });
    }
});

// --- Songs ergaenzen (spotDL) -------------------------------------------------
// Der Container musik-dl (docker/musik-dl) sucht auf YouTube und laedt mit
// spotDL in den Nextcloud-Ordner "Musik"; von dort holt der Laptop die
// Sammlung. Ergaenzen duerfen nur Gruppe Roter Schopf, Vorstand, admin -
// nicht, wer bloss Schicht hat.
const MUSIK_DL_URL = process.env.MUSIK_DL_URL || 'http://fwv-musik-dl:8080';

/** Nur die Gruppen Roter Schopf, Vorstand, admin - ohne Schicht-Zugang. */
function roterSchopfGruppe(req, res, next) {
    if (hatRoterSchopfZugang(req.user?.groups)) return next();
    return res.status(403).json({ error: 'Nur Gruppe Roter Schopf, Vorstand und admin' });
}

async function musikDl(req, res, methode, pfad, daten) {
    try {
        const antwort = await fetch(MUSIK_DL_URL + pfad, {
            method: methode,
            headers: { 'X-Intern-Key': process.env.MUSIK_DL_KEY || '', 'Content-Type': 'application/json' },
            body: daten ? JSON.stringify(daten) : undefined,
            signal: AbortSignal.timeout(70000),
        });
        res.status(antwort.status).json(await antwort.json());
    } catch (error) {
        console.error(`musik-dl ${pfad}:`, error.message);
        res.status(502).json({ error: 'Der Dienst zum Ergaenzen antwortet nicht' });
    }
}

app.get('/kiosk/ergaenzen/suche', authenticateToken, roterSchopfGruppe, (req, res) =>
    musikDl(req, res, 'GET', '/suche?q=' + encodeURIComponent(String(req.query.q || '').slice(0, 200))));

app.get('/kiosk/ergaenzen', authenticateToken, roterSchopfGruppe, (req, res) =>
    musikDl(req, res, 'GET', '/auftraege'));

app.post('/kiosk/ergaenzen', authenticateToken, roterSchopfGruppe, (req, res) =>
    musikDl(req, res, 'POST', '/auftraege', {
        quelle: req.body?.quelle,
        wer: req.user?.name || req.user?.preferred_username || req.user?.email || '?',
    }));

// YouTube sperrt den Vereinsserver. Mit MUSIK_DL_HELFER laedt der Downloader
// des Premium Jazz Club (Repo pjc-docker, matrix-yt-dl/fwv-musik.js): er holt
// hier ab, laedt dort und schickt jede MP3 zurueck. Nur abgehend vom PJC,
// Schluessel MUSIK_HELFER_KEY.
function musikHelferSchluessel(req, res, next) {
    const s = process.env.MUSIK_HELFER_KEY;
    if (s && req.get('X-Musik-Helfer-Key') === s) return next();
    return res.status(401).json({ error: 'Kein Zugang' });
}

app.post('/kiosk/musik-helfer/abholen', musikHelferSchluessel, (req, res) =>
    musikDl(req, res, 'POST', '/fern/abholen'));

app.post('/kiosk/musik-helfer/:id/fertig', musikHelferSchluessel, (req, res) =>
    musikDl(req, res, 'POST', `/fern/${encodeURIComponent(req.params.id)}/fertig`,
        { fehler: req.body?.fehler ? String(req.body.fehler).slice(0, 300) : null }));

app.put('/kiosk/musik-helfer/:id/datei', musikHelferSchluessel,
    express.raw({ type: () => true, limit: '80mb' }), async (req, res) => {
        try {
            const antwort = await fetch(`${MUSIK_DL_URL}/fern/${encodeURIComponent(req.params.id)}/datei?name=`
                + encodeURIComponent(String(req.query.name || '')), {
                method: 'PUT',
                headers: { 'X-Intern-Key': process.env.MUSIK_DL_KEY || '', 'Content-Type': 'audio/mpeg' },
                body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
                signal: AbortSignal.timeout(300000),
            });
            res.status(antwort.status).json(await antwort.json());
        } catch (error) {
            console.error('musik-helfer datei:', error.message);
            res.status(502).json({ error: 'Der Dienst zum Ergaenzen antwortet nicht' });
        }
    });

// Der Laptop spiegelt die Sammlung (kiosk-abgleich): erst die Liste, dann
// jede fehlende oder geaenderte Datei einzeln.
app.get('/kiosk/sammlung', kioskSchluessel, async (req, res) => {
    try {
        res.json({ titel: await sammlungListe(process.env.KIOSK_MUSIK_PFAD || '/app/musik') });
    } catch (error) {
        console.error('GET /kiosk/sammlung:', error.message);
        res.status(500).json({ error: 'Sammlung konnte nicht gelesen werden' });
    }
});

app.get('/kiosk/sammlung/datei', kioskSchluessel, (req, res) => {
    const path = require('path');
    const wurzel = path.resolve(process.env.KIOSK_MUSIK_PFAD || '/app/musik');
    const ziel = path.resolve(wurzel, String(req.query.pfad || ''));
    if (!ziel.startsWith(wurzel + path.sep)) return res.status(400).json({ error: 'Ungueltiger Pfad' });
    res.sendFile(ziel, (err) => {
        if (err && !res.headersSent) res.status(err.statusCode === 404 ? 404 : 500).end();
    });
});

// Der Player der App meldet, wenn ein Titel nicht abspielt - der Server
// sieht davon nichts (er liefert mit 200 aus, der Fehler entsteht danach auf
// dem Handy). Nur ins Log, hoechstens 60 Meldungen pro Person und 10 min.
const hoerFehlerZaehler = new Map();
app.post('/kiosk/hoeren/fehler', authenticateToken, (req, res) => {
    const wer = String(req.user?.email || req.user?.preferred_username || req.user?.id || '?');
    const jetzt = Date.now();
    const z = hoerFehlerZaehler.get(wer);
    const zaehler = z && jetzt - z.ab < 10 * 60e3 ? z : { ab: jetzt, n: 0 };
    zaehler.n++;
    hoerFehlerZaehler.set(wer, zaehler);
    if (hoerFehlerZaehler.size > 1000) hoerFehlerZaehler.clear();
    if (zaehler.n > 60) return res.status(429).json({ error: 'Zu viele Meldungen' });

    const b = req.body || {};
    const text = (v, n = 300) => (v === undefined || v === null ? null : String(v).slice(0, n));
    logWarn('PLAYER-FEHLER', {
        wer,
        pfad: text(b.pfad),
        quelle: text(b.quelle, 100),
        code: text(b.code, 50),
        meldung: text(b.meldung, 500),
        versuch: Number.isFinite(Number(b.versuch)) ? Number(b.versuch) : null,
        position: Number.isFinite(Number(b.position)) ? Number(b.position) : null,
        geraet: text(req.headers['user-agent'], 100)
    });
    res.json({ ok: true });
});

app.get('/kiosk/hoeren', (req, res) => {
    if (!hoerFreigabeGueltig(process.env.JWT_SECRET, String(req.query.t || ''))) {
        return res.status(401).json({ error: 'Hoer-Freigabe ungueltig oder abgelaufen' });
    }
    return titelSenden(req, res);
});

app.get('/kiosk/playlists', authenticateToken, async (req, res) => {
    try {
        await kioskTabellen();
        const ergebnis = await pool.query(`
            SELECT p.id, p.name, p.geaendert_am,
                   COUNT(t.pfad)::int AS anzahl,
                   m.vorname || ' ' || m.nachname AS erstellt_von_name
            FROM kiosk_playlists p
            LEFT JOIN kiosk_playlist_titel t ON t.playlist_id = p.id
            LEFT JOIN members m ON m.id = p.erstellt_von
            GROUP BY p.id, p.name, p.geaendert_am, m.vorname, m.nachname
            ORDER BY p.name
        `);
        res.json(ergebnis.rows);
    } catch (error) {
        console.error('GET /kiosk/playlists:', error.message);
        res.status(500).json({ error: 'Playlists konnten nicht geladen werden' });
    }
});

app.get('/kiosk/playlists/:id', authenticateToken, async (req, res) => {
    try {
        await kioskTabellen();
        const kopf = await pool.query(
            'SELECT id, name FROM kiosk_playlists WHERE id = $1', [req.params.id]
        );
        if (!kopf.rows.length) {
            return res.status(404).json({ error: 'Playlist nicht gefunden' });
        }
        // LEFT JOIN: Ein Titel, den der Laptop nicht mehr meldet, bleibt in
        // der Liste stehen — sichtbar als Eintrag ohne Interpret. Ihn still
        // wegzulassen waere schlimmer: Man wuerde nie erfahren, dass die
        // Playlist kuerzer geworden ist.
        const titel = await pool.query(`
            SELECT pt.pfad, kt.interpret, kt.titel,
                   (kt.pfad IS NOT NULL) AS vorhanden
            FROM kiosk_playlist_titel pt
            LEFT JOIN kiosk_titel kt ON kt.pfad = pt.pfad
            WHERE pt.playlist_id = $1
            ORDER BY pt.sortierung
        `, [req.params.id]);
        res.json({ ...kopf.rows[0], titel: titel.rows });
    } catch (error) {
        console.error('GET /kiosk/playlists/:id:', error.message);
        res.status(500).json({ error: 'Playlist konnte nicht geladen werden' });
    }
});

// Anlegen und Aendern teilen sich diese Funktion: In beiden Faellen wird die
// Titelliste vollstaendig ersetzt, weil die Oberflaeche immer die ganze Liste
// schickt.
async function playlistSchreiben(req, res, id) {
    const client = await pool.connect();
    try {
        await kioskTabellen();
        const member = await mitgliedAusToken(req, res);
        if (!member) return;

        const name = String(req.body?.name || '').trim().slice(0, 120);
        const pfade = Array.isArray(req.body?.pfade) ? req.body.pfade : [];
        if (!name) return res.status(400).json({ error: 'Die Playlist braucht einen Namen' });
        // "Alle Titel" ist auf dem Laptop fest eingebaut und braucht keinen
        // Server. Gaebe es sie hier auch, haette man zwei Eintraege gleichen
        // Namens mit verschiedenem Inhalt.
        if (name.toLowerCase() === 'alle titel') {
            return res.status(400).json({ error: 'Dieser Name ist auf dem Laptop schon vergeben' });
        }

        await client.query('BEGIN');
        let playlistId = id;
        if (id) {
            const vorhanden = await client.query(
                'UPDATE kiosk_playlists SET name = $2, geaendert_am = NOW() ' +
                'WHERE id = $1 RETURNING id', [id, name]
            );
            if (!vorhanden.rows.length) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Playlist nicht gefunden' });
            }
            await client.query('DELETE FROM kiosk_playlist_titel WHERE playlist_id = $1', [id]);
        } else {
            const neu = await client.query(
                'INSERT INTO kiosk_playlists (name, erstellt_von) VALUES ($1, $2) RETURNING id',
                [name, member.id]
            );
            playlistId = neu.rows[0].id;
        }

        let position = 0;
        for (const p of pfade) {
            const pfad = String(p || '').slice(0, 2000);
            if (!pfad) continue;
            await client.query(
                'INSERT INTO kiosk_playlist_titel (playlist_id, pfad, sortierung) ' +
                'VALUES ($1, $2, $3) ON CONFLICT (playlist_id, pfad) DO NOTHING',
                [playlistId, pfad, position++]
            );
        }
        await client.query('COMMIT');
        res.json({ success: true, id: playlistId, name, titel: position });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        if (error.code === '23505') {
            return res.status(409).json({ error: 'Eine Playlist mit diesem Namen gibt es schon' });
        }
        console.error('Playlist schreiben:', error.message);
        res.status(500).json({ error: 'Playlist konnte nicht gespeichert werden' });
    } finally {
        client.release();
    }
}

// Jedes Mitglied darf Playlists anlegen und aendern. Bewusst keine
// Rollenpruefung: Es geht um Musik am Fest, nicht um Vereinsdaten, und eine
// Genehmigungsschleife dafuer wuerde niemand benutzen.
app.post('/kiosk/playlists', authenticateToken, (req, res) => playlistSchreiben(req, res, null));
app.put('/kiosk/playlists/:id', authenticateToken, (req, res) => playlistSchreiben(req, res, req.params.id));

// Loeschen dagegen nur Vorstand und Administration: Eine Playlist, an der
// jemand einen Abend lang gebaut hat, soll nicht mit einem Fehlklick weg sein.
app.delete('/kiosk/playlists/:id', authenticateToken, async (req, res) => {
    try {
        await kioskTabellen();
        const gruppen = (req.user.groups || []).map(g => String(g).toLowerCase());
        const member = await mitgliedAusToken(req, res);
        if (!member) return;

        const besitzer = await pool.query(
            'SELECT erstellt_von FROM kiosk_playlists WHERE id = $1', [req.params.id]
        );
        if (!besitzer.rows.length) {
            return res.status(404).json({ error: 'Playlist nicht gefunden' });
        }
        const eigene = besitzer.rows[0].erstellt_von === member.id;
        const darf = eigene || gruppen.includes('vorstand') || gruppen.includes('admin');
        if (!darf) {
            return res.status(403).json({ error: 'Nur Vorstand und Administration koennen fremde Playlists loeschen' });
        }

        await pool.query('DELETE FROM kiosk_playlists WHERE id = $1', [req.params.id]);
        res.json({ success: true });
    } catch (error) {
        console.error('DELETE /kiosk/playlists/:id:', error.message);
        res.status(500).json({ error: 'Playlist konnte nicht geloescht werden' });
    }
});

// --- Radiosender -----------------------------------------------------------

// Logos werden nie abgewartet: Anlegen und Auflisten antworten sofort, das
// Logo steht beim naechsten Laden der Liste da.
const senderLogoNachtragen = logoNachtrag({
    speichern: (id, logo) => pool.query(
        'UPDATE kiosk_sender SET logo_url = $1 WHERE id = $2 AND logo_url IS NULL', [logo, id]
    ),
    melden: (fehler) => console.warn('Senderlogo:', fehler.message),
});

app.get('/kiosk/sender', authenticateToken, async (req, res) => {
    try {
        await kioskTabellen();
        const ergebnis = await pool.query(
            'SELECT id, name, url, sortierung, logo_url FROM kiosk_sender ORDER BY sortierung, name'
        );
        ergebnis.rows.forEach(senderLogoNachtragen);
        res.json(ergebnis.rows);
    } catch (error) {
        console.error('GET /kiosk/sender:', error.message);
        res.status(500).json({ error: 'Sender konnten nicht geladen werden' });
    }
});

app.post('/kiosk/sender', authenticateToken, async (req, res) => {
    try {
        await kioskTabellen();
        const member = await mitgliedAusToken(req, res);
        if (!member) return;

        const name = String(req.body?.name || '').trim().slice(0, 120);
        const url = String(req.body?.url || '').trim().slice(0, 2000);
        if (!name) return res.status(400).json({ error: 'Der Sender braucht einen Namen' });
        // Nur http/https: MPD wuerde bei einer file:-Adresse im Dateisystem
        // des Laptops landen, und das hat hier niemand einzugeben.
        if (!/^https?:\/\/\S+$/i.test(url)) {
            return res.status(400).json({ error: 'Die Adresse muss mit http:// oder https:// beginnen' });
        }

        const ergebnis = await pool.query(
            'INSERT INTO kiosk_sender (name, url, sortierung, erstellt_von) ' +
            'VALUES ($1, $2, (SELECT COALESCE(MAX(sortierung), 0) + 1 FROM kiosk_sender), $3) ' +
            'RETURNING id, name, url, sortierung, logo_url',
            [name, url, member.id]
        );
        senderLogoNachtragen(ergebnis.rows[0]);
        res.status(201).json(ergebnis.rows[0]);
    } catch (error) {
        console.error('POST /kiosk/sender:', error.message);
        res.status(500).json({ error: 'Sender konnte nicht gespeichert werden' });
    }
});

app.delete('/kiosk/sender/:id', authenticateToken, async (req, res) => {
    try {
        await kioskTabellen();
        const ergebnis = await pool.query(
            'DELETE FROM kiosk_sender WHERE id = $1 RETURNING id', [req.params.id]
        );
        if (!ergebnis.rows.length) {
            return res.status(404).json({ error: 'Sender nicht gefunden' });
        }
        res.json({ success: true });
    } catch (error) {
        console.error('DELETE /kiosk/sender/:id:', error.message);
        res.status(500).json({ error: 'Sender konnte nicht geloescht werden' });
    }
});

// --- Roter Schopf: Licht und Tiefkuehler (Mitglieder-App) ------------------
//
// Fuer die Gruppe "Roter Schopf" sowie Vorstand und admin. Der Server
// erreicht die Geraete ueber den WireGuard-Tunnel; Einzelheiten in
// src/roter-schopf.js.

const roterSchopfDienst = roterSchopf();

// Verlauf fuer die Diagramme: alle 5 min aus demselben Zustand mitschreiben
// (src/schopf-verlauf.js).
const schopfVerlaufDienst = schopfVerlauf({
    pool, zustand: () => roterSchopfDienst.zustand(), grenzen: grenzenAus(ROTER_SCHOPF_VORGABE)
});
schopfVerlaufDienst.starten();

// Wer gerade Schicht hat (1 h vorher bis 1 h nachher), darf auch ohne die
// Gruppe - geprueft bei jedem Zugriff, siehe src/schicht-zugang.js.
const schichtPruefung = schichtZugang(pool);

async function roterSchopfZugang(req, res, next) {
    if (hatRoterSchopfZugang(req.user?.groups)) return next();
    try {
        const schicht = await schichtPruefung.pruefen(req.user);
        if (schicht) return next();
    } catch (error) {
        console.error('Schicht-Zugang:', error.message);
    }
    return res.status(403).json({ error: 'Nur fuer die Gruppe Roter Schopf oder waehrend deiner Schicht' });
}

// Fuer die App: Reiter "Schopf" zeigen? Mit Grund und - bei einer Schicht -
// bis wann.
app.get('/kiosk/roter-schopf/zugang', authenticateToken, async (req, res) => {
    if (hatRoterSchopfZugang(req.user?.groups)) {
        return res.json({ zugang: true, grund: 'gruppe', schicht: null });
    }
    try {
        const s = await schichtPruefung.pruefen(req.user);
        if (s) {
            // App waehrend der Schicht geoeffnet: den Schopf-Player gleich
            // schicken - im Vordergrund kann die App sofort koppeln.
            wer(pool, req.user)
                .then(m => m && setTimeout(() => schopfMusikMelder.nochmals(m.id), 1500))
                .catch(() => {});
        }
        res.json(s
            ? { zugang: true, grund: 'schicht',
                schicht: { name: s.schicht, anlass: s.anlass, beginn: s.beginn, ende: s.ende, bis: s.bis } }
            : { zugang: false, grund: null, schicht: null });
    } catch (error) {
        console.error('GET /kiosk/roter-schopf/zugang:', error.message);
        res.status(500).json({ error: 'Zugang konnte nicht geprueft werden' });
    }
});

// ?messstelle=kuehler:eis|kuehler:landi|heizung:heizkoerper|hauptmessung&zeitraum=24h|7d|30d|1j
app.get('/kiosk/roter-schopf/verlauf', authenticateToken, roterSchopfZugang, async (req, res) => {
    try {
        const v = await schopfVerlaufDienst.verlauf(String(req.query.messstelle || ''), String(req.query.zeitraum || '24h'));
        if (!v) return res.status(400).json({ error: 'messstelle oder zeitraum ungueltig' });
        res.json(v);
    } catch (error) {
        console.error('GET /kiosk/roter-schopf/verlauf:', error.message);
        res.status(500).json({ error: 'Verlauf konnte nicht gelesen werden' });
    }
});

app.get('/kiosk/roter-schopf', authenticateToken, roterSchopfZugang, async (req, res) => {
    try {
        res.json(await roterSchopfDienst.zustand());
    } catch (error) {
        console.error('GET /kiosk/roter-schopf:', error.message);
        res.status(500).json({ error: 'Zustand konnte nicht gelesen werden' });
    }
});

// { kennung: "gruppe:spots" | "192.168.33.4:1", an: true|false }
app.post('/kiosk/roter-schopf/licht', authenticateToken, roterSchopfZugang, async (req, res) => {
    try {
        const kennung = String(req.body?.kennung || '');
        const an = req.body?.an === true;
        if (typeof req.body?.an !== 'boolean' || !kennung) {
            return res.status(400).json({ error: 'kennung und an (true/false) noetig' });
        }
        const ergebnis = kennung.startsWith('gruppe:')
            ? await roterSchopfDienst.schalteGruppe(kennung.slice(7), an)
            : await roterSchopfDienst.schalteLampe(kennung, an);
        // Wer im Lokal Licht schaltet, soll sich nachvollziehen lassen.
        console.log(`Roter Schopf: ${req.user?.email || req.user?.sub} schaltet ${kennung} ${an ? 'ein' : 'aus'} -> ${ergebnis.ok ? 'ok' : ergebnis.grund}`);
        if (!ergebnis.ok) {
            const status = ergebnis.grund.startsWith('unbekannte') ? 404 : 502;
            return res.status(status).json({ error: ergebnis.grund });
        }
        res.json(ergebnis);
    } catch (error) {
        console.error('POST /kiosk/roter-schopf/licht:', error.message);
        res.status(500).json({ error: 'Licht konnte nicht geschaltet werden' });
    }
});

// { kennung: "heizkoerper", soll: 21.5 } - Solltemperatur am Thermostat.
app.post('/kiosk/roter-schopf/heizung', authenticateToken, roterSchopfZugang, async (req, res) => {
    try {
        const kennung = String(req.body?.kennung || '');
        const soll = req.body?.soll;
        if (!kennung || typeof soll !== 'number') {
            return res.status(400).json({ error: 'kennung und soll (Zahl) noetig' });
        }
        const ergebnis = await roterSchopfDienst.setzeHeizung(kennung, soll);
        console.log(`Roter Schopf: ${req.user?.email || req.user?.sub} stellt Heizung ${kennung} auf ${soll} °C -> ${ergebnis.ok ? 'ok' : ergebnis.grund}`);
        if (!ergebnis.ok) {
            const status = ergebnis.grund.startsWith('unbekannt') ? 404
                : ergebnis.grund.startsWith('Solltemperatur') ? 400 : 502;
            return res.status(status).json({ error: ergebnis.grund });
        }
        res.json(ergebnis);
    } catch (error) {
        console.error('POST /kiosk/roter-schopf/heizung:', error.message);
        res.status(500).json({ error: 'Heizung konnte nicht eingestellt werden' });
    }
});

// --- Roter Schopf: Musik am Laptop fernbedienen ---------------------------
//
// Gleiche Berechtigung wie das Licht. Der Laptop nimmt nur Musikbefehle an
// (src/kiosk-musik.js, roterschopf-kiosk/dienst/kiosk.py).

const kioskMusik = kioskFernbedienung({
    adresse: process.env.KIOSK_FERN_URL || 'http://192.168.88.10:8081',
    schluessel: process.env.KIOSK_KEY
});

app.get('/kiosk/t400/musik', authenticateToken, roterSchopfZugang, async (req, res) => {
    const r = await kioskMusik.zustand();
    if (!r.ok) return res.status(502).json({ error: r.grund });
    res.json(r.daten);
});

app.post('/kiosk/t400/musik/:aktion', authenticateToken, roterSchopfZugang, async (req, res) => {
    const r = await kioskMusik.befehl(req.params.aktion, req.body || {});
    console.log(`Roter Schopf Musik: ${req.user?.email || req.user?.sub} ${req.params.aktion} ${JSON.stringify(req.body || {})} -> ${r.ok ? 'ok' : r.grund}`);
    if (!r.ok) return res.status(r.ungueltig ? 400 : 502).json({ error: r.grund });
    // Die Benachrichtigungen der Schichtleute gleich nachziehen.
    setTimeout(() => schopfMusikMelder.takt(), 800);
    res.json(r.daten);
});

// --- Schopf-Musik als Benachrichtigung bei den Schichtleuten ----------------
//
// Siehe src/schopf-melder.js. Stille Push-Nachrichten (nur data, hohe
// Prioritaet); wer den Typ "schopf_musik" abgeschaltet hat, bekommt nichts.

async function schopfPushSenden(memberIds, daten) {
    if (!memberIds.length) return;
    const tokens = await pool.query(`
        SELECT t.member_id, t.token, t.platform FROM fcm_tokens t
        WHERE t.member_id = ANY($1::uuid[])
          AND NOT EXISTS (SELECT 1 FROM notification_preferences p
                          WHERE p.member_id = t.member_id
                            AND p.notification_type = 'schopf_musik' AND p.enabled = false)
    `, [memberIds]);
    if (!tokens.rows.length) return;
    const data = Object.fromEntries(Object.entries({ notificationType: 'schopf_musik', ...daten })
        .map(([k, v]) => [k, String(v ?? '')]));
    // Reiner Daten-Push: geht nur an Android/iOS (push-versand.js).
    await pushVersand.senden(tokens.rows, { data, android: { priority: 'high' } });
}

const schopfMusikMelder = schopfMelder({
    aktive: (jetzt) => alleAktiven(pool, jetzt),
    zustand: () => kioskMusik.zustand(),
    senden: schopfPushSenden,
    geheimnis: process.env.JWT_SECRET
});
if (process.env.NODE_ENV !== 'test') {
    setInterval(() => schopfMusikMelder.takt(), 10e3).unref();
}

// Knoepfe der Benachrichtigung: ohne Anmeldung, mit der Freigabe aus der
// Push-Nachricht (nur Musikbefehle, gilt bis Schichtende).
app.post('/kiosk/t400/musik-push/:aktion', async (req, res) => {
    const wer = fernFreigabePruefen(process.env.JWT_SECRET, String(req.body?.t || ''));
    if (!wer) return res.status(401).json({ error: 'Freigabe ungueltig oder abgelaufen' });
    const r = await kioskMusik.befehl(req.params.aktion, req.body || {});
    console.log(`Roter Schopf Musik (Benachrichtigung): Mitglied ${wer} ${req.params.aktion} -> ${r.ok ? 'ok' : r.grund}`);
    if (!r.ok) return res.status(r.ungueltig ? 400 : 502).json({ error: r.grund });
    // Allen anderen gleich den neuen Stand schicken.
    setTimeout(() => schopfMusikMelder.takt(), 800);
    res.json(r.daten);
});

// Diagnose des Schopf-Players auf den Handys (android/.../schopf/): Die App
// meldet jeden Schritt (Nachricht empfangen, Kopplung, Anzeige, Fehler), damit
// sich Geraeteeigenheiten (z.B. Samsung One UI) ohne Kabel nachvollziehen
// lassen. Nur mit der Freigabe aus der Push-Nachricht; nur ins Log, hoechstens
// 200 Meldungen pro Person und 10 min.
const schopfDiagnoseZaehler = new Map();
app.post('/kiosk/schopf/diagnose', (req, res) => {
    const wer = fernFreigabePruefen(process.env.JWT_SECRET, String(req.body?.t || ''));
    if (!wer) return res.status(401).json({ error: 'Freigabe ungueltig oder abgelaufen' });
    const jetzt = Date.now();
    const z = schopfDiagnoseZaehler.get(wer);
    const zaehler = z && jetzt - z.ab < 10 * 60e3 ? z : { ab: jetzt, n: 0 };
    zaehler.n++;
    schopfDiagnoseZaehler.set(wer, zaehler);
    if (schopfDiagnoseZaehler.size > 1000) schopfDiagnoseZaehler.clear();
    if (zaehler.n > 200) return res.status(429).json({ error: 'Zu viele Meldungen' });
    const b = req.body || {};
    const text = (v, n = 200) => (v === undefined || v === null ? null : String(v).slice(0, n));
    logInfo('SCHOPF-DIAGNOSE', {
        wer,
        schritt: text(b.schritt, 60),
        geraet: text(b.geraet, 80),
        android: text(b.android, 20),
        app: text(b.app, 20),
        sichtbar: b.sichtbar === true,
        gekoppelt: b.gekoppelt === true,
        stil: text(b.stil, 20),
        laeuft: typeof b.laeuft === 'boolean' ? b.laeuft : null,
        info: text(b.info, 200),
        fehler: text(b.fehler, 500)
    });
    res.json({ ok: true });
});

// --- Authentik-Gruppen verwalten (Vorstand in der Mitglieder-App) ----------
//
// Vorstand und admin nehmen Mitglieder in Gruppen auf oder entfernen sie.
// Nie verwaltbar: admin, Superuser- und technische Gruppen - das prueft
// src/authentik-gruppen.js bei jeder Aenderung neu. Jede Aenderung landet im
// Audit-Log.
//
// Gruppen-Pruefung ohne Gross/klein: Authentik schreibt "Vorstand", das
// Vorstand-Login "vorstand" (requireRole vergleicht exakt).

const gruppenDienst = gruppenVerwaltung({
    authentikUrl: process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch',
    apiToken: process.env.AUTHENTIK_API_TOKEN
});

function gruppenVerwalter(req, res, next) {
    if (!darfGruppenVerwalten(req.user?.groups)) {
        return res.status(403).json({ error: 'Nur für den Vorstand' });
    }
    next();
}

app.get('/vorstand/gruppen', authenticateAny, gruppenVerwalter, async (req, res) => {
    try {
        const liste = await gruppenDienst.liste();
        const konten = [...new Set(liste.flatMap(g => g.benutzer.map(String)))];
        const mitglieder = konten.length
            ? (await pool.query(
                'SELECT id, vorname, nachname, authentik_user_id FROM members WHERE authentik_user_id::text = ANY($1::text[])',
                [konten])).rows
            : [];
        res.json(gruppenAnsicht(liste, mitglieder));
    } catch (error) {
        console.error('GET /vorstand/gruppen:', error.message);
        res.status(502).json({ error: 'Gruppen konnten nicht gelesen werden' });
    }
});

// Wen man aufnehmen kann: nur Name und ob ein Login-Konto besteht - nicht
// die ganzen Mitgliederdaten.
app.get('/vorstand/gruppen/kandidaten', authenticateAny, gruppenVerwalter, async (req, res) => {
    try {
        const suche = String(req.query.suche || '').trim();
        if (suche.length < 2) return res.json([]);
        const ergebnis = await pool.query(`
            SELECT id, vorname, nachname, (authentik_user_id IS NOT NULL) AS hat_konto
            FROM members
            WHERE vorname ILIKE $1 OR nachname ILIKE $1 OR (vorname || ' ' || nachname) ILIKE $1
            ORDER BY nachname, vorname
            LIMIT 20`, [`%${suche}%`]);
        res.json(ergebnis.rows);
    } catch (error) {
        console.error('GET /vorstand/gruppen/kandidaten:', error.message);
        res.status(500).json({ error: 'Suche fehlgeschlagen' });
    }
});

async function gruppeAendern(req, res, aufnehmen) {
    const memberId = aufnehmen ? req.body?.member_id : req.params.memberId;
    try {
        if (!memberId) return res.status(400).json({ error: 'member_id fehlt' });
        const m = (await pool.query(
            'SELECT id, vorname, nachname, authentik_user_id FROM members WHERE id = $1', [memberId])).rows[0];
        if (!m) return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        if (!m.authentik_user_id) {
            return res.status(400).json({ error: `${m.vorname} ${m.nachname} hat kein Login-Konto` });
        }
        const g = aufnehmen
            ? await gruppenDienst.hinzufuegen(req.params.pk, m.authentik_user_id)
            : await gruppenDienst.entfernen(req.params.pk, m.authentik_user_id);
        // Die App soll die neue Gruppe beim naechsten Token gleich sehen.
        authentikGruppenFuer.vergessen(m.authentik_user_id);
        await logAudit(pool, aufnehmen ? 'MEMBER_GRUPPE_AUFGENOMMEN' : 'MEMBER_GRUPPE_ENTFERNT',
            null, req.user?.email, getClientIp(req),
            { member_id: m.id, member_name: `${m.vorname} ${m.nachname}`, gruppe: g.name });
        res.json({ ok: true, gruppe: g.name });
    } catch (error) {
        console.error(`${req.method} ${req.path}:`, error.message);
        const status = error.status === 403 || error.status === 404 ? error.status : 502;
        res.status(status).json({ error: status === 502 ? 'Authentik hat die Änderung nicht angenommen' : error.message });
    }
}

app.post('/vorstand/gruppen/:pk/mitglieder', authenticateAny, gruppenVerwalter,
    (req, res) => gruppeAendern(req, res, true));
app.delete('/vorstand/gruppen/:pk/mitglieder/:memberId', authenticateAny, gruppenVerwalter,
    (req, res) => gruppeAendern(req, res, false));

app.get('/members/me/accesses', authenticateToken, async (req, res) => {
    try {
        // Get member with function and authentik info
        const _m = await mitgliedZurAnmeldung(req);
        // Ueber die zentrale Aufloesung: Mitglieder ohne E-Mail
        // werden ueber ihre Kennung oder den Benutzernamen gefunden.
        const memberResult = { rows: _m ? [_m] : [] };

        if (memberResult.rows.length === 0) {
            return res.status(404).json({ error: 'Mitglied nicht gefunden' });
        }

        const member = memberResult.rows[0];
        const funktion = member.funktion || '';
        const funktionen = funktion.split(',').map(f => f.trim()).filter(f => f);

        // 1. Get function emails with passwords
        const functionEmails = [];
        try {
            for (const func of funktionen) {
                const email = FUNCTION_EMAIL_MAP[func];
                if (email) {
                    // Get stored password
                    let password = null;
                    let passwordUpdatedAt = null;
                    try {
                        const pwResult = await pool.query(
                            'SELECT encrypted_password, updated_at FROM shared_mailbox_passwords WHERE email = $1',
                            [email]
                        );
                        if (pwResult.rows.length > 0 && pwResult.rows[0].encrypted_password) {
                            password = decryptPassword(pwResult.rows[0].encrypted_password);
                            passwordUpdatedAt = pwResult.rows[0].updated_at;
                        }
                    } catch (pwErr) {
                        console.error(`Error getting password for ${email}:`, pwErr.message);
                    }

                    functionEmails.push({
                        function: func,
                        email: email,
                        password: password,
                        passwordUpdatedAt: passwordUpdatedAt,
                        server: 'mail.test.juroct.net',
                        imapPort: 993,
                        smtpPort: 587,
                        webmail: 'https://mail.test.juroct.net'
                    });
                }
            }
        } catch (emailErr) {
            console.error('Error loading function emails:', emailErr.message);
        }

        // 2. Get Nextcloud group folders
        let nextcloudFolders = [];
        try {
            if (member.authentik_user_id) {
                // Determine user's Nextcloud groups based on Authentik groups
                const userAuthentikGroups = [];

                // Check each managed group
                for (const [authentikGroup, nextcloudGroup] of Object.entries(AUTHENTIK_TO_NEXTCLOUD_GROUP)) {
                    try {
                        const isInGroup = await isUserInAuthentikGroup(member.authentik_user_id, authentikGroup);
                        if (isInGroup) {
                            userAuthentikGroups.push(nextcloudGroup);
                        }
                    } catch (groupErr) {
                        console.error(`Error checking group ${authentikGroup}:`, groupErr.message);
                    }
                }

                // Always add 'mitglieder' as all authenticated members should have it
                if (!userAuthentikGroups.includes('mitglieder')) {
                    userAuthentikGroups.push('mitglieder');
                }

                nextcloudFolders = await getNextcloudGroupFolders(userAuthentikGroups);
            }
        } catch (ncErr) {
            console.error('Error loading Nextcloud folders:', ncErr.message);
        }

        // 3. Determine system accesses
        const isVorstand = funktionen.some(f =>
            ['Präsident', 'Praesident', 'Aktuar', 'Kassier', 'Materialwart', 'Beisitzer', 'Beisitzerin'].includes(f)
        );
        const isKassier = funktionen.includes('Kassier');
        const isAdmin = funktionen.includes('Admin');
        const isSocialMedia = funktionen.some(f =>
            ['Social Media', 'Social-Media', 'SocialMedia'].includes(f)
        );

        const systemAccesses = [
            {
                system: 'Website',
                url: 'https://fwv-raura.ch',
                access: 'Mitglied',
                enabled: true
            },
            {
                system: 'Nextcloud',
                url: NEXTCLOUD_URL,
                access: 'Mitglied',
                enabled: true
            }
        ];

        if (isVorstand) {
            systemAccesses.push({
                system: 'Vorstand-Portal',
                url: 'https://fwv-raura.ch/vorstand.html',
                access: 'Vorstand',
                enabled: true
            });
        }

        if (isKassier) {
            systemAccesses.push({
                system: 'Kassensystem',
                url: 'https://kasse.fwv-raura.ch',
                access: 'Kassier',
                enabled: true
            });
        }

        if (isAdmin) {
            systemAccesses.push({
                system: 'Admin-Bereich',
                url: 'https://fwv-raura.ch/vorstand.html',
                access: 'Administrator',
                enabled: true
            });
        }

        if (isSocialMedia) {
            systemAccesses.push({
                system: 'Social Media Tools',
                url: NEXTCLOUD_URL + '/apps/files/?dir=/Marketing',
                access: 'Social Media',
                enabled: true
            });
        }

        // 4. Get events where user is organizer
        let organizerEvents = [];
        try {
            // First check if events table exists and has the needed columns
            const tableCheck = await pool.query(`
                SELECT column_name FROM information_schema.columns
                WHERE table_name = 'events'
                AND column_name IN ('id', 'title', 'start_date', 'end_date', 'organizer_email')
            `);

            if (tableCheck.rows.length >= 4) {
                // Check if optional columns exist
                const optionalCols = await pool.query(`
                    SELECT column_name FROM information_schema.columns
                    WHERE table_name = 'events'
                    AND column_name IN ('event_email', 'event_access_expires', 'organizer_name')
                `);
                const hasEventEmail = optionalCols.rows.some(r => r.column_name === 'event_email');
                const hasAccessExpires = optionalCols.rows.some(r => r.column_name === 'event_access_expires');
                const hasOrganizerName = optionalCols.rows.some(r => r.column_name === 'organizer_name');

                // Build dynamic query based on available columns
                const selectCols = ['id', 'title', 'start_date', 'end_date', 'organizer_email'];
                if (hasOrganizerName) selectCols.push('organizer_name');
                if (hasEventEmail) selectCols.push('event_email');
                if (hasAccessExpires) selectCols.push('event_access_expires');

                const eventsResult = await pool.query(`
                    SELECT ${selectCols.join(', ')}
                    FROM events
                    WHERE organizer_email = $1
                      AND (end_date >= CURRENT_DATE OR end_date IS NULL)
                    ORDER BY start_date ASC
                `, [req.user.email]);

                organizerEvents = eventsResult.rows.map(event => ({
                    id: event.id,
                    title: event.title,
                    startDate: event.start_date,
                    endDate: event.end_date,
                    organizerName: event.organizer_name || null,
                    hasEventAccess: hasEventEmail ? !!event.event_email : false,
                    eventEmail: hasEventEmail ? event.event_email : null,
                    accessExpires: hasAccessExpires ? event.event_access_expires : null,
                    dashboardUrl: `https://fwv-raura.ch/event-dashboard.html?id=${event.id}`
                }));
            }
        } catch (err) {
            console.error('Error fetching organizer events:', err.message);
        }

        // 5. Get SMB credentials based on user role
        let smbCredentials = null;
        try {
            const smbCredsPath = '/app/smb-credentials.json';
            if (require('fs').existsSync(smbCredsPath)) {
                const smbData = JSON.parse(require('fs').readFileSync(smbCredsPath, 'utf8'));
                // DEUTSCH: Benutzer-Zuordnung: Vorstand > Social-Media > Mitglied
                let smbUser = 'mitglied';
                if (isVorstand) {
                    smbUser = 'vorstand';
                } else if (isSocialMedia) {
                    smbUser = 'socialmedia';
                }
                const userCreds = smbData.users[smbUser];
                if (userCreds) {
                    smbCredentials = {
                        server: 'smb.fwv-raura.ch',
                        user: smbUser,
                        password: userCreds.password,
                        shares: userCreds.shares,
                        updatedAt: smbData.updatedAt,
                        connectUrl: 'smb://smb.fwv-raura.ch/'
                    };
                }
            }
        } catch (smbErr) {
            console.error('Error loading SMB credentials:', smbErr.message);
        }

        // 6. Get service account credentials
        // DEUTSCH: Service-Account Zugangsdaten (z.B. roterschopf fuer Kasse/KDS) fuer alle Mitglieder anzeigen
        let serviceAccounts = [];
        try {
            const saResult = await pool.query(
                'SELECT account_name, username, display_name, encrypted_password, description, rotation_days, updated_at FROM service_account_credentials ORDER BY account_name'
            );
            serviceAccounts = saResult.rows.map(sa => {
                const password = decryptPassword(sa.encrypted_password);
                const updatedAt = sa.updated_at;
                const nextRotation = new Date(updatedAt);
                nextRotation.setDate(nextRotation.getDate() + sa.rotation_days);
                return {
                    accountName: sa.account_name,
                    username: sa.username,
                    displayName: sa.display_name,
                    password: password,
                    description: sa.description,
                    rotationDays: sa.rotation_days,
                    updatedAt: updatedAt,
                    nextRotation: nextRotation.toISOString()
                };
            });
        } catch (saErr) {
            console.error('Error loading service account credentials:', saErr.message);
        }

        // DEUTSCH: Live-Passwort fuer Kasse (PWA) und Kueche (Android-App) vom
        // order-backend holen. Dort wird es woechentlich rotiert. Ersetzt einen evtl.
        // noch vorhandenen statischen 'order-system'-Eintrag aus der DB.
        try {
            const ORDER_INTERNAL_URL = process.env.ORDER_INTERNAL_URL || 'http://order-backend:3000';
            const ORDER_API_KEY = process.env.ORDER_API_KEY;
            if (ORDER_API_KEY) {
                const posResp = await axios.get(`${ORDER_INTERNAL_URL}/api/internal/pos-credential`, {
                    headers: { 'X-Order-API-Key': ORDER_API_KEY },
                    timeout: 4000
                });
                const pos = posResp.data;
                serviceAccounts = serviceAccounts.filter(sa => sa.accountName !== 'order-system');
                serviceAccounts.push({
                    accountName: 'order-system',
                    username: '',
                    displayName: 'Kasse & Kueche (gemeinsames Passwort)',
                    password: pos.password,
                    description: `Passwort fuer Kasse (order.fwv-raura.ch, PWA) und Kuechen-App. Rotiert automatisch alle ${pos.rotation_days || 7} Tage.`,
                    rotationDays: pos.rotation_days || 7,
                    updatedAt: pos.rotated_at,
                    nextRotation: pos.next_rotation
                });
            }
        } catch (posErr) {
            console.error('Error loading POS credential from order-backend:', posErr.message);
        }

        res.json({
            functionEmails,
            nextcloudFolders,
            systemAccesses,
            organizerEvents,
            smbCredentials,
            serviceAccounts
        });

    } catch (error) {
        console.error('Get accesses error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ============================================
// SERVICE ACCOUNT PASSWORD ROTATION
// DEUTSCH: Automatische Passwort-Rotation fuer Service-Accounts (z.B. roterschopf)
// DEUTSCH: Generiert alle X Tage ein neues Passwort und setzt es in Authentik
// ============================================

// DEUTSCH: Generiert ein sicheres zufaelliges Passwort (16 Zeichen, alphanumerisch + Sonderzeichen)
function generateSecurePassword(length = 16) {
    const chars = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%';
    let password = '';
    const randomBytes = crypto.randomBytes(length);
    for (let i = 0; i < length; i++) {
        password += chars[randomBytes[i] % chars.length];
    }
    return password;
}

// DEUTSCH: Setzt ein neues Passwort fuer einen Authentik-Benutzer via API
async function setAuthentikUserPassword(userId, newPassword) {
    const AUTHENTIK_API_URL = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const AUTHENTIK_API_TOKEN = process.env.AUTHENTIK_API_TOKEN;

    if (!AUTHENTIK_API_TOKEN) {
        throw new Error('AUTHENTIK_API_TOKEN not configured');
    }

    await axios.post(
        `${AUTHENTIK_API_URL}/api/v3/core/users/${userId}/set_password/`,
        { password: newPassword },
        {
            headers: {
                'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}`,
                'Content-Type': 'application/json'
            }
        }
    );
}

// DEUTSCH: Findet die Authentik User-ID anhand des Benutzernamens
async function getAuthentikUserByUsername(username) {
    const AUTHENTIK_API_URL = process.env.AUTHENTIK_URL || 'https://auth.fwv-raura.ch';
    const AUTHENTIK_API_TOKEN = process.env.AUTHENTIK_API_TOKEN;

    if (!AUTHENTIK_API_TOKEN) return null;

    const response = await axios.get(
        `${AUTHENTIK_API_URL}/api/v3/core/users/?search=${encodeURIComponent(username)}`,
        {
            headers: { 'Authorization': `Bearer ${AUTHENTIK_API_TOKEN}` }
        }
    );

    const user = response.data.results.find(u => u.username === username);
    return user || null;
}

// DEUTSCH: Prueft und rotiert Service-Account-Passwoerter wenn faellig
async function rotateServiceAccountPasswords() {
    console.log('Checking service account password rotation...');
    try {
        // Ensure table exists (idempotent)
        await pool.query(`
            CREATE TABLE IF NOT EXISTS service_account_credentials (
                id SERIAL PRIMARY KEY,
                account_name VARCHAR(100) NOT NULL UNIQUE,
                username VARCHAR(100) NOT NULL,
                display_name VARCHAR(200) NOT NULL,
                encrypted_password TEXT NOT NULL,
                description TEXT,
                rotation_days INTEGER NOT NULL DEFAULT 7,
                updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            )
        `);

        // DEUTSCH: Sicherstellen dass der roterschopf Service-Account existiert
        const existing = await pool.query(
            'SELECT id, updated_at, rotation_days FROM service_account_credentials WHERE account_name = $1',
            ['roterschopf']
        );

        if (existing.rows.length === 0) {
            // DEUTSCH: Erster Start - Account anlegen und initiales Passwort setzen
            console.log('Creating initial service account entry for roterschopf...');
            const initialPassword = generateSecurePassword();
            const authentikUser = await getAuthentikUserByUsername('roterschopf');

            if (authentikUser) {
                await setAuthentikUserPassword(authentikUser.pk, initialPassword);
                await pool.query(
                    `INSERT INTO service_account_credentials (account_name, username, display_name, encrypted_password, description, rotation_days)
                     VALUES ($1, $2, $3, $4, $5, $6)`,
                    ['roterschopf', 'roterschopf', 'Roter Schopf (Authentik)',
                     encryptPassword(initialPassword),
                     'Login fuer Kitchen Display Web (kitchen.fwv-raura.ch). Wird alle 7 Tage automatisch rotiert.',
                     7]
                );
                console.log('Service account roterschopf initialized with new password');
            } else {
                console.warn('Authentik user roterschopf not found - skipping initialization');
            }
        } else {
            // DEUTSCH: Pruefen ob Rotation faellig ist
            const sa = existing.rows[0];
            const daysSinceUpdate = (Date.now() - new Date(sa.updated_at).getTime()) / (1000 * 60 * 60 * 24);

            if (daysSinceUpdate >= sa.rotation_days) {
                console.log(`Rotating password for roterschopf (${Math.floor(daysSinceUpdate)} days since last rotation)...`);
                const newPassword = generateSecurePassword();
                const authentikUser = await getAuthentikUserByUsername('roterschopf');

                if (authentikUser) {
                    await setAuthentikUserPassword(authentikUser.pk, newPassword);
                    await pool.query(
                        'UPDATE service_account_credentials SET encrypted_password = $1, updated_at = NOW() WHERE account_name = $2',
                        [encryptPassword(newPassword), 'roterschopf']
                    );
                    console.log('Service account roterschopf password rotated successfully');
                } else {
                    console.warn('Authentik user roterschopf not found - skipping rotation');
                }
            } else {
                console.log(`Service account roterschopf: ${Math.floor(sa.rotation_days - daysSinceUpdate)} days until next rotation`);
            }
        }

        // DEUTSCH: Das Kassen-/Kuechen-Passwort ('order-system') wird nicht mehr hier
        // verwaltet. Es lebt jetzt im order-backend, rotiert dort woechentlich und wird
        // im accesses-Endpoint live abgefragt (GET /api/internal/pos-credential).
    } catch (error) {
        console.error('Service account password rotation error:', error.message);
    }
}

// Periodic sync of Authentik groups and profiles (every hour)
// DEUTSCH: Stündliche Synchronisation: Gruppen (Website->Authentik) und Profile (Authentik->Website)
/**
 * DEUTSCH: Periodischer Sync — nur noch Members->Authentik (Gruppen-Mitgliedschaften
 * basierend auf der Funktion). Profil-Sync Authentik->Members wurde abgeschaltet:
 * die Members-DB ist die alleinige Source of Truth fuer Profilfelder. Aenderungen
 * gehen sofort beim PUT /members/me oder PUT /members/:id an Authentik.
 */
async function periodicAuthentikSync() {
    console.log('Starting periodic Authentik group sync...');
    try {
        const result = await pool.query(`
            SELECT id, vorname, nachname, funktion, authentik_user_id
            FROM members
            WHERE authentik_user_id IS NOT NULL
        `);

        let groupsSynced = 0;
        for (const member of result.rows) {
            try {
                await syncMemberAuthentikGroups(member.authentik_user_id, member.funktion);
                groupsSynced++;
            } catch (error) {
                console.error(`Group sync failed for ${member.vorname} ${member.nachname}:`, error.message);
            }
        }

        console.log(`Periodic Authentik group sync completed: ${groupsSynced}/${result.rows.length}`);
    } catch (error) {
        console.error('Periodic Authentik sync error:', error.message);
    }
}

// --- Tiefkuehler-Alarm per SMS (src/kuehler-alarm.js) ------------------------
// Der Waechter legt SMS in kiosk_alarm_sms; der SMS-Gateway im PJC holt sie
// jede Minute ab (GET /kiosk/alarm-sms, X-Alarm-Key) und meldet, ob sie
// rausgingen. Scharf nur mit KUEHLER_ALARM=an.
const {
    kuehlerAlarm, alarmBenutzer, alarmEmpfaenger, pushTitel, schauenText, mitSchauer,
    stickerInhalt, stickerPruefen, stickerPasst,
} = require('./kuehler-alarm');

let alarmTabelleDa = false;
async function alarmTabelle() {
    if (alarmTabelleDa) return;
    await pool.query(`
        CREATE TABLE IF NOT EXISTS kiosk_alarm_sms (
            id SERIAL PRIMARY KEY,
            schluessel TEXT NOT NULL,
            art TEXT NOT NULL,
            nummer TEXT NOT NULL,
            name TEXT,
            text TEXT NOT NULL,
            erstellt TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            abgeholt TIMESTAMPTZ,
            gesendet TIMESTAMPTZ,
            fehler TEXT
        )`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS kiosk_alarm_einstellung (
            id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
            scharf BOOLEAN NOT NULL DEFAULT TRUE,
            bis TIMESTAMPTZ,
            von TEXT,
            geaendert TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await pool.query('INSERT INTO kiosk_alarm_einstellung (id) VALUES (1) ON CONFLICT DO NOTHING');
    // "Ich gehe schauen": wer sich um einen offenen Fall kuemmert.
    await pool.query(`
        CREATE TABLE IF NOT EXISTS kiosk_alarm_schauen (
            id SERIAL PRIMARY KEY,
            schluessel TEXT NOT NULL,
            member_id UUID,
            name TEXT NOT NULL,
            zeit TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await pool.query('ALTER TABLE kiosk_alarm_schauen ADD COLUMN IF NOT EXISTS vor_ort BOOLEAN NOT NULL DEFAULT false');
    // Geheimnis fuer die QR-Sticker an den Geraeten (stickerInhalt).
    await pool.query('ALTER TABLE kiosk_alarm_einstellung ADD COLUMN IF NOT EXISTS sticker_geheimnis TEXT');
    await pool.query('UPDATE kiosk_alarm_einstellung SET sticker_geheimnis = $1 WHERE id = 1 AND sticker_geheimnis IS NULL',
        [crypto.randomBytes(24).toString('hex')]);
    alarmTabelleDa = true;
}

/**
 * Scharf oder entschaerft (in der App umschaltbar). Entschaerft wird mit
 * Dauer; ist sie um, gilt der Alarm von selbst wieder als scharf.
 */
async function alarmEinstellung() {
    await alarmTabelle();
    const r = await pool.query('SELECT scharf, bis, von, geaendert FROM kiosk_alarm_einstellung WHERE id = 1');
    const e = r.rows[0];
    if (!e.scharf && e.bis && new Date(e.bis) <= new Date()) {
        await pool.query("UPDATE kiosk_alarm_einstellung SET scharf = TRUE, bis = NULL, von = 'automatisch', geaendert = NOW() WHERE id = 1");
        logWarn('KUEHLER-ALARM', { art: 'wieder scharf', grund: 'Dauer abgelaufen', entschaerft_von: e.von });
        return { scharf: true, bis: null, von: 'automatisch', geaendert: new Date() };
    }
    return e;
}

/** Wer den Alarm bekommt: Gruppen Vorstand und Roter Schopf (Authentik). */
async function kuehlerAlarmEmpfaenger() {
    const pks = alarmBenutzer(await gruppenDienst.liste());
    if (!pks.length) return [];
    const r = await pool.query(
        `SELECT vorname, nachname, mobile, telefon, status FROM members
          WHERE authentik_user_id::text = ANY($1::text[])`, [pks.map(String)]);
    return alarmEmpfaenger(r.rows);
}

/** Offene Faelle (gemeldet, noch keine Entwarnung) mit letzter Meldung und
 *  wer nachschaut (nur wer sich nach dem Alarm gemeldet hat). */
async function offeneAlarme() {
    await alarmTabelle();
    const r = await pool.query(`
        SELECT DISTINCT ON (a.schluessel) a.schluessel, a.text, a.erstellt,
               (SELECT MIN(b.erstellt) FROM kiosk_alarm_sms b
                 WHERE b.schluessel = a.schluessel AND b.art = 'alarm'
                   AND NOT EXISTS (SELECT 1 FROM kiosk_alarm_sms e WHERE e.schluessel = b.schluessel
                                    AND e.art = 'entwarnung' AND e.erstellt > b.erstellt)) AS seit
          FROM kiosk_alarm_sms a
         WHERE a.art IN ('alarm', 'erinnerung') AND a.erstellt > NOW() - INTERVAL '3 days'
           AND NOT EXISTS (SELECT 1 FROM kiosk_alarm_sms e WHERE e.schluessel = a.schluessel
                            AND e.art = 'entwarnung' AND e.erstellt > a.erstellt)
         ORDER BY a.schluessel, a.erstellt DESC`);
    const faelle = [];
    for (const f of r.rows) {
        const s = await pool.query(
            `SELECT member_id, name, zeit, vor_ort FROM kiosk_alarm_schauen
              WHERE schluessel = $1 AND zeit >= $2 ORDER BY zeit DESC LIMIT 1`, [f.schluessel, f.seit || f.erstellt]);
        const v = await pool.query(
            `SELECT MAX(zeit) AS zeit FROM kiosk_alarm_schauen
              WHERE schluessel = $1 AND zeit >= $2 AND vor_ort`, [f.schluessel, f.seit || f.erstellt]);
        faelle.push({
            schluessel: f.schluessel, text: f.text, seit: f.seit || f.erstellt,
            schaut: s.rows[0] || null, vor_ort_seit: v.rows[0]?.zeit || null,
        });
    }
    return faelle;
}

/** Dieselben Leute als Mitglieder-Ids fuer den App-Push - auch wer keine
 *  Handynummer hinterlegt hat. */
async function kuehlerAlarmMitglieder() {
    const pks = alarmBenutzer(await gruppenDienst.liste());
    if (!pks.length) return [];
    const r = await pool.query(
        `SELECT id FROM members WHERE authentik_user_id::text = ANY($1::text[])
            AND COALESCE(status, '') <> 'Ausgetreten'`, [pks.map(String)]);
    return r.rows.map(m => m.id);
}

async function kuehlerAlarmStarten() {
    await alarmTabelle();
    // Was vor dem Neustart gemeldet und nicht entwarnt wurde, gilt als gemeldet.
    const offen = await pool.query(`
        SELECT schluessel, EXTRACT(EPOCH FROM MAX(erstellt)) * 1000 AS zeit
          FROM kiosk_alarm_sms a
         WHERE art IN ('alarm', 'erinnerung') AND erstellt > NOW() - INTERVAL '1 day'
           AND NOT EXISTS (SELECT 1 FROM kiosk_alarm_sms e
                            WHERE e.schluessel = a.schluessel AND e.art = 'entwarnung' AND e.erstellt > a.erstellt)
         GROUP BY schluessel`);
    let waechter = kuehlerAlarm({ gemeldet: new Map(offen.rows.map(r => [r.schluessel, Number(r.zeit)])) });
    let entschaerft = false;
    let laeuft = false;
    async function takt() {
        if (laeuft) return;
        laeuft = true;
        try {
            // Entschaerft: nichts melden. Wieder scharf: neu zaehlen - was
            // dann noch nicht stimmt, meldet sich nach der ueblichen Wartezeit.
            const { scharf } = await alarmEinstellung();
            if (!scharf) {
                entschaerft = true;
                return;
            }
            if (entschaerft) {
                entschaerft = false;
                waechter = kuehlerAlarm();
            }
            const z = await roterSchopfDienst.zustand();
            // Wer nachschaut, steht in der Erinnerung; wer vor Ort war,
            // verschiebt sie auf 12 h.
            const laufend = new Map((await offeneAlarme()).map(f => [f.schluessel, f]));
            const vorOrt = new Map([...laufend].filter(([, f]) => f.vor_ort_seit)
                .map(([k, f]) => [k, new Date(f.vor_ort_seit).getTime()]));
            const meldungen = waechter.pruefen(z.kuehlung, vorOrt);
            if (!meldungen.length) return;
            for (const m of meldungen) {
                if (m.art === 'erinnerung') m.text = mitSchauer(m.text, laufend.get(m.schluessel)?.schaut);
            }
            const empfaenger = await kuehlerAlarmEmpfaenger();
            const pushAn = await kuehlerAlarmMitglieder().catch(() => []);
            for (const m of meldungen) {
                logWarn('KUEHLER-ALARM', { art: m.art, schluessel: m.schluessel, text: m.text, empfaenger: empfaenger.length, push: pushAn.length });
                for (const e of empfaenger) {
                    await pool.query(
                        'INSERT INTO kiosk_alarm_sms (schluessel, art, nummer, name, text) VALUES ($1, $2, $3, $4, $5)',
                        [m.schluessel, m.art, e.nummer, e.name, m.text]);
                }
                // Zusaetzlich als Push in der App (gleiche Leute, gleicher Text).
                // notificationType kuehler_alarm: ab Mitglieder-App 1.0.36 baut
                // die App die Mitteilung selbst, mit Knopf "Ich gehe schauen".
                const titel = pushTitel(m.art);
                for (const id of pushAn) {
                    sendAlarmPush(id, titel, m.text, { alarm: m.art, schluessel: m.schluessel }).catch(() => {});
                }
            }
        } catch (error) {
            console.error('Kuehler-Alarm:', error.message);
        } finally {
            laeuft = false;
        }
    }
    setInterval(takt, 60 * 1000);
    console.log('Kuehler-Alarm scharf');
}

// Scharf stellen und entschaerfen: Gruppe Roter Schopf, Vorstand, admin
// (wie Songs ergaenzen - nicht, wer bloss Schicht hat).
app.get('/kiosk/kuehler-alarm', authenticateToken, roterSchopfGruppe, async (req, res) => {
    try {
        const e = await alarmEinstellung();
        res.json({ ...e, aktiv: process.env.KUEHLER_ALARM === 'an', offen: await offeneAlarme() });
    } catch (error) {
        console.error('GET /kiosk/kuehler-alarm:', error.message);
        res.status(500).json({ error: 'Alarm-Einstellung nicht lesbar' });
    }
});

async function stickerGeheimnis() {
    await alarmTabelle();
    return (await pool.query('SELECT sticker_geheimnis FROM kiosk_alarm_einstellung WHERE id = 1')).rows[0]?.sticker_geheimnis;
}

// "Ich gehe schauen" zu einem offenen Fall: alle anderen erfahren es per Push
// und SMS; Erinnerungen nennen den Namen. Mit { sticker } (QR-Sticker am
// Geraet gescannt, "Ich bin vor Ort"): die naechste Erinnerung erst 12 h danach.
app.post('/kiosk/kuehler-alarm/schauen', authenticateToken, roterSchopfGruppe, async (req, res) => {
    try {
        const offen = await offeneAlarme();
        const schluessel = String(req.body?.schluessel || '');
        let messstelle = null;
        if (req.body?.sticker !== undefined) {
            messstelle = stickerPruefen(await stickerGeheimnis(), req.body.sticker);
            if (!messstelle) return res.status(403).json({ error: 'Das ist kein Vor-Ort-Sticker eines Tiefkühlers' });
        }
        const vorOrt = messstelle !== null;
        const fall = schluessel ? offen.find(f => f.schluessel === schluessel)
            : offen.find(f => !vorOrt || stickerPasst(messstelle, f.schluessel));
        if (!fall) return res.status(404).json({ error: 'Kein offener Alarm' });
        if (vorOrt && !stickerPasst(messstelle, fall.schluessel)) {
            return res.status(403).json({ error: 'Der Sticker gehört zu einem anderen Tiefkühler' });
        }
        const ich = await mitgliedZurAnmeldung(req).catch(() => null);
        const name = ich ? `${ich.vorname || ''} ${ich.nachname || ''}`.trim()
            : (req.user?.name || req.user?.preferred_username || req.user?.email || 'Jemand');
        if (!vorOrt && fall.schaut && (ich ? fall.schaut.member_id === ich.id : fall.schaut.name === name)) {
            return res.json({ ok: true, schaut: fall.schaut, schon: true });
        }
        const r = await pool.query(
            `INSERT INTO kiosk_alarm_schauen (schluessel, member_id, name, vor_ort) VALUES ($1, $2, $3, $4)
             RETURNING member_id, name, zeit, vor_ort`,
            [fall.schluessel, ich?.id || null, name, vorOrt]);
        const text = schauenText(name, fall.text, vorOrt);
        logWarn('KUEHLER-ALARM', { art: vorOrt ? 'vor Ort' : 'schaut nach', schluessel: fall.schluessel, name });
        // SMS an alle ausser der Person selbst (gleiche Empfaenger wie der Alarm).
        const eigeneNummern = new Set([ich?.mobile, ich?.telefon].map(n => n && require('./kuehler-alarm').smsNummer(n)).filter(Boolean));
        for (const e of await kuehlerAlarmEmpfaenger()) {
            if (eigeneNummern.has(e.nummer)) continue;
            await pool.query(
                'INSERT INTO kiosk_alarm_sms (schluessel, art, nummer, name, text) VALUES ($1, $2, $3, $4, $5)',
                [fall.schluessel, 'schauen', e.nummer, e.name, text]);
        }
        for (const id of await kuehlerAlarmMitglieder().catch(() => [])) {
            if (ich && id === ich.id) continue;
            sendAlarmPush(id, vorOrt ? 'Tiefkühler: jemand ist vor Ort' : 'Tiefkühler: jemand schaut nach', text,
                { alarm: 'schauen', schluessel: fall.schluessel }).catch(() => {});
        }
        res.json({ ok: true, schaut: r.rows[0] });
    } catch (error) {
        console.error('POST /kiosk/kuehler-alarm/schauen:', error.message);
        res.status(500).json({ error: 'Nicht gespeichert' });
    }
});

// Inhalte der QR-Sticker zum Ausdrucken, je Tiefkuehler einer.
app.get('/kiosk/kuehler-alarm/sticker', authenticateToken, roterSchopfGruppe, async (req, res) => {
    try {
        const geheimnis = await stickerGeheimnis();
        const z = await roterSchopfDienst.zustand();
        res.json({
            sticker: (z.kuehlung || []).map(k => ({
                messstelle: k.messstelle, name: k.name || k.messstelle, inhalt: stickerInhalt(geheimnis, k.messstelle),
            })),
        });
    } catch (error) {
        console.error('GET /kiosk/kuehler-alarm/sticker:', error.message);
        res.status(500).json({ error: 'Sticker nicht verfügbar' });
    }
});

const ALARM_STUNDEN = [1, 4, 24];

app.put('/kiosk/kuehler-alarm', authenticateToken, roterSchopfGruppe, async (req, res) => {
    try {
        await alarmTabelle();
        const scharf = req.body?.scharf === true;
        // Entschaerfen nur mit Dauer aus der Liste - oder ausdruecklich "bis von Hand" (null).
        const stunden = req.body?.stunden === null ? null : Number(req.body?.stunden);
        if (!scharf && stunden !== null && !ALARM_STUNDEN.includes(stunden)) {
            return res.status(400).json({ error: `Dauer: ${ALARM_STUNDEN.join(', ')} Stunden oder bis von Hand` });
        }
        const von = req.user?.name || req.user?.preferred_username || req.user?.email || '?';
        await pool.query(
            `UPDATE kiosk_alarm_einstellung SET scharf = $1, bis = $2, von = $3, geaendert = NOW() WHERE id = 1`,
            [scharf, scharf || stunden === null ? null : new Date(Date.now() + stunden * 3600e3), von]);
        logWarn('KUEHLER-ALARM', { art: scharf ? 'scharf gestellt' : 'entschaerft', stunden: scharf ? null : stunden, von });
        res.json({ ...(await alarmEinstellung()), aktiv: process.env.KUEHLER_ALARM === 'an' });
    } catch (error) {
        console.error('PUT /kiosk/kuehler-alarm:', error.message);
        res.status(500).json({ error: 'Alarm-Einstellung nicht gespeichert' });
    }
});

function alarmSchluessel(req, res, next) {
    const s = process.env.ALARM_SMS_KEY;
    if (s && req.get('X-Alarm-Key') === s) return next();
    // Zum Ansehen im Browser: Schluessel in der Adresse, aber nur fuer die
    // Vorschau (die nichts abholt) - abholen geht nur mit Kopfzeile.
    if (s && req.method === 'GET' && req.query.vorschau === '1' && req.query.key === s) return next();
    return res.status(401).json({ error: 'Kein Zugang' });
}

// Der SMS-Gateway holt ab. Was abgeholt, aber nach 5 min nicht bestaetigt
// ist, kommt nochmals; aelter als 12 h verschickt niemand mehr.
app.get('/kiosk/alarm-sms', alarmSchluessel, async (req, res) => {
    try {
        await alarmTabelle();
        // ?vorschau=1: nur ansehen - nichts wird als abgeholt markiert, der
        // Gateway bekommt alles wie sonst.
        if (req.query.vorschau === '1') {
            const v = await pool.query(`
                SELECT id, art, nummer, text, erstellt, abgeholt FROM kiosk_alarm_sms
                 WHERE gesendet IS NULL AND fehler IS NULL AND erstellt > NOW() - INTERVAL '12 hours'
                 ORDER BY id`);
            return res.json({ vorschau: true, sms: v.rows });
        }
        const r = await pool.query(`
            UPDATE kiosk_alarm_sms SET abgeholt = NOW()
             WHERE id IN (SELECT id FROM kiosk_alarm_sms
                           WHERE gesendet IS NULL AND fehler IS NULL
                             AND erstellt > NOW() - INTERVAL '12 hours'
                             AND (abgeholt IS NULL OR abgeholt < NOW() - INTERVAL '5 minutes')
                           ORDER BY id LIMIT 20)
            RETURNING id, nummer, text`);
        res.json({ sms: r.rows });
    } catch (error) {
        console.error('GET /kiosk/alarm-sms:', error.message);
        res.status(500).json({ error: 'Warteschlange nicht lesbar' });
    }
});

app.post('/kiosk/alarm-sms/:id', alarmSchluessel, async (req, res) => {
    try {
        await alarmTabelle();
        const ok = req.body?.ok === true;
        await pool.query(
            'UPDATE kiosk_alarm_sms SET gesendet = CASE WHEN $2 THEN NOW() END, fehler = CASE WHEN $2 THEN NULL ELSE $3 END WHERE id = $1',
            [Number(req.params.id), ok, String(req.body?.fehler || 'abgelehnt').slice(0, 300)]);
        res.json({ ok: true });
    } catch (error) {
        console.error('POST /kiosk/alarm-sms/:id:', error.message);
        res.status(500).json({ error: 'Nicht gespeichert' });
    }
});

// Start server
// DEUTSCH: Server starten, periodische Synchronisationen und Passwort-Rotation einrichten
app.listen(PORT, () => {
    console.log(`API-Members running on port ${PORT}`);

    // Benutzernamen fuer Mitglieder ohne E-Mail (siehe benutzernamenSicherstellen)
    benutzernamenSicherstellen();

    if (process.env.KUEHLER_ALARM === 'an') {
        kuehlerAlarmStarten().catch(e => console.error('Kuehler-Alarm nicht gestartet:', e.message));
    }

    // Run initial sync and rotation after 30 seconds (to allow container to fully start)
    setTimeout(() => {
        periodicAuthentikSync();
        rotateServiceAccountPasswords();
    }, 30000);

    // Authentik sync every hour
    setInterval(() => {
        periodicAuthentikSync();
    }, 60 * 60 * 1000); // 1 hour

    // Service account password rotation check every hour
    // DEUTSCH: Prueft stuendlich ob eine Passwort-Rotation faellig ist (alle 7 Tage)
    setInterval(() => {
        rotateServiceAccountPasswords();
    }, 60 * 60 * 1000); // 1 hour
});
