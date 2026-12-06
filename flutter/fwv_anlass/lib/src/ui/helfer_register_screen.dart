// Helfer-Register: Nichtmitglieder, die in einer Schicht mitgearbeitet haben
// und zum naechsten Helferanlass (z.B. Weihnachtshock) eingeladen werden.
// Mitglieder stehen nie im Register. Lesen, Anlegen und Aendern duerfen
// Vorstand und Organisatoren; "Aus Register entfernen" nur der Vorstand
// ([AnlassVerwaltungZugang.kannAnlegen]) - das Backend prueft es nochmals.
//
// Neue Helfer entstehen meist ueber "Person hinzufuegen" (Gast); hier lassen
// sie sich zusaetzlich von Hand eintragen und die Kontaktdaten pflegen.

import 'package:material_ui/material_ui.dart';

import '../bausteine.dart';
import '../daten.dart';
import '../zugang.dart';

String? _emailPruefen(String? wert) {
  final t = wert?.trim() ?? '';
  if (t.isEmpty) return null;
  return RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(t)
      ? null
      : 'Bitte eine gültige E-Mail-Adresse angeben.';
}

class HelferRegisterScreen extends StatefulWidget {
  const HelferRegisterScreen({super.key, required this.verwaltung});

  final AnlassVerwaltung verwaltung;

  @override
  State<HelferRegisterScreen> createState() => _HelferRegisterScreenState();
}

class _HelferRegisterScreenState extends State<HelferRegisterScreen> {
  final _lader = GlobalKey<LadeAnsichtState<List<Helfer>>>();
  String _suche = '';

  AnlassVerwaltungZugang get _z => widget.verwaltung.zugang;

  Future<void> _formular([Helfer? helfer]) async {
    final ok = await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (_) => HelferFormularScreen(verwaltung: widget.verwaltung, helfer: helfer),
      ),
    );
    if (ok == true) await _lader.currentState?.neuLaden();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Helfer-Register')),
      floatingActionButton: FloatingActionButton.extended(
        key: const Key('helfer-neu'),
        heroTag: 'helfer-neu',
        onPressed: () => _formular(),
        icon: const Icon(Icons.person_add_alt),
        label: const Text('Helfer hinzufügen'),
      ),
      body: LadeAnsicht<List<Helfer>>(
        key: _lader,
        laden: () => _z.helferListe(),
        istLeer: (l) => l.isEmpty,
        leer:
            'Noch keine Helfer im Register. Wer als Nichtmitglied in einer Schicht '
            'mithilft, kommt über «Person eintragen» (als Gast) automatisch hinein.',
        bauen: (context, helfer, _) {
          final treffer = [
            for (final h in helfer)
              if (suchePasst('${h.name} ${h.email ?? ''}', _suche)) h,
          ];
          final t = Theme.of(context);
          return ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: mitSystemleiste(
              context,
              const EdgeInsets.fromLTRB(12, 8, 12, 96),
              maxBreite: kartenBreite,
            ),
            children: [
              TextField(
                key: const Key('helfer-suche'),
                decoration: const InputDecoration(
                  labelText: 'Helfer suchen',
                  prefixIcon: Icon(Icons.search),
                ),
                onChanged: (v) => setState(() => _suche = v),
              ),
              const SizedBox(height: 8),
              if (treffer.isEmpty)
                const Padding(padding: EdgeInsets.all(16), child: Text('Kein Helfer gefunden.')),
              for (final h in treffer)
                Card(
                  margin: const EdgeInsets.symmetric(vertical: 4),
                  child: ListTile(
                    key: Key('helfer-${h.id}'),
                    leading: const Icon(Icons.handshake_outlined),
                    title: Text(h.name),
                    isThreeLine: h.email != null || h.telefon != null,
                    subtitle: Text(
                      [
                        h.einsaetzeText,
                        if (h.email != null || h.telefon != null)
                          [?h.email, ?h.telefon].join(' · '),
                      ].join('\n'),
                      style: t.textTheme.bodySmall,
                    ),
                    trailing: const Icon(Icons.chevron_right),
                    onTap: () => _formular(h),
                  ),
                ),
            ],
          );
        },
      ),
    );
  }
}

/// Helfer anlegen ([helfer] null) oder bearbeiten. Schliesst mit `true`, wenn
/// sich etwas geaendert hat.
class HelferFormularScreen extends StatefulWidget {
  const HelferFormularScreen({super.key, required this.verwaltung, this.helfer});

  final AnlassVerwaltung verwaltung;
  final Helfer? helfer;

  @override
  State<HelferFormularScreen> createState() => _HelferFormularScreenState();
}

class _HelferFormularScreenState extends State<HelferFormularScreen> {
  final _form = GlobalKey<FormState>();
  late final _name = TextEditingController(text: widget.helfer?.name ?? '');
  late final _email = TextEditingController(text: widget.helfer?.email ?? '');
  late final _telefon = TextEditingController(text: widget.helfer?.telefon ?? '');
  late final _notiz = TextEditingController(text: widget.helfer?.notiz ?? '');
  bool _laeuft = false;

  AnlassVerwaltungZugang get _z => widget.verwaltung.zugang;

  @override
  void dispose() {
    _name.dispose();
    _email.dispose();
    _telefon.dispose();
    _notiz.dispose();
    super.dispose();
  }

  HelferEntwurf _entwurf() => HelferEntwurf(
    name: _name.text,
    email: _email.text,
    telefon: _telefon.text,
    notiz: _notiz.text,
  );

  Future<void> _speichern() async {
    if (_laeuft || !(_form.currentState?.validate() ?? false)) return;
    setState(() => _laeuft = true);
    try {
      final alt = widget.helfer;
      if (alt == null) {
        final h = await _z.helferAnlegen(_entwurf());
        if (!mounted) return;
        meldung(context, '${h.name} ins Register aufgenommen');
        Navigator.of(context).pop(true);
      } else {
        final geaendert = await _z.helferAendern(alt, _entwurf());
        if (!mounted) return;
        if (geaendert) meldung(context, 'Gespeichert');
        Navigator.of(context).pop(geaendert);
      }
    } on Object catch (e) {
      // Z.B. 409: "… ist Mitglied und darum schon eingeladen." / "… ist schon
      // im Register." - der Text kommt vom Server.
      if (mounted) meldung(context, fehlerText(e));
    } finally {
      if (mounted) setState(() => _laeuft = false);
    }
  }

  Future<void> _entfernen() async {
    final h = widget.helfer!;
    final ok = await nachfragen(
      context,
      titel: 'Aus Register entfernen?',
      text:
          '${h.name} wird aus dem Helfer-Register entfernt und nicht mehr zu '
          'Helferanlässen eingeladen. Bisherige Anmeldungen bleiben bestehen.',
      ja: 'Entfernen',
    );
    if (!ok || !mounted) return;
    setState(() => _laeuft = true);
    try {
      await _z.helferEntfernen(h.id);
      if (!mounted) return;
      meldung(context, '${h.name} entfernt');
      Navigator.of(context).pop(true);
    } on Object catch (e) {
      if (mounted) meldung(context, fehlerText(e));
    } finally {
      if (mounted) setState(() => _laeuft = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final h = widget.helfer;
    final t = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(h == null ? 'Helfer hinzufügen' : 'Helfer bearbeiten')),
      body: Form(
        key: _form,
        child: ListView(
          padding: mitSystemleiste(context, const EdgeInsets.all(16)),
          children: [
            if (h != null) ...[
              Text(h.einsaetzeText, style: t.textTheme.bodyMedium),
              const SizedBox(height: 12),
            ],
            TextFormField(
              key: const Key('helfer-name'),
              controller: _name,
              decoration: const InputDecoration(labelText: 'Name *'),
              textCapitalization: TextCapitalization.words,
              validator: (v) =>
                  (v == null || v.trim().isEmpty) ? 'Bitte einen Namen angeben.' : null,
            ),
            const SizedBox(height: 12),
            TextFormField(
              key: const Key('helfer-email'),
              controller: _email,
              decoration: const InputDecoration(labelText: 'E-Mail'),
              keyboardType: TextInputType.emailAddress,
              autocorrect: false,
              validator: _emailPruefen,
            ),
            const SizedBox(height: 12),
            TextFormField(
              key: const Key('helfer-telefon'),
              controller: _telefon,
              decoration: const InputDecoration(labelText: 'Telefon'),
              keyboardType: TextInputType.phone,
            ),
            const SizedBox(height: 12),
            TextFormField(
              key: const Key('helfer-notiz'),
              controller: _notiz,
              decoration: const InputDecoration(labelText: 'Notiz'),
              minLines: 1,
              maxLines: 4,
            ),
            const SizedBox(height: 8),
            Text(
              'Ohne E-Mail-Adresse lässt sich der Helfer nur telefonisch einladen.',
              style: t.textTheme.bodySmall,
            ),
            // Nur Vorstand (das Backend lehnt es sonst mit 403 ab).
            if (h != null && _z.kannAnlegen) ...[
              const SizedBox(height: 24),
              OutlinedButton.icon(
                key: const Key('helfer-entfernen'),
                onPressed: _laeuft ? null : _entfernen,
                icon: const Icon(Icons.delete_outline),
                label: const Text('Aus Register entfernen'),
              ),
            ],
          ],
        ),
      ),
      bottomNavigationBar: UntenLeiste(
        kinder: [
          FilledButton(
            key: const Key('helfer-speichern'),
            onPressed: _laeuft ? null : _speichern,
            child: const Text('Speichern'),
          ),
        ],
      ),
    );
  }
}
