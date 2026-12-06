// Nachricht per E-Mail und/oder Brief verfassen (docs/vorstand-funktionen.md,
// Abschnitt 7, Phase 2): Versandart, Empfaenger (alle, Status, Zustellart,
// Auswahl), Vorlage, Betreff und Text mit Platzhaltern, Vorschau (E-Mail als
// Text, Brief als PDF vom Backend), Rueckfrage mit Zahlen pro Kanal und
// Kosten, Ergebnis.
//
// Vorbild: vorstand-desktop (pages/dispatch, SendTab). Das Brief-HTML baut
// das Backend (POST /dispatch/brief), nicht die App. Eigene Anhaenge (PDF,
// JPG, PNG) gehen mit jeder E-Mail mit, an Briefe haengt das Backend nur die
// PDFs als weitere Seiten. Entwuerfe liegen auf dem Server (fuer den ganzen
// Vorstand, ohne Anhaenge); nach dem Senden wird der geladene Entwurf
// geloescht. Zeitgesteuertes Senden gibt es hier nicht.

import 'package:fwv_anlass/fwv_anlass.dart';
import 'package:material_ui/material_ui.dart';

import '../../dienste.dart';
import '../../mitglieder/modelle.dart';
import '../../versand/einladung.dart';
import '../../versand/versand.dart';
import '../../versand/versand_dienst.dart';
import '../../zeit.dart';
import 'empfaenger_auswahl.dart';
import 'versand_bausteine.dart';
import 'vorschau_seite.dart';
import 'vorlagen_screen.dart';

class VerfassenAnsicht extends StatefulWidget {
  const VerfassenAnsicht({super.key, required this.dienste, this.entwurf});

  final VorstandDienste dienste;

  /// Betreff und Text zum Start (z.B. Einladung zu einem Anlass).
  final NachrichtEntwurf? entwurf;

  @override
  State<VerfassenAnsicht> createState() => _VerfassenAnsichtState();
}

/// Ohne Vorlagen (Fehler) geht das Verfassen trotzdem.
typedef _Daten = ({
  List<VorstandMitglied> mitglieder,
  List<Vorlage> vorlagen,
  HelferAuswahl? helfer,
});

class _VerfassenAnsichtState extends State<VerfassenAnsicht> {
  final _betreff = TextEditingController();
  final _text = TextEditingController();
  var _art = Versandart.auto;
  var _wahl = const Empfaengerwahl();
  var _staging = false;
  String? _vorlage;
  var _sendet = false;
  var _vorschauLaedt = false;
  (int, int)? _fortschritt;
  VersandErgebnis? _ergebnis;
  final _anhaenge = <Anhang>[];

  /// Helfer dazu nehmen: Standard bei einer Einladung zum Helferanlass an,
  /// sonst («Auch alle Helfer anfragen») aus. null = noch nicht gewaehlt.
  bool? _helferAn;

  /// Geladener bzw. zuletzt gespeicherter Entwurf (Speichern ueberschreibt ihn).
  String? _entwurfId;
  var _speichert = false;

  VersandDienst get _dienst => widget.dienste.versand;

  @override
  void initState() {
    super.initState();
    if (widget.entwurf case final e?) {
      _betreff.text = e.betreff;
      _text.text = e.text;
    }
    _betreff.addListener(_neu);
    _text.addListener(_neu);
  }

  void _neu() => setState(() {});

  @override
  void dispose() {
    _betreff.dispose();
    _text.dispose();
    super.dispose();
  }

  Future<_Daten> _laden() async {
    final vorlagen = _dienst.vorlagen().then<List<Vorlage>>(
      (v) => v,
      onError: (_) => const <Vorlage>[],
    );
    // Helfer duerfen fehlen (kein Helferanlass, kein Recht, Fehler): dann
    // gibt es den Schalter nicht.
    final anlassId = widget.entwurf?.anlassId;
    final helfer = anlassId != null ? _dienst.helferEingeladen(anlassId) : _dienst.helferAlle();
    final mitglieder = await widget.dienste.mitglieder.liste();
    return (mitglieder: mitglieder, vorlagen: await vorlagen, helfer: await helfer);
  }

  /// Die Helfer, die mitgehen (leer ohne Schalter oder bei "aus").
  List<HelferEmpfaenger> _helferWahl(HelferAuswahl? h) {
    if (h == null || h.helfer.isEmpty) return const [];
    return (_helferAn ?? h.einladung) ? h.helfer : const [];
  }

  bool get _vollstaendig => _betreff.text.trim().isNotEmpty && _text.text.trim().isNotEmpty;

  Future<void> _vorlageWaehlen(Vorlage? v) async {
    if (v == null) {
      setState(() => _vorlage = null);
      return;
    }
    if (_betreff.text.trim().isNotEmpty || _text.text.trim().isNotEmpty) {
      final ok = await nachfragen(
        context,
        titel: 'Vorlage übernehmen?',
        text: 'Betreff und Text werden durch «${v.name}» ersetzt.',
        ja: 'Ersetzen',
        gefaehrlich: false,
      );
      if (!ok || !mounted) return;
    }
    setState(() {
      _vorlage = v.id;
      _betreff.text = v.betreff;
      _text.text = v.text;
    });
  }

  Future<void> _entwurfSpeichern() async {
    setState(() => _speichert = true);
    try {
      final e = await _dienst.entwurfSpeichern(
        id: _entwurfId,
        betreff: _betreff.text,
        text: _text.text,
        art: _art,
        wahl: _wahl,
        anlassId: widget.entwurf?.anlassId,
      );
      _entwurfId = e.id;
      if (mounted) {
        meldung(
          context,
          _anhaenge.isEmpty
              ? 'Entwurf gespeichert.'
              : 'Entwurf gespeichert – Anhänge werden nicht mitgespeichert.',
        );
      }
    } on Object catch (e) {
      if (mounted) meldung(context, fehlerText(e));
    } finally {
      if (mounted) setState(() => _speichert = false);
    }
  }

  /// Liste der Entwuerfe; Antippen laedt, Papierkorb loescht.
  Future<void> _entwuerfeZeigen() async {
    final gewaehlt = await showModalBottomSheet<GespeicherterEntwurf>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (context) => _EntwurfListe(dienst: _dienst),
    );
    if (gewaehlt == null || !mounted) return;
    if (_betreff.text.trim().isNotEmpty || _text.text.trim().isNotEmpty) {
      final ok = await nachfragen(
        context,
        titel: 'Entwurf laden?',
        text: 'Betreff, Text und Empfänger werden durch «${gewaehlt.betreff}» ersetzt.',
        ja: 'Laden',
        gefaehrlich: false,
      );
      if (!ok || !mounted) return;
    }
    setState(() {
      _entwurfId = gewaehlt.id;
      _betreff.text = gewaehlt.betreff;
      _text.text = gewaehlt.text;
      _art = gewaehlt.art;
      _wahl = gewaehlt.wahl;
      _vorlage = null;
    });
  }

  void _platzhalterEinfuegen(String name) {
    final p = '{{$name}}';
    final wert = _text.value;
    final sel = wert.selection;
    final von = sel.isValid ? sel.start : wert.text.length;
    final bis = sel.isValid ? sel.end : von;
    _text.value = TextEditingValue(
      text: wert.text.replaceRange(von, bis, p),
      selection: TextSelection.collapsed(offset: von + p.length),
    );
  }

  Future<void> _auswaehlen(List<VorstandMitglied> mitglieder) async {
    final ids = await empfaengerAuswaehlen(
      context,
      mitglieder: mitglieder,
      gewaehlt: _wahl.ids,
      schnellwahl: [
        ('Mit E-Mail-Zustellung', (m) => hatEmail(m) && m.zustellungEmail),
        ('Mit Post-Zustellung', (m) => m.zustellungPost && hatPostadresse(m)),
      ],
    );
    if (ids != null) setState(() => _wahl = _wahl.mit(ids: ids));
  }

  Future<void> _briefVorschau(VorstandMitglied probe) async {
    setState(() => _vorschauLaedt = true);
    await pdfAnsehen(
      context,
      widget.dienste.umgebung,
      () => _dienst.briefVorschau(
        mitgliedId: probe.id,
        betreff: _betreff.text,
        text: _text.text,
        anlassId: widget.entwurf?.anlassId,
      ),
      pdfName('Vorschau', mitgliedName(probe)),
    );
    if (mounted) setState(() => _vorschauLaedt = false);
  }

  Future<void> _senden(Versandplan plan, List<HelferEmpfaenger> helfer) async {
    if (!_vollstaendig || (plan.leer && !helfer.any((h) => h.mitEmail))) return;
    final mitPost = plan.post.isNotEmpty;
    final ok = await nachfragen(
      context,
      titel: 'Nachricht senden?',
      text: versandRueckfrage(
        plan,
        betreff: _betreff.text,
        staging: _staging,
        anhaenge: [for (final a in _anhaenge) a.dateiname],
        helfer: helfer,
      ),
      ja: mitPost && !_staging ? 'Senden und Briefe bezahlen' : 'Senden',
      gefaehrlich: mitPost && !_staging,
    );
    if (!ok || !mounted) return;
    setState(() {
      _sendet = true;
      _ergebnis = null;
    });
    final ergebnis = await _dienst.senden(
      plan,
      betreff: _betreff.text,
      text: _text.text,
      staging: mitPost && _staging,
      anlassId: widget.entwurf?.anlassId,
      anhaenge: List.of(_anhaenge),
      helfer: helfer,
      fortschritt: (f, g) {
        if (mounted) setState(() => _fortschritt = (f, g));
      },
    );
    if (!mounted) return;
    setState(() {
      _sendet = false;
      _fortschritt = null;
      _ergebnis = ergebnis;
      // Kein versehentliches zweites Senden an dieselben Leute.
      if (ergebnis.emails + ergebnis.briefe + ergebnis.helferEmails > 0) {
        if (_entwurfId case final id?) _dienst.entwurfLoeschen(id).ignore();
        _entwurfId = null;
        _betreff.clear();
        _text.clear();
        _vorlage = null;
        _anhaenge.clear();
      }
    });
  }

  @override
  Widget build(BuildContext context) => LadeAnsicht<_Daten>(laden: _laden, bauen: _inhalt);

  Widget _inhalt(BuildContext context, _Daten daten, Future<void> Function() neuLaden) {
    final empfaenger = empfaengerWaehlen(daten.mitglieder, _wahl);
    final plan = versandPlanen(empfaenger, _art);
    final helfer = _helferWahl(daten.helfer);
    final fortschritt = _fortschritt;
    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: mitSystemleiste(
        context,
        const EdgeInsets.fromLTRB(16, 12, 16, 24),
        maxBreite: kartenBreite,
      ),
      children: [
        KartenSpalten(
          minBreite: 420,
          children: [
            Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _versandart(context, plan),
                _empfaenger(context, daten.mitglieder, empfaenger, plan, daten.helfer, helfer),
              ],
            ),
            Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _inhaltKarte(context, daten.vorlagen, neuLaden),
                _vorschauUndSenden(context, plan, empfaenger, helfer, fortschritt),
              ],
            ),
          ],
        ),
      ],
    );
  }

  Widget _versandart(BuildContext context, Versandplan plan) {
    final t = Theme.of(context);
    final mitPost = _art != Versandart.email;
    return Karte(
      titel: 'Versandart',
      kinder: [
        SegmentedButton<Versandart>(
          key: const Key('versand-art'),
          showSelectedIcon: false,
          segments: [
            for (final a in Versandart.values) ButtonSegment(value: a, label: Text(a.text)),
          ],
          selected: {_art},
          onSelectionChanged: _sendet ? null : (s) => setState(() => _art = s.first),
        ),
        const SizedBox(height: 6),
        Text(_art.erklaerung, style: t.textTheme.bodySmall),
        if (mitPost)
          SwitchListTile(
            key: const Key('versand-staging'),
            contentPadding: EdgeInsets.zero,
            value: _staging,
            onChanged: _sendet ? null : (v) => setState(() => _staging = v),
            title: const Text('Staging (Test)'),
            subtitle: Text(
              _staging
                  ? 'Briefe gehen an Pingens Testumgebung – nichts wird gedruckt, nichts kostet.'
                  : 'Aus: echte Briefe, ca. ${franken(pingenKostenProBrief)} pro Brief.',
            ),
          ),
      ],
    );
  }

  Widget _empfaenger(
    BuildContext context,
    List<VorstandMitglied> alle,
    List<VorstandMitglied> empfaenger,
    Versandplan plan,
    HelferAuswahl? helferAuswahl,
    List<HelferEmpfaenger> helfer,
  ) {
    final t = Theme.of(context);
    final zahlen = {
      for (final s in mitgliedStatusWerte) s: alle.where((m) => m.status == s).length,
    };
    return Karte(
      titel: 'Empfänger',
      kinder: [
        Wrap(
          spacing: 8,
          runSpacing: 4,
          children: [
            for (final a in EmpfaengerArt.values)
              ChoiceChip(
                key: Key('empfaenger-${a.name}'),
                label: Text(a.text),
                selected: _wahl.art == a,
                onSelected: _sendet ? null : (_) => setState(() => _wahl = _wahl.mit(art: a)),
              ),
          ],
        ),
        const SizedBox(height: 8),
        switch (_wahl.art) {
          EmpfaengerArt.alle => Text(
            'Alle Mitglieder ausser ${nichtImVersand.join(', ')}.',
            style: t.textTheme.bodySmall,
          ),
          EmpfaengerArt.status => DropdownButton<String>(
            key: const Key('empfaenger-status-wahl'),
            isExpanded: true,
            value: _wahl.status,
            items: [
              for (final s in mitgliedStatusWerte)
                DropdownMenuItem(value: s, child: Text('$s (${zahlen[s]})')),
            ],
            onChanged: _sendet
                ? null
                : (s) {
                    if (s != null) setState(() => _wahl = _wahl.mit(status: s));
                  },
          ),
          EmpfaengerArt.zustellart => SegmentedButton<Zustellart>(
            key: const Key('empfaenger-zustellart-wahl'),
            showSelectedIcon: false,
            segments: [
              for (final z in Zustellart.values) ButtonSegment(value: z, label: Text(z.text)),
            ],
            selected: {_wahl.zustellart},
            onSelectionChanged: _sendet
                ? null
                : (s) => setState(() => _wahl = _wahl.mit(zustellart: s.first)),
          ),
          EmpfaengerArt.einzeln => OutlinedButton.icon(
            key: const Key('empfaenger-auswaehlen'),
            onPressed: _sendet ? null : () => _auswaehlen(alle),
            icon: const Icon(Icons.checklist),
            label: Text(
              _wahl.ids.isEmpty
                  ? 'Mitglieder auswählen …'
                  : '${_wahl.ids.length} ausgewählt – ändern …',
            ),
          ),
        },
        const SizedBox(height: 12),
        VersandZahlen(
          key: const Key('versand-zahlen'),
          gewaehlt: empfaenger.length,
          plan: plan,
          helfer: helfer.where((h) => h.mitEmail).length,
        ),
        if (helferAuswahl != null && helferAuswahl.helfer.isNotEmpty)
          ..._helferTeil(context, helferAuswahl, helfer),
      ],
    );
  }

  /// Schalter fuer die Helfer aus dem Register: bei einer Einladung zum
  /// Helferanlass «Helfer einladen (N)» (an), sonst «Auch alle Helfer
  /// anfragen (N)» (aus). Helfer bekommen immer eine E-Mail, nie einen Brief.
  List<Widget> _helferTeil(BuildContext context, HelferAuswahl auswahl, List<HelferEmpfaenger> an) {
    final namen = [for (final h in auswahl.helfer) h.name];
    final zeigen = namen.take(8).join(', ');
    final rest = namen.length - 8;
    final ohne = auswahl.ohneEmail;
    return [
      SwitchListTile(
        key: const Key('versand-helfer'),
        contentPadding: EdgeInsets.zero,
        value: an.isNotEmpty,
        onChanged: _sendet ? null : (v) => setState(() => _helferAn = v),
        title: Text(
          auswahl.einladung
              ? 'Helfer einladen (${auswahl.helfer.length})'
              : 'Auch alle Helfer anfragen (${auswahl.helfer.length})',
        ),
        subtitle: Text(
          '${rest > 0 ? '$zeigen … und $rest weitere' : zeigen}\n'
          'Helfer bekommen immer eine E-Mail, nie einen Brief.',
        ),
        isThreeLine: true,
      ),
      if (an.isNotEmpty && ohne.isNotEmpty)
        Hinweis(
          key: const Key('versand-helfer-ohne-email'),
          text:
              'Ohne E-Mail-Adresse, bitte telefonisch einladen: '
              '${[for (final h in ohne) h.telefon == null ? h.name : '${h.name} (${h.telefon})'].join(', ')}.',
        ),
    ];
  }

  Future<void> _anhangWaehlen(Future<GewaehlteDatei?> Function() waehlen) async {
    try {
      final d = await waehlen();
      if (d == null || !mounted) return;
      setState(() => _anhaenge.add(Anhang(d.dateiname, d.bytes)));
    } on Object catch (e) {
      if (mounted) meldung(context, fehlerText(e));
    }
  }

  Widget _anhaengeTeil(BuildContext context) {
    final waehlen = widget.dienste.umgebung.anhangWaehlen;
    if (waehlen == null && _anhaenge.isEmpty) return const SizedBox.shrink();
    final bilder = _anhaenge.any((a) => !a.istPdf);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const SizedBox(height: 12),
        Wrap(
          spacing: 6,
          runSpacing: 4,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            for (final (i, a) in _anhaenge.indexed)
              InputChip(
                key: Key('versand-anhang-$i'),
                avatar: Icon(
                  a.istPdf ? Icons.picture_as_pdf_outlined : Icons.image_outlined,
                  size: 18,
                ),
                label: Text('${a.dateiname} (${(a.bytes.length / 1024).ceil()} KB)'),
                deleteButtonTooltipMessage: 'Entfernen',
                onDeleted: _sendet ? null : () => setState(() => _anhaenge.removeAt(i)),
              ),
            if (waehlen != null)
              TextButton.icon(
                key: const Key('versand-anhang-waehlen'),
                icon: const Icon(Icons.attach_file),
                label: const Text('Datei anhängen'),
                onPressed: _sendet ? null : () => _anhangWaehlen(waehlen),
              ),
          ],
        ),
        if (bilder) ...[
          const SizedBox(height: 4),
          const Hinweis(
            key: Key('versand-anhang-bilder'),
            art: HinweisArt.neutral,
            text:
                'Bilder gehen nur mit der E-Mail mit. Briefe bekommen nur PDFs als weitere Seiten.',
          ),
        ],
      ],
    );
  }

  Future<void> _vorlagenVerwalten(Future<void> Function() neuLaden) async {
    await Navigator.of(context)
        .push(MaterialPageRoute<void>(builder: (_) => VorlagenScreen(dienst: _dienst)));
    if (mounted) await neuLaden();
  }

  Widget _inhaltKarte(
    BuildContext context,
    List<Vorlage> vorlagen,
    Future<void> Function() neuLaden,
  ) {
    final t = Theme.of(context);
    final unbekannt = unbekanntePlatzhalter('${_betreff.text}\n${_text.text}');
    return Karte(
      titel: 'Inhalt',
      kinder: [
        Wrap(
          spacing: 8,
          children: [
            TextButton.icon(
              key: const Key('versand-entwuerfe'),
              icon: const Icon(Icons.drafts_outlined),
              label: const Text('Entwürfe'),
              onPressed: _sendet ? null : _entwuerfeZeigen,
            ),
            TextButton.icon(
              key: const Key('versand-entwurf-speichern'),
              icon: const Icon(Icons.save_outlined),
              label: Text(_entwurfId == null ? 'Entwurf speichern' : 'Entwurf aktualisieren'),
              onPressed:
                  _sendet ||
                      _speichert ||
                      (_betreff.text.trim().isEmpty && _text.text.trim().isEmpty)
                  ? null
                  : _entwurfSpeichern,
            ),
            TextButton.icon(
              key: const Key('versand-vorlagen'),
              icon: const Icon(Icons.description_outlined),
              label: const Text('Vorlagen'),
              onPressed: _sendet ? null : () => _vorlagenVerwalten(neuLaden),
            ),
          ],
        ),
        const SizedBox(height: 4),
        if (vorlagen.isNotEmpty) ...[
          DropdownButton<String?>(
            key: const Key('versand-vorlage'),
            isExpanded: true,
            value: vorlagen.any((v) => v.id == _vorlage) ? _vorlage : null,
            hint: const Text('Vorlage wählen (optional)'),
            items: [
              const DropdownMenuItem<String?>(child: Text('Keine Vorlage')),
              for (final v in vorlagen)
                DropdownMenuItem<String?>(
                  value: v.id,
                  child: Text(v.typ == null ? v.name : '${v.name} (${v.typ})'),
                ),
            ],
            onChanged: _sendet
                ? null
                : (id) => _vorlageWaehlen(vorlagen.where((v) => v.id == id).firstOrNull),
          ),
          const SizedBox(height: 8),
        ],
        TextField(
          key: const Key('versand-betreff'),
          controller: _betreff,
          enabled: !_sendet,
          textInputAction: TextInputAction.next,
          decoration: const InputDecoration(labelText: 'Betreff', border: OutlineInputBorder()),
        ),
        const SizedBox(height: 12),
        TextField(
          key: const Key('versand-text'),
          controller: _text,
          enabled: !_sendet,
          minLines: 8,
          maxLines: 20,
          keyboardType: TextInputType.multiline,
          decoration: const InputDecoration(
            labelText: 'Text',
            alignLabelWithHint: true,
            border: OutlineInputBorder(),
            helperText:
                'Leere Zeile = neuer Absatz. Anrede und Gruss setzt das Layout '
                '(«Mit freundlichen Grüssen … Der Vorstand»).',
            helperMaxLines: 3,
          ),
        ),
        _anhaengeTeil(context),
        if (widget.entwurf?.anlassId != null) ...[
          const SizedBox(height: 8),
          const Hinweis(
            key: Key('versand-einladung'),
            art: HinweisArt.neutral,
            text:
                'Einladung: Was oben steht, geht genau so raus. Dazu kommen nur der Titel, '
                '«Mit freundlichen Grüssen» mit den Unterschriften und im Brief der QR-Code. '
                'Wie es aussieht, zeigt die Vorschau unten.',
          ),
        ],
        if (widget.entwurf?.anhang case final anhang?) ...[
          const SizedBox(height: 8),
          Hinweis(
            key: const Key('versand-anhang'),
            art: HinweisArt.neutral,
            text: 'Kommt mit: «$anhang» – als Anhang der E-Mail und als weitere Seiten des Briefs.',
          ),
        ],
        const SizedBox(height: 8),
        Text('Platzhalter einfügen', style: t.textTheme.labelMedium),
        const SizedBox(height: 4),
        Wrap(
          spacing: 6,
          runSpacing: 4,
          children: [
            for (final p in versandPlatzhalter)
              ActionChip(
                visualDensity: VisualDensity.compact,
                label: Text('{{$p}}'),
                onPressed: _sendet ? null : () => _platzhalterEinfuegen(p),
              ),
          ],
        ),
        if (unbekannt.isNotEmpty) ...[
          const SizedBox(height: 8),
          Hinweis(
            key: const Key('versand-unbekannt'),
            text:
                '${unbekannt.join(', ')} kennt der Versand nicht – das käme wörtlich an. '
                'Bitte von Hand ersetzen.',
          ),
        ],
      ],
    );
  }

  Widget _vorschauUndSenden(
    BuildContext context,
    Versandplan plan,
    List<VorstandMitglied> empfaenger,
    List<HelferEmpfaenger> helfer,
    (int, int)? fortschritt,
  ) {
    final nurHelfer = plan.leer && helfer.any((h) => h.mitEmail);
    final t = Theme.of(context);
    final probe = plan.email.firstOrNull ?? empfaenger.firstOrNull;
    final briefProbe = plan.post.firstOrNull;
    // Fuer die Vorschau: wer die E-Mail bekommt, sonst irgendein Empfaenger.
    final emailProbe = _art == Versandart.post ? null : probe;
    return Karte(
      titel: 'Vorschau',
      kinder: [
        // Die echte Vorschau, E-Mail und Brief zum Umschalten (vom Server
        // gebaut, laedt kurz nach dem Tippen neu) - vorschau_seite.dart.
        VorschauAnsicht(
          dienst: _dienst,
          betreff: _betreff.text,
          text: _text.text,
          anlassId: widget.entwurf?.anlassId,
          emailProbe: emailProbe,
          briefProbe: briefProbe,
        ),
        if (_art != Versandart.email) ...[
          const SizedBox(height: 8),
          OutlinedButton.icon(
            key: const Key('versand-brief-vorschau'),
            onPressed: briefProbe == null || _text.text.trim().isEmpty || _vorschauLaedt
                ? null
                : () => _briefVorschau(briefProbe),
            icon: _vorschauLaedt
                ? const SizedBox.square(
                    dimension: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.picture_as_pdf_outlined),
            label: Text(
              briefProbe == null
                  ? 'Brief-Vorschau (kein Brief-Empfänger)'
                  : 'Brief als PDF – ${mitgliedName(briefProbe)}',
            ),
          ),
        ],
        const SizedBox(height: 16),
        if (fortschritt != null) ...[
          LinearProgressIndicator(
            value: fortschritt.$2 == 0 ? null : fortschritt.$1 / fortschritt.$2,
          ),
          const SizedBox(height: 4),
          Text('${fortschritt.$1} von ${fortschritt.$2} …', style: t.textTheme.bodySmall),
          const SizedBox(height: 8),
        ],
        FilledButton.icon(
          key: const Key('versand-senden'),
          onPressed: _vollstaendig && (!plan.leer || nurHelfer) && !_sendet
              ? () => _senden(plan, helfer)
              : null,
          icon: _sendet
              ? const SizedBox.square(
                  dimension: 18,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : const Icon(Icons.send),
          label: Text(_sendet ? 'Wird gesendet …' : 'Senden …'),
        ),
        if (!_vollstaendig || (plan.leer && !nurHelfer))
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Text(
              plan.leer
                  ? 'Niemand erreichbar – Empfänger oder Versandart ändern.'
                  : 'Betreff und Text ausfüllen.',
              style: t.textTheme.bodySmall,
            ),
          ),
        // Ergebnis gleich unter dem Knopf, wo man gerade hinschaut.
        if (_ergebnis case final e?) ...[
          const SizedBox(height: 12),
          VersandErgebnisKarte(ergebnis: e, schliessen: () => setState(() => _ergebnis = null)),
        ],
      ],
    );
  }
}

class _EntwurfListe extends StatefulWidget {
  const _EntwurfListe({required this.dienst});

  final VersandDienst dienst;

  @override
  State<_EntwurfListe> createState() => _EntwurfListeState();
}

class _EntwurfListeState extends State<_EntwurfListe> {
  late Future<List<GespeicherterEntwurf>> _liste = widget.dienst.entwuerfe();

  Future<void> _loeschen(GespeicherterEntwurf e) async {
    final ok = await nachfragen(
      context,
      titel: 'Entwurf löschen?',
      text: '«${e.betreff.isEmpty ? '(ohne Betreff)' : e.betreff}» ist danach für alle weg.',
      ja: 'Löschen',
    );
    if (!ok || !mounted) return;
    try {
      await widget.dienst.entwurfLoeschen(e.id);
      setState(() => _liste = widget.dienst.entwuerfe());
    } on Object catch (f) {
      if (mounted) meldung(context, fehlerText(f));
    }
  }

  @override
  Widget build(BuildContext context) => SafeArea(
    child: ConstrainedBox(
      constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(context).height * 0.7),
      child: FutureBuilder(
        future: _liste,
        builder: (context, s) {
          if (s.hasError) {
            return Padding(padding: const EdgeInsets.all(24), child: Text(fehlerText(s.error!)));
          }
          final liste = s.data;
          if (liste == null) {
            return const Padding(
              padding: EdgeInsets.all(24),
              child: Center(child: CircularProgressIndicator()),
            );
          }
          if (liste.isEmpty) {
            return const Padding(
              padding: EdgeInsets.all(24),
              child: Text('Noch keine Entwürfe.', textAlign: TextAlign.center),
            );
          }
          final jetzt = DateTime.now();
          return ListView(
            shrinkWrap: true,
            children: [
              for (final e in liste)
                ListTile(
                  key: Key('entwurf-${e.id}'),
                  leading: const Icon(Icons.drafts_outlined),
                  title: Text(e.betreff.isEmpty ? '(ohne Betreff)' : e.betreff),
                  subtitle: Text(
                    [?e.von, if (e.geaendert case final g?) vorZeit(g, jetzt)].join(' · '),
                  ),
                  onTap: () => Navigator.of(context).pop(e),
                  trailing: IconButton(
                    tooltip: 'Löschen',
                    icon: const Icon(Icons.delete_outline),
                    onPressed: () => _loeschen(e),
                  ),
                ),
            ],
          );
        },
      ),
    ),
  );
}
