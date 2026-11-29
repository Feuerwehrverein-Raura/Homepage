// Schichten eines Anlasses anlegen, aendern, loeschen
// (`…/shifts-as-organizer`). Eingeteilte bekommen bei Aenderungen und beim
// Loeschen vom Backend eine Nachricht.
//
// Beim Aendern bleibt das Datum der Schicht, wie es ist (die alte iOS-App
// setzte es auf heute); geschickt wird nur, was sich geaendert hat.

import 'package:fwv_core/fwv_core.dart';
import 'package:material_ui/material_ui.dart';

import '../bausteine.dart';
import '../modelle.dart';
import '../zugang.dart';
import 'anmeldung_screens.dart';

/// Reiter "Schichten" eines Anlasses: Liste mit Belegung, Antippen zum
/// Aendern, "+" fuer eine neue Schicht. Pro Schicht "Person eintragen":
/// meldet sich jemand muendlich fuer diese Schicht, oeffnet das das
/// Formular mit der Schicht schon angekreuzt.
class SchichtenAnsicht extends StatelessWidget {
  const SchichtenAnsicht({
    super.key,
    required this.verwaltung,
    required this.anlass,
    required this.neuLaden,
  });

  final AnlassVerwaltung verwaltung;
  final VerwalteterAnlass anlass;
  final Future<void> Function() neuLaden;

  Future<void> _formular(BuildContext context, {Schicht? schicht}) async {
    final ok = await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (_) =>
            SchichtFormular(verwaltung: verwaltung, anlass: anlass.anlass, schicht: schicht),
      ),
    );
    if (ok == true) await neuLaden();
  }

  Future<void> _personEintragen(BuildContext context, Schicht schicht) async {
    final ok = await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (_) => PersonHinzufuegenScreen(
          verwaltung: verwaltung,
          anlass: anlass.anlass,
          vorauswahl: [schicht.id],
        ),
      ),
    );
    if (ok == true) await neuLaden();
  }

  /// Nur Vorstand: fuer jedes Zeitfenster ohne Springer eine
  /// Springer-Schicht anlegen (wie vorstand.html).
  Future<void> _springer(BuildContext context) async {
    final neu = springerSchichten(anlass.anlass.schichten.map(SchichtEntwurf.aus));
    if (neu.isEmpty) {
      meldung(
        context,
        anlass.anlass.schichten.any((s) => s.bereich != 'Springer')
            ? 'Alle Zeitfenster haben schon Springer.'
            : 'Keine Zeitfenster - zuerst andere Schichten (Bar, Küche …) anlegen.',
      );
      return;
    }
    final ok = await nachfragen(
      context,
      titel: neu.length == 1
          ? '1 Springer-Schicht anlegen?'
          : '${neu.length} Springer-Schichten anlegen?',
      text: 'Je eine Springer-Schicht für jedes Zeitfenster, das noch keine hat.',
      ja: 'Anlegen',
      gefaehrlich: false,
    );
    if (!ok || !context.mounted) return;
    try {
      for (final s in neu) {
        await verwaltung.zugang.schichtAnlegen(anlass.anlass.id, s);
      }
      if (context.mounted) meldung(context, 'Springer-Schichten angelegt');
    } on Object catch (e) {
      if (context.mounted) meldung(context, fehlerText(e));
    }
    await neuLaden();
  }

  @override
  Widget build(BuildContext context) {
    final schichten = anlass.anlass.schichten;
    final eintragen = verwaltung.zugang.rechte(anlass).hinzufuegen;
    return Scaffold(
      resizeToAvoidBottomInset: false,
      floatingActionButton: FloatingActionButton.extended(
        heroTag: 'schicht-neu',
        onPressed: () => _formular(context),
        icon: const Icon(Icons.add),
        label: const Text('Schicht'),
      ),
      body: RefreshIndicator(
        onRefresh: neuLaden,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: mitSystemleiste(context, const EdgeInsets.fromLTRB(12, 8, 12, 96)),
          children: [
            if (verwaltung.zugang.kannAnlegen && schichten.isNotEmpty)
              Align(
                alignment: Alignment.centerLeft,
                child: ActionChip(
                  key: const Key('springer-generieren'),
                  avatar: const Icon(Icons.directions_run, size: 18),
                  label: const Text('Springer generieren'),
                  onPressed: () => _springer(context),
                ),
              ),
            if (schichten.isEmpty)
              const Padding(
                padding: EdgeInsets.all(24),
                child: Text(
                  'Noch keine Schichten. Mit „Schicht“ legst du die erste an.',
                  textAlign: TextAlign.center,
                ),
              ),
            for (final s in schichten)
              Card(
                key: Key('schicht-${s.id}'),
                margin: const EdgeInsets.symmetric(vertical: 4),
                clipBehavior: Clip.antiAlias,
                child: InkWell(
                  onTap: () => _formular(context, schicht: s),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        SchichtZeile(schicht: s),
                        if (eintragen)
                          Align(
                            alignment: Alignment.centerRight,
                            child: TextButton.icon(
                              key: Key('schicht-person-${s.id}'),
                              onPressed: () => _personEintragen(context, s),
                              icon: const Icon(Icons.person_add_alt, size: 18),
                              label: const Text('Person eintragen'),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class SchichtFormular extends StatefulWidget {
  const SchichtFormular({
    super.key,
    required this.verwaltung,
    required Anlass this.anlass,
    this.schicht,
  }) : entwurf = null,
       startDatum = null;

  /// Ohne Anlass (der wird erst noch angelegt): speichert nichts, sondern
  /// gibt den [SchichtEntwurf] zurueck.
  const SchichtFormular.lokal({super.key, required this.verwaltung, this.entwurf, this.startDatum})
    : anlass = null,
      schicht = null;

  final AnlassVerwaltung verwaltung;

  /// null: lokal (siehe [SchichtFormular.lokal]).
  final Anlass? anlass;

  /// null: neue Schicht.
  final Schicht? schicht;

  /// Lokal: die Schicht, die geaendert wird (null: neu).
  final SchichtEntwurf? entwurf;

  /// Lokal: Datum einer neuen Schicht (erster Tag des Anlasses).
  final DateTime? startDatum;

  @override
  State<SchichtFormular> createState() => _SchichtFormularState();
}

class _SchichtFormularState extends State<SchichtFormular> {
  final _form = GlobalKey<FormState>();
  late final SchichtEntwurf? _original = widget.schicht == null
      ? null
      : SchichtEntwurf.aus(widget.schicht!);
  late final SchichtEntwurf _e = switch ((widget.schicht, widget.entwurf)) {
    (final Schicht s, _) => SchichtEntwurf.aus(s),
    (_, final SchichtEntwurf e) => SchichtEntwurf(
      name: e.name,
      bereich: e.bereich,
      beschreibung: e.beschreibung,
      datum: e.datum,
      von: e.von,
      bis: e.bis,
      gebraucht: e.gebraucht,
    ),
    // Neue Schicht: am ersten Tag des Anlasses.
    _ => SchichtEntwurf(datum: widget.startDatum ?? Zeitpunkt.ausDb(widget.anlass?.beginn)?.datum),
  };
  late final Future<EventOptionen> _optionen = widget.verwaltung.zugang.optionen();
  bool _laeuft = false;

  AnlassVerwaltungZugang get _dienst => widget.verwaltung.zugang;

  Future<void> _speichern() async {
    if (!(_form.currentState?.validate() ?? false)) return;
    if (_e.datum == null) {
      meldung(context, 'Bitte ein Datum wählen.');
      return;
    }
    final anlass = widget.anlass;
    if (anlass == null) {
      Navigator.of(context).pop(_e);
      return;
    }
    setState(() => _laeuft = true);
    try {
      final original = _original;
      var geschickt = true;
      if (original == null) {
        await _dienst.schichtAnlegen(anlass.id, _e);
      } else {
        geschickt = await _dienst.schichtAendern(anlass.id, widget.schicht!.id, original, _e);
      }
      if (!mounted) return;
      meldung(context, geschickt ? 'Schicht gespeichert' : 'Nichts geändert');
      Navigator.of(context).pop(geschickt);
    } on Object catch (e) {
      if (mounted) meldung(context, fehlerText(e));
    } finally {
      if (mounted) setState(() => _laeuft = false);
    }
  }

  Future<void> _loeschen() async {
    final s = widget.schicht!;
    final belegt = s.app.belegung.besetzt + s.app.belegung.angefragt;
    bool nachricht;
    if (belegt > 0) {
      final antwort = await benachrichtigenFragen(
        context,
        titel: 'Schicht löschen?',
        text: 'Die Schicht wird entfernt; $belegt ${belegt == 1 ? 'Person ist' : 'Personen sind'} eingeteilt.',
        ohne: 'Löschen ohne Nachricht',
        mit: 'Löschen und benachrichtigen',
      );
      if (antwort == null) return;
      nachricht = antwort;
    } else {
      if (!await nachfragen(context, titel: 'Schicht löschen?', text: 'Die Schicht wird entfernt.', ja: 'Löschen')) {
        return;
      }
      nachricht = false;
    }
    if (!mounted) return;
    setState(() => _laeuft = true);
    try {
      await _dienst.schichtLoeschen(widget.anlass!.id, s.id, benachrichtigen: nachricht);
      if (!mounted) return;
      meldung(context, 'Schicht gelöscht');
      Navigator.of(context).pop(true);
    } on Object catch (e) {
      if (mounted) meldung(context, fehlerText(e));
    } finally {
      if (mounted) setState(() => _laeuft = false);
    }
  }

  Future<void> _datum() async {
    final start = _e.datum ?? DateTime.now();
    final d = await showDatePicker(
      context: context,
      initialDate: start,
      firstDate: DateTime(start.year - 2),
      lastDate: DateTime(start.year + 3),
    );
    if (d != null) setState(() => _e.datum = d);
  }

  Future<void> _uhrzeit(bool von) async {
    final alt = von ? _e.von : _e.bis;
    final m = RegExp(r'^(\d{2}):(\d{2})$').firstMatch(alt);
    final z = await showTimePicker(
      context: context,
      initialTime: m == null
          ? const TimeOfDay(hour: 12, minute: 0)
          : TimeOfDay(hour: int.parse(m[1]!), minute: int.parse(m[2]!)),
    );
    if (z == null) return;
    final text = '${z.hour.toString().padLeft(2, '0')}:${z.minute.toString().padLeft(2, '0')}';
    setState(() => von ? _e.von = text : _e.bis = text);
  }

  @override
  Widget build(BuildContext context) {
    final neu = widget.schicht == null && widget.entwurf == null;
    return Scaffold(
      appBar: AppBar(title: Text(neu ? 'Neue Schicht' : 'Schicht ändern')),
      body: FutureBuilder<EventOptionen>(
        future: _optionen,
        builder: (context, o) {
          final bereiche = o.data?.bereiche ?? const [(wert: 'Allgemein', text: 'Allgemein')];
          final liste = [
            ...bereiche,
            if (!bereiche.any((b) => b.wert == _e.bereich)) (wert: _e.bereich, text: _e.bereich),
          ];
          return Form(
            key: _form,
            child: ListView(
              padding: mitSystemleiste(context, const EdgeInsets.all(16)),
              children: [
                TextFormField(
                  key: const Key('schicht-name'),
                  initialValue: _e.name,
                  decoration: const InputDecoration(
                    labelText: 'Name *',
                    hintText: 'z.B. Schicht 1',
                  ),
                  validator: (v) =>
                      (v == null || v.trim().isEmpty) ? 'Bitte einen Namen angeben.' : null,
                  onChanged: (v) => _e.name = v,
                ),
                const SizedBox(height: 12),
                DropdownButtonFormField<String>(
                  initialValue: _e.bereich,
                  isExpanded: true,
                  decoration: const InputDecoration(labelText: 'Bereich'),
                  items: [
                    for (final b in liste) DropdownMenuItem(value: b.wert, child: Text(b.text)),
                  ],
                  onChanged: (v) => setState(() => _e.bereich = v ?? _e.bereich),
                ),
                const SizedBox(height: 12),
                TextFormField(
                  initialValue: _e.beschreibung,
                  decoration: const InputDecoration(labelText: 'Beschreibung'),
                  onChanged: (v) => _e.beschreibung = v,
                ),
                const SizedBox(height: 16),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    OutlinedButton.icon(
                      key: const Key('schicht-datum'),
                      onPressed: _datum,
                      icon: const Icon(Icons.calendar_today_outlined, size: 18),
                      label: Text(_e.datum == null ? 'Datum wählen' : schweizerDatum(_e.datum!)),
                    ),
                    OutlinedButton.icon(
                      onPressed: () => _uhrzeit(true),
                      icon: const Icon(Icons.schedule, size: 18),
                      label: Text(_e.von.isEmpty ? 'Von' : 'Von ${_e.von}'),
                    ),
                    OutlinedButton.icon(
                      onPressed: () => _uhrzeit(false),
                      icon: const Icon(Icons.schedule, size: 18),
                      label: Text(_e.bis.isEmpty ? 'Bis' : 'Bis ${_e.bis}'),
                    ),
                  ],
                ),
                const SizedBox(height: 16),
                ZahlWaehler(
                  titel: 'Benötigt',
                  wert: _e.gebraucht,
                  max: 100,
                  aendern: (n) => setState(() => _e.gebraucht = n),
                ),
                if (widget.schicht != null) ...[
                  const SizedBox(height: 24),
                  OutlinedButton.icon(
                    onPressed: _laeuft ? null : _loeschen,
                    style: OutlinedButton.styleFrom(
                      foregroundColor: Theme.of(context).colorScheme.error,
                    ),
                    icon: const Icon(Icons.delete_outline),
                    label: const Text('Schicht löschen'),
                  ),
                ],
              ],
            ),
          );
        },
      ),
      bottomNavigationBar: UntenLeiste(
        kinder: [
          FilledButton(
            key: const Key('schicht-speichern'),
            onPressed: _laeuft ? null : _speichern,
            child: const Text('Speichern'),
          ),
        ],
      ),
    );
  }
}
