// Formulare rund um Anmeldungen: aendern/loeschen, Person eintragen, andere
// Schicht vorschlagen, Angemeldete informieren. Vorbild: members-ios
// OrganizerRegistrationSheets.swift, members-android Add-/
// EditRegistrationDialog.
//
// Anmeldung aendern schickt nur geaenderte Felder (AnmeldungEntwurf);
// Begleitpersonen, Allergien und Menue stehen nicht im Formular und bleiben
// erhalten — anders als in der alten iOS-App.

import 'package:fwv_core/fwv_core.dart';
import 'package:material_ui/material_ui.dart';

import '../bausteine.dart';
import '../daten.dart';
import '../modelle.dart';
import '../zugang.dart';

String? _pflicht(String? wert, String text) => (wert == null || wert.trim().isEmpty) ? text : null;

String? _emailPruefen(String? wert) {
  final t = wert?.trim() ?? '';
  if (t.isEmpty) return null;
  return RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(t)
      ? null
      : 'Bitte eine gültige E-Mail-Adresse angeben.';
}

// ---------------------------------------------------------------------------

class AnmeldungBearbeitenScreen extends StatefulWidget {
  const AnmeldungBearbeitenScreen({
    super.key,
    required this.verwaltung,
    required this.anlass,
    required this.anmeldung,
  });

  final AnlassVerwaltung verwaltung;
  final VerwalteterAnlass anlass;
  final VerwalteteAnmeldung anmeldung;

  @override
  State<AnmeldungBearbeitenScreen> createState() => _AnmeldungBearbeitenScreenState();
}

class _AnmeldungBearbeitenScreenState extends State<AnmeldungBearbeitenScreen> {
  final _form = GlobalKey<FormState>();
  late final AnmeldungEntwurf _e = AnmeldungEntwurf.aus(widget.anmeldung);
  bool _laeuft = false;

  VerwalteteAnmeldung get _r => widget.anmeldung;

  List<Schicht> get _schichten => widget.anlass.anlass.schichten;

  /// Schicht an- oder abwaehlen. Danach stehen nur noch Schichten dieses
  /// Anlasses in der Auswahl (eine geloeschte Schicht faellt weg).
  void _schicht(String id, bool an) {
    final neu = _e.schichtIds.toSet();
    an ? neu.add(id) : neu.remove(id);
    setState(
      () => _e.schichtIds = [
        for (final s in _schichten)
          if (neu.contains(s.id)) s.id,
      ],
    );
  }

  Future<void> _speichern() async {
    if (!(_form.currentState?.validate() ?? false)) return;
    // Nur fragen, wenn sich etwas aendert (sonst geht ohnehin nichts raus).
    var nachricht = false;
    if (_e.aenderungen(AnmeldungEntwurf.aus(_r), gast: !_r.mitglied).isNotEmpty) {
      final antwort = await benachrichtigenFragen(
        context,
        titel: 'Änderung speichern?',
        text: 'Die Anmeldung von ${_r.name} wird geändert.',
        ohne: 'Speichern ohne Nachricht',
        mit: 'Speichern und benachrichtigen',
      );
      if (antwort == null || !mounted) return;
      nachricht = antwort;
    }
    setState(() => _laeuft = true);
    try {
      final geschickt = await widget.verwaltung.zugang.anmeldungAendern(
        widget.anlass.anlass.id,
        _r,
        _e,
        benachrichtigen: nachricht,
      );
      if (!mounted) return;
      meldung(context, geschickt ? 'Anmeldung gespeichert' : 'Nichts geändert');
      Navigator.of(context).pop(geschickt);
    } on Object catch (e) {
      if (mounted) meldung(context, fehlerText(e));
    } finally {
      if (mounted) setState(() => _laeuft = false);
    }
  }

  Future<void> _loeschen() async {
    final nachricht = await benachrichtigenFragen(
      context,
      titel: 'Anmeldung löschen?',
      text: 'Die Anmeldung von ${_r.name} wird entfernt.',
      ohne: 'Löschen ohne Nachricht',
      mit: 'Löschen und benachrichtigen',
    );
    if (nachricht == null || !mounted) return;
    setState(() => _laeuft = true);
    try {
      await widget.verwaltung.zugang.anmeldungLoeschen(
        widget.anlass.anlass.id,
        _r.id,
        benachrichtigen: nachricht,
      );
      if (!mounted) return;
      meldung(context, 'Anmeldung gelöscht');
      Navigator.of(context).pop(true);
    } on Object catch (e) {
      if (mounted) meldung(context, fehlerText(e));
    } finally {
      if (mounted) setState(() => _laeuft = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final gast = !_r.mitglied;
    final bleibt = [
      if (_r.begleitpersonen.isNotEmpty)
        'Begleitpersonen: ${_r.begleitpersonen.map((b) => b.name).join(', ')}',
      if (_r.allergien != null) 'Allergien: ${_r.allergien}',
      if (_r.menue != null) 'Menü: ${_r.menue}',
      // Ohne Schichten am Anlass laesst sich nichts waehlen - nur anzeigen.
      if (_schichten.isEmpty)
        for (final s in _r.schichten) 'Schicht: ${s.beschriftung}',
    ];
    return Scaffold(
      appBar: AppBar(title: const Text('Anmeldung ändern')),
      body: Form(
        key: _form,
        child: ListView(
          padding: mitSystemleiste(context, const EdgeInsets.all(16)),
          children: [
            if (gast) ...[
              TextFormField(
                initialValue: _e.name,
                decoration: const InputDecoration(labelText: 'Name *'),
                textCapitalization: TextCapitalization.words,
                validator: (v) => _pflicht(v, 'Bitte einen Namen angeben.'),
                onChanged: (v) => _e.name = v,
              ),
              const SizedBox(height: 12),
              TextFormField(
                initialValue: _e.email,
                decoration: const InputDecoration(labelText: 'E-Mail'),
                keyboardType: TextInputType.emailAddress,
                autocorrect: false,
                validator: _emailPruefen,
                onChanged: (v) => _e.email = v,
              ),
            ] else
              ListTile(
                contentPadding: EdgeInsets.zero,
                leading: const Icon(Icons.badge_outlined),
                title: Text(_r.name),
                subtitle: Text(
                  [
                    ?_r.email,
                    'Mitglied — Name und E-Mail stehen im Mitgliederverzeichnis',
                  ].join('\n'),
                ),
              ),
            const SizedBox(height: 12),
            TextFormField(
              initialValue: _e.telefon,
              decoration: const InputDecoration(labelText: 'Telefon'),
              keyboardType: TextInputType.phone,
              onChanged: (v) => _e.telefon = v,
            ),
            const SizedBox(height: 16),
            ZahlWaehler(
              titel: 'Personen',
              wert: _e.personen,
              max: 50,
              aendern: (n) => setState(() => _e.personen = n),
            ),
            const SizedBox(height: 12),
            TextFormField(
              initialValue: _e.bemerkung,
              decoration: const InputDecoration(labelText: 'Bemerkung'),
              minLines: 2,
              maxLines: 5,
              onChanged: (v) => _e.bemerkung = v,
            ),
            const SizedBox(height: 16),
            DropdownButtonFormField<String>(
              key: const Key('anmeldung-status'),
              initialValue: _e.status,
              decoration: const InputDecoration(labelText: 'Status'),
              items: [
                const DropdownMenuItem(value: 'pending', child: Text('offen')),
                const DropdownMenuItem(value: 'approved', child: Text('bestätigt')),
                const DropdownMenuItem(value: 'rejected', child: Text('abgelehnt')),
                if (!['pending', 'approved', 'rejected'].contains(_r.status))
                  DropdownMenuItem(value: _r.status, child: Text(_r.statusText ?? _r.status)),
              ],
              onChanged: (v) => setState(() => _e.status = v ?? _e.status),
            ),
            if (_schichten.isNotEmpty) ...[
              const SizedBox(height: 20),
              Text('Schichten', style: t.textTheme.titleSmall),
              SchichtAuswahl(
                key: const Key('anmeldung-schichten'),
                schichten: _schichten,
                gewaehlt: _e.schichtIds.toSet(),
                aendern: _schicht,
              ),
            ],
            if (bleibt.isNotEmpty) ...[
              const SizedBox(height: 20),
              Text('Bleibt unverändert', style: t.textTheme.titleSmall),
              const SizedBox(height: 4),
              for (final b in bleibt) Text(b, style: t.textTheme.bodyMedium),
            ],
            if (widget.anlass.rechte.loeschen) ...[
              const SizedBox(height: 24),
              OutlinedButton.icon(
                onPressed: _laeuft ? null : _loeschen,
                style: OutlinedButton.styleFrom(foregroundColor: t.colorScheme.error),
                icon: const Icon(Icons.delete_outline),
                label: const Text('Anmeldung löschen'),
              ),
            ],
          ],
        ),
      ),
      bottomNavigationBar: UntenLeiste(
        kinder: [
          FilledButton(
            key: const Key('anmeldung-speichern'),
            onPressed: _laeuft ? null : _speichern,
            child: const Text('Speichern'),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------

/// Person von Hand eintragen (muendlich oder telefonisch gemeldet): Mitglied
/// aus dem Verzeichnis oder Gast, auf Wunsch gleich in Schichten. Wird gleich
/// bestaetigt. Vom Knopf an einer Schicht kommt [vorauswahl] mit.
class PersonHinzufuegenScreen extends StatefulWidget {
  const PersonHinzufuegenScreen({
    super.key,
    required this.verwaltung,
    required this.anlass,
    this.vorauswahl = const [],
  });

  final AnlassVerwaltung verwaltung;
  final Anlass anlass;

  /// Schicht-IDs, die schon angekreuzt sind.
  final List<String> vorauswahl;

  @override
  State<PersonHinzufuegenScreen> createState() => _PersonHinzufuegenScreenState();
}

class _PersonHinzufuegenScreenState extends State<PersonHinzufuegenScreen> {
  final _form = GlobalKey<FormState>();
  late final Future<List<VerzeichnisMitglied>> _verzeichnis = widget.verwaltung.zugang
      .mitgliederVerzeichnis();
  // Helfer-Register: darf der Zugang es nicht lesen (403) oder fehlt das
  // Netz, gibt es still keine Helfer - Mitglieder und Gaeste gehen trotzdem.
  late final Future<List<Helfer>> _helferFuture = _helferLaden();
  List<Helfer> _helferGeladen = const [];

  Future<List<Helfer>> _helferLaden() async {
    try {
      return await widget.verwaltung.zugang.helferListe();
    } on Object {
      return const [];
    }
  }
  bool _alsGast = false;
  String _suche = '';
  VerzeichnisMitglied? _mitglied;
  Helfer? _helfer;
  String _name = '';
  String _email = '';
  String _telefon = '';
  String _bemerkung = '';
  late final Set<String> _schichtIds = {...widget.vorauswahl};
  bool _laeuft = false;

  List<Schicht> get _gewaehlteSchichten => [
    for (final s in widget.anlass.schichten)
      if (_schichtIds.contains(s.id)) s,
  ];

  /// Mitglieder, die zur Suche passen (leer, solange das Verzeichnis laedt).
  List<VerzeichnisMitglied> _treffer(List<VerzeichnisMitglied> alle) => [
    for (final m in alle)
      if (suchePasst(m.name, _suche)) m,
  ];

  /// Helfer aus dem Register, die zur Suche passen.
  List<Helfer> _helferTreffer() => [
    for (final h in _helferGeladen)
      if (suchePasst(h.name, _suche)) h,
  ];

  /// Geladenes Verzeichnis, fuer "Eintragen" ohne Antippen.
  List<VerzeichnisMitglied>? _geladen;

  @override
  void initState() {
    super.initState();
    _helferFuture.then((l) {
      if (mounted) setState(() => _helferGeladen = l);
    });
  }

  bool get _hatPerson => _mitglied != null || _helfer != null;

  String get _personName => _alsGast ? _name.trim() : (_mitglied?.name ?? _helfer!.name);

  Future<void> _speichern() async {
    // Doppeltipp im selben Frame: nur einmal eintragen (das Backend lehnt
    // dieselbe Person sonst mit 409 ab).
    if (_laeuft) return;
    if (!_alsGast && !_hatPerson) {
      // Name getippt, aber den Treffer nicht angetippt (Ursula Stadelmann,
      // Weihnachtshock 2026): bei genau einem Treffer den nehmen - ueber
      // Mitglieder und Helfer zusammen.
      final mitglieder = _suche.trim().isEmpty
          ? const <VerzeichnisMitglied>[]
          : _treffer(_geladen ?? const []);
      final helfer = _suche.trim().isEmpty ? const <Helfer>[] : _helferTreffer();
      if (mitglieder.length + helfer.length == 1) {
        setState(() {
          if (mitglieder.isNotEmpty) {
            _mitglied = mitglieder.single;
          } else {
            _helfer = helfer.single;
          }
        });
      } else {
        meldung(
          context,
          mitglieder.length + helfer.length == 0
              ? 'Bitte ein Mitglied suchen und in der Liste antippen.'
              : 'Mehrere passen – bitte die richtige Person in der Liste antippen.',
        );
        return;
      }
    }
    if (!(_form.currentState?.validate() ?? false)) return;
    final nachricht = await benachrichtigenFragen(
      context,
      titel: 'Person eintragen?',
      text: '$_personName wird eingetragen.',
      ohne: 'Eintragen ohne Nachricht',
      mit: 'Eintragen und benachrichtigen',
    );
    if (nachricht == null || !mounted) return;
    setState(() => _laeuft = true);
    try {
      final warnung = await widget.verwaltung.zugang.personHinzufuegen(
        widget.anlass.id,
        NeuePerson(
          mitgliedId: _alsGast ? null : _mitglied?.id,
          helferId: _alsGast ? null : _helfer?.id,
          name: _alsGast ? _name : null,
          email: _alsGast ? _email : null,
          telefon: _alsGast ? _telefon : null,
          personen: 1,
          bemerkung: _bemerkung,
          // In der Reihenfolge der Schichten, nur die dieses Anlasses.
          schichtIds: [for (final s in _gewaehlteSchichten) s.id],
        ),
        benachrichtigen: nachricht,
      );
      if (!mounted) return;
      final wer = _personName;
      meldung(context, warnung == null ? '$wer eingetragen' : '$wer eingetragen. $warnung');
      Navigator.of(context).pop(true);
    } on Object catch (e) {
      if (mounted) meldung(context, fehlerText(e));
    } finally {
      if (mounted) setState(() => _laeuft = false);
    }
  }

  Widget _mitgliedWahl() => FutureBuilder<List<VerzeichnisMitglied>>(
    future: _verzeichnis,
    builder: (context, v) {
      if (v.hasError) return Text(fehlerText(v.error!));
      if (!v.hasData) {
        return const Padding(
          padding: EdgeInsets.all(16),
          child: Center(child: CircularProgressIndicator()),
        );
      }
      _geladen = v.data;
      final s = _suche.trim();
      final treffer = _treffer(v.data!);
      final helferTreffer = _helferTreffer();
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_hatPerson)
            Card(
              child: ListTile(
                key: const Key('person-gewaehlt'),
                leading: const Icon(Icons.check_circle),
                title: Text(_mitglied?.name ?? _helfer!.name),
                subtitle: _helfer != null
                    ? const Text('Helfer')
                    : (_mitglied!.funktion == null ? null : Text(_mitglied!.funktion!)),
                trailing: IconButton(
                  onPressed: () => setState(() {
                    _mitglied = null;
                    _helfer = null;
                  }),
                  icon: const Icon(Icons.close),
                  tooltip: 'Andere Person',
                ),
              ),
            )
          else ...[
            TextField(
              key: const Key('mitglied-suche'),
              decoration: const InputDecoration(
                labelText: 'Mitglied oder Helfer suchen',
                prefixIcon: Icon(Icons.search),
              ),
              onChanged: (t) => setState(() => _suche = t),
            ),
            // Nur so viele wie noetig zeichnen; das Verzeichnis hat einige
            // hundert Eintraege.
            for (final m in treffer.take(s.isEmpty ? 15 : 40))
              ListTile(
                title: Text(m.name),
                subtitle: m.funktion == null ? null : Text(m.funktion!),
                onTap: () => setState(() => _mitglied = m),
              ),
            // Helfer aus dem Register (Nichtmitglieder): als solche gekennzeichnet.
            for (final h in helferTreffer.take(s.isEmpty ? 15 : 40))
              ListTile(
                key: Key('helfer-treffer-${h.id}'),
                leading: const Icon(Icons.handshake_outlined),
                title: Text(h.name),
                subtitle: const Text('Helfer'),
                onTap: () => setState(() => _helfer = h),
              ),
            // Kein Mitglied: gleich als Gast weiter, mit dem gesuchten Namen.
            // Vorher endete die Suche hier (Josua, Weihnachtshock 2026).
            if (treffer.isEmpty && helferTreffer.isEmpty) ...[
              const Padding(padding: EdgeInsets.all(8), child: Text('Kein Mitglied gefunden.')),
              FilledButton.tonalIcon(
                key: const Key('als-gast-eintragen'),
                onPressed: () => setState(() {
                  _name = _suche.trim();
                  _alsGast = true;
                }),
                icon: const Icon(Icons.person_add_alt),
                label: Text('«${_suche.trim()}» als Gast eintragen'),
              ),
            ],
          ],
        ],
      );
    },
  );

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final schichten = widget.anlass.schichten;
    final gewaehlt = _gewaehlteSchichten;
    return Scaffold(
      appBar: AppBar(title: const Text('Person eintragen')),
      body: Form(
        key: _form,
        child: ListView(
          padding: mitSystemleiste(context, const EdgeInsets.all(16)),
          children: [
            // Oben sichtbar, wofuer eingetragen wird (vor allem vom Knopf an
            // der Schicht aus) - die Auswahl selbst steht weiter unten. Immer
            // genau ein Kind, damit die Felder darunter ihren Platz in der
            // Liste behalten (sonst uebernimmt ein Feld den Zustand eines
            // anderen, z.B. "Name" den leeren der "E-Mail").
            if (gewaehlt.isEmpty)
              const SizedBox.shrink()
            else
              Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: Card(
                  key: const Key('person-schichten-kurz'),
                  margin: EdgeInsets.zero,
                  child: ListTile(
                    leading: const Icon(Icons.event_available_outlined),
                    title: Text(gewaehlt.length == 1 ? 'Für die Schicht' : 'Für die Schichten'),
                    subtitle: Text(
                      [
                        for (final s in gewaehlt)
                          [
                            s.app.bereichText ?? s.name ?? '',
                            ?s.app.datumText,
                            ?s.app.zeitText,
                          ].join(' · '),
                      ].join('\n'),
                    ),
                  ),
                ),
              ),
            SegmentedButton<bool>(
              segments: const [
                ButtonSegment(
                  value: false,
                  label: Text('Mitglied'),
                  icon: Icon(Icons.badge_outlined),
                ),
                ButtonSegment(value: true, label: Text('Gast'), icon: Icon(Icons.person_outline)),
              ],
              selected: {_alsGast},
              onSelectionChanged: (w) => setState(() => _alsGast = w.first),
            ),
            const SizedBox(height: 12),
            if (_alsGast) ...[
              TextFormField(
                // Wert mitgeben: weggescrollt baut die Liste das Feld neu.
                initialValue: _name,
                decoration: const InputDecoration(labelText: 'Name *'),
                textCapitalization: TextCapitalization.words,
                validator: (v) => _pflicht(v, 'Bitte einen Namen angeben.'),
                onChanged: (v) => _name = v,
              ),
              const SizedBox(height: 12),
              TextFormField(
                // Wert mitgeben: weggescrollt baut die Liste das Feld neu.
                initialValue: _email,
                decoration: const InputDecoration(labelText: 'E-Mail'),
                keyboardType: TextInputType.emailAddress,
                autocorrect: false,
                validator: _emailPruefen,
                onChanged: (v) => _email = v,
              ),
              const SizedBox(height: 12),
              TextFormField(
                // Wert mitgeben: weggescrollt baut die Liste das Feld neu.
                initialValue: _telefon,
                decoration: const InputDecoration(labelText: 'Telefon'),
                keyboardType: TextInputType.phone,
                onChanged: (v) => _telefon = v,
              ),
            ] else
              _mitgliedWahl(),
            if (schichten.isNotEmpty) ...[
              const SizedBox(height: 20),
              Text('Schichten', style: t.textTheme.titleSmall),
              Text('Ohne Auswahl: Anmeldung ohne Schicht.', style: t.textTheme.bodySmall),
              SchichtAuswahl(
                schichten: schichten,
                gewaehlt: _schichtIds,
                aendern: (id, an) =>
                    setState(() => an ? _schichtIds.add(id) : _schichtIds.remove(id)),
              ),
            ],
            // Keine Personenzahl: jede Person ein eigener Eintrag, damit die
            // Liste so viele Eintraege wie Personen hat (api-events lehnt
            // mehr als 1 ab).
            const SizedBox(height: 16),
            TextFormField(
              // Eigener Schluessel: ohne Schichten steht hier beim Umschalten
              // auf Gast die E-Mail und uebernaehme sonst diesen Text.
              key: const Key('person-bemerkung'),
              // Wert mitgeben: weggescrollt baut die Liste das Feld neu.
              initialValue: _bemerkung,
              decoration: const InputDecoration(labelText: 'Bemerkung'),
              minLines: 1,
              maxLines: 4,
              onChanged: (v) => _bemerkung = v,
            ),
            const SizedBox(height: 8),
            Text('Die Anmeldung ist gleich bestätigt.', style: t.textTheme.bodySmall),
          ],
        ),
      ),
      bottomNavigationBar: UntenLeiste(
        kinder: [
          FilledButton(
            key: const Key('person-eintragen'),
            onPressed: _laeuft ? null : _speichern,
            child: const Text('Eintragen'),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------

/// Einer angemeldeten Person eine andere Schicht vorschlagen. Das Backend
/// schickt eine E-Mail mit "Ja"/"Nein"-Link.
class AlternativeScreen extends StatefulWidget {
  const AlternativeScreen({
    super.key,
    required this.verwaltung,
    required this.anlass,
    required this.anmeldung,
  });

  final AnlassVerwaltung verwaltung;
  final Anlass anlass;
  final VerwalteteAnmeldung anmeldung;

  @override
  State<AlternativeScreen> createState() => _AlternativeScreenState();
}

class _AlternativeScreenState extends State<AlternativeScreen> {
  String? _schichtId;
  String _kommentar = '';
  bool _laeuft = false;

  List<Schicht> get _schichten => [
    for (final s in widget.anlass.schichten)
      if (!widget.anmeldung.schichtIds.contains(s.id)) s,
  ];

  String _text(Schicht s) => [
    s.app.bereichText ?? s.name,
    s.app.datumText,
    s.app.zeitText,
  ].whereType<String>().join(' · ');

  Future<void> _senden() async {
    final s = _schichten.firstWhere((s) => s.id == _schichtId);
    setState(() => _laeuft = true);
    try {
      final text = await widget.verwaltung.zugang.alternativeVorschlagen(
        widget.anlass.id,
        widget.anmeldung.id,
        schichtId: s.id,
        schichtText: _text(s),
        email: widget.anmeldung.email!,
        kommentar: _kommentar,
      );
      if (!mounted) return;
      meldung(context, text);
      Navigator.of(context).pop(true);
    } on Object catch (e) {
      if (mounted) meldung(context, fehlerText(e));
    } finally {
      if (mounted) setState(() => _laeuft = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final r = widget.anmeldung;
    return Scaffold(
      appBar: AppBar(title: const Text('Andere Schicht')),
      body: ListView(
        padding: mitSystemleiste(context, const EdgeInsets.symmetric(vertical: 8)),
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
            child: Text(
              '${r.name} bekommt eine E-Mail an ${r.email} und kann den Vorschlag annehmen oder ablehnen.',
              style: t.textTheme.bodyMedium,
            ),
          ),
          if (_schichten.isEmpty)
            const Padding(
              padding: EdgeInsets.all(16),
              child: Text('Es gibt keine andere Schicht.'),
            ),
          RadioGroup<String>(
            groupValue: _schichtId,
            onChanged: (v) => setState(() => _schichtId = v),
            child: Column(
              children: [
                for (final s in _schichten)
                  RadioListTile<String>(
                    value: s.id,
                    title: Text(_text(s)),
                    subtitle: s.app.belegung.text == null ? null : Text(s.app.belegung.text!),
                  ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.all(16),
            child: TextField(
              decoration: const InputDecoration(labelText: 'Nachricht (optional)'),
              minLines: 2,
              maxLines: 5,
              onChanged: (v) => _kommentar = v,
            ),
          ),
        ],
      ),
      bottomNavigationBar: UntenLeiste(
        kinder: [
          FilledButton(
            onPressed: _laeuft || _schichtId == null ? null : _senden,
            child: const Text('Vorschlag senden'),
          ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------

/// Alle Angemeldeten informieren; danach steht, wen die Nachricht wie
/// erreicht hat — und wen nicht.
class MitteilenScreen extends StatefulWidget {
  const MitteilenScreen({super.key, required this.verwaltung, required this.anlass});

  final AnlassVerwaltung verwaltung;
  final Anlass anlass;

  @override
  State<MitteilenScreen> createState() => _MitteilenScreenState();
}

class _MitteilenScreenState extends State<MitteilenScreen> {
  final _form = GlobalKey<FormState>();
  late final _betreff = TextEditingController(text: 'Änderung: ${widget.anlass.titel}');

  /// Vorlage: Anrede und Gruss schreibt man selbst - es kommt nichts dazu.
  late final _nachricht = TextEditingController(
    text: 'Hallo zusammen\n\n\n\nFreundliche Grüsse\n${widget.anlass.organisator ?? ''}'.trimRight(),
  );
  MitteilungErgebnis? _ergebnis;
  bool _laeuft = false;

  @override
  void dispose() {
    _betreff.dispose();
    _nachricht.dispose();
    super.dispose();
  }

  Future<void> _senden() async {
    if (!(_form.currentState?.validate() ?? false)) return;
    setState(() => _laeuft = true);
    try {
      final e = await widget.verwaltung.zugang.mitteilen(
        widget.anlass.id,
        betreff: _betreff.text,
        nachricht: _nachricht.text,
      );
      if (mounted) setState(() => _ergebnis = e);
    } on Object catch (e) {
      if (mounted) meldung(context, fehlerText(e));
    } finally {
      if (mounted) setState(() => _laeuft = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final e = _ergebnis;
    return Scaffold(
      appBar: AppBar(title: const Text('Angemeldete informieren')),
      body: Form(
        key: _form,
        child: ListView(
          padding: mitSystemleiste(context, const EdgeInsets.all(16)),
          children: [
            if (e == null) ...[
              Text(
                'Geht an alle offenen und bestätigten Anmeldungen: per E-Mail, an Mitglieder mit '
                'Briefzustellung per Post, dazu eine Mitteilung in der App.\n'
                'Die Nachricht geht genau so raus, wie sie hier steht – Anrede und Gruss '
                'kommen nicht automatisch dazu.',
                style: t.textTheme.bodyMedium,
              ),
              const SizedBox(height: 16),
              TextFormField(
                controller: _betreff,
                decoration: const InputDecoration(labelText: 'Betreff *'),
                validator: (v) => _pflicht(v, 'Bitte einen Betreff angeben.'),
              ),
              const SizedBox(height: 12),
              TextFormField(
                key: const Key('mitteilung-text'),
                controller: _nachricht,
                decoration: const InputDecoration(labelText: 'Nachricht *'),
                minLines: 5,
                maxLines: 12,
                validator: (v) => _pflicht(v, 'Bitte eine Nachricht schreiben.'),
              ),
            ] else ...[
              Text(e.laeuft ? 'Wird verschickt' : 'Gesendet', style: t.textTheme.titleLarge),
              if (e.laeuft) ...[
                const SizedBox(height: 4),
                Text(
                  e.hinweis ?? 'Du bekommst eine Mitteilung, sobald alles raus ist.',
                  key: const Key('mitteilung-laeuft'),
                  style: t.textTheme.bodyMedium,
                ),
                const SizedBox(height: 4),
                Text('Bisher:', style: t.textTheme.titleSmall),
              ],
              const SizedBox(height: 8),
              ListTile(
                leading: const Icon(Icons.mail_outline),
                title: Text('Per E-Mail: ${e.perEmail}'),
              ),
              if (e.perPost > 0)
                ListTile(
                  leading: const Icon(Icons.local_post_office_outlined),
                  title: Text('Per Post: ${e.perPost}'),
                ),
              ListTile(
                leading: const Icon(Icons.notifications_outlined),
                title: Text('Mitteilung in der App: ${e.perPush}'),
              ),
              if (e.uebersprungen > 0)
                ListTile(
                  leading: const Icon(Icons.block),
                  title: Text('Übersprungen: ${e.uebersprungen}'),
                ),
              if (e.nichtErreicht.isNotEmpty) ...[
                const SizedBox(height: 8),
                Text(
                  'Nicht erreicht — bitte selbst informieren:',
                  style: t.textTheme.titleSmall?.copyWith(color: t.colorScheme.error),
                ),
                for (final n in e.nichtErreicht) Text('• $n'),
              ],
            ],
          ],
        ),
      ),
      bottomNavigationBar: UntenLeiste(
        kinder: [
          if (e == null)
            FilledButton.icon(
              key: const Key('mitteilung-senden'),
              onPressed: _laeuft ? null : _senden,
              icon: const Icon(Icons.send),
              label: const Text('Senden'),
            )
          else
            FilledButton(
              onPressed: () => Navigator.of(context).pop(false),
              child: const Text('Fertig'),
            ),
        ],
      ),
    );
  }
}
