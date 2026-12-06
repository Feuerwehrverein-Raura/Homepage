-- DEUTSCH: Helfer-Register (Dezember 2026). Nicht-Mitglieder, die in einer
-- Arbeitsschicht geholfen haben, sind zum naechsten Helferanlass eingeladen
-- (events.helfer_einladen). Dasselbe legt api-events beim Start an
-- (src/helfer.js, SCHEMA_SQL).

CREATE TABLE IF NOT EXISTS helfer (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    email TEXT,
    telefon TEXT,
    notiz TEXT,
    aktiv BOOLEAN NOT NULL DEFAULT TRUE,
    erstellt_von TEXT,
    erstellt_am TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    geaendert_am TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_helfer_email ON helfer (LOWER(email));

ALTER TABLE registrations ADD COLUMN IF NOT EXISTS helfer_id UUID REFERENCES helfer(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_registrations_helfer ON registrations (helfer_id);

ALTER TABLE events ADD COLUMN IF NOT EXISTS helfer_einladen BOOLEAN NOT NULL DEFAULT FALSE;
