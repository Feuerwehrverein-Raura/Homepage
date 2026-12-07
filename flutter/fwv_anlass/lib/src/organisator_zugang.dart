// Zugang fuer Organisatoren (siehe zugang.dart).
//
// Zwei Zugaenge mit verschiedenen Routen:
//  - Mitglied (oder Vorstand): `events/:id/…-as-organizer`, Notizen,
//    Rezepte und Material, Mitgliederverzeichnis `members/directory`.
//  - Externer Organisator (`events/login`): nur `events/my-event/…` —
//    bestaetigen, ablehnen, hinzufuegen, Arbeitsplan senden; Verzeichnis
//    `events/my-event/members`.
// Welche Aktionen gehen, sagt das Backend ([AnlassRechte]).

import 'dart:convert';
import 'dart:typed_data';

import 'package:fwv_core/fwv_core.dart';

import 'daten.dart';
import 'modelle.dart';
import 'zugang.dart';

class OrganisatorZugang extends AnlassVerwaltungZugang {
  const OrganisatorZugang(this.api, {this.externerLogin = false});

  @override
  String get bezeichnung => 'Organisator';

  @override
  Future<EventOptionen> optionen() => AnlaesseDienst(api).optionen();

  final ApiClient api;

  /// Angemeldet ueber `events/login` (eigene Routen `events/my-event/…`).
  final bool externerLogin;

  static String _e(String id) => Uri.encodeComponent(id);

  /// Alle eigenen Anlaesse mit Anmeldungen und Zahlen (ein Aufruf).
  @override
  Future<VerwaltungsUebersicht> uebersicht() async =>
      VerwaltungsUebersicht.ausJson(await api.get('events/organisator-uebersicht'));

  // -------------------------------------------------------------------
  // Anmeldungen

  @override
  Future<void> bestaetigen(String anlassId, String anmeldungId) => externerLogin
      ? api.post('events/my-event/registrations/${_e(anmeldungId)}/approve')
      : api.post('events/${_e(anlassId)}/registrations/${_e(anmeldungId)}/approve-as-organizer');

  @override
  Future<void> ablehnen(String anlassId, String anmeldungId) => externerLogin
      ? api.post('events/my-event/registrations/${_e(anmeldungId)}/reject', daten: const {})
      : api.post('events/${_e(anlassId)}/registrations/${_e(anmeldungId)}/reject-as-organizer');

  /// Schickt nur die geaenderten Felder ([AnmeldungEntwurf.aenderungen]).
  /// Gibt false zurueck, wenn es nichts zu senden gab.
  @override
  Future<bool> anmeldungAendern(
    String anlassId,
    VerwalteteAnmeldung anmeldung,
    AnmeldungEntwurf neu, {
    bool benachrichtigen = true,
  }) async {
    final body = neu.aenderungen(AnmeldungEntwurf.aus(anmeldung), gast: !anmeldung.mitglied);
    if (body.isEmpty) return false;
    await api.put(
      'events/${_e(anlassId)}/registrations/${_e(anmeldung.id)}/as-organizer',
      daten: {...body, if (!benachrichtigen) 'benachrichtigen': false},
    );
    return true;
  }

  @override
  Future<void> anmeldungLoeschen(String anlassId, String anmeldungId, {bool benachrichtigen = true}) =>
      api.delete(
        'events/${_e(anlassId)}/registrations/${_e(anmeldungId)}/as-organizer',
        daten: benachrichtigen ? null : const {'benachrichtigen': false},
      );

  /// Person von Hand eintragen (gleich bestaetigt), auf Wunsch gleich in
  /// Schichten. Ist eine Schicht voll, traegt das Backend trotzdem ein und
  /// meldet es in `warnung`.
  @override
  Future<String?> personHinzufuegen(
    String anlassId,
    NeuePerson person, {
    bool benachrichtigen = true,
  }) async {
    final daten = {...person.alsJson(), if (!benachrichtigen) 'benachrichtigen': false};
    final antwort = externerLogin
        ? await api.post('events/my-event/registrations', daten: daten)
        : await api.post('events/${_e(anlassId)}/registrations-as-organizer', daten: daten);
    return antwort is Map ? jsonText(antwort['warnung']) : null;
  }

  /// Mitglieder zum Auswaehlen.
  @override
  Future<List<VerzeichnisMitglied>> mitgliederVerzeichnis() async => jsonListe(
    await api.get(externerLogin ? 'events/my-event/members' : 'members/directory'),
    VerzeichnisMitglied.ausJson,
  );

  /// Andere Schicht vorschlagen; das Backend schickt eine E-Mail mit Ja/Nein.
  @override
  Future<String> alternativeVorschlagen(
    String anlassId,
    String anmeldungId, {
    required String schichtId,
    required String schichtText,
    required String email,
    String? kommentar,
  }) async {
    final antwort = await api.post(
      'events/${_e(anlassId)}/registrations/${_e(anmeldungId)}/suggest-alternative-as-organizer',
      daten: {
        'newShiftId': schichtId,
        'shiftInfo': schichtText,
        'email': email,
        if (kommentar != null && kommentar.trim().isNotEmpty) 'comment': kommentar.trim(),
      },
    );
    return (antwort is Map ? jsonText(antwort['message']) : null) ?? 'Vorschlag gesendet';
  }

  /// Alle Angemeldeten informieren (E-Mail, Brief, Push).
  @override
  Future<MitteilungErgebnis> mitteilen(
    String anlassId, {
    required String betreff,
    required String nachricht,
  }) async => MitteilungErgebnis.ausJson(
    await api.post(
      'events/${_e(anlassId)}/notify-registrants-as-organizer',
      daten: {'subject': betreff.trim(), 'message': nachricht.trim()},
      // Der Server antwortet spaetestens nach 20 s (laeuft: true).
      zeitlimit: const Duration(seconds: 60),
    ),
  );

  /// Nur externer Organisator: Arbeitsplan an alle Helfer schicken.
  @override
  Future<String> arbeitsplanSenden(String anlassId) async {
    final antwort = await api.post('events/my-event/send-arbeitsplan');
    return (antwort is Map ? jsonText(antwort['message']) : null) ?? 'Arbeitsplan versendet';
  }

  // -------------------------------------------------------------------
  // Anlass und Schichten

  /// Schickt nur die geaenderten Felder ([AnlassEntwurf.aenderungen]);
  /// false, wenn nichts geaendert wurde.
  @override
  Future<bool> anlassAendern(String anlassId, AnlassEntwurf original, AnlassEntwurf neu) async {
    final body = neu.aenderungen(original);
    if (body.isEmpty) return false;
    await api.put('events/${_e(anlassId)}/as-organizer', daten: body);
    return true;
  }

  @override
  Future<void> schichtAnlegen(String anlassId, SchichtEntwurf schicht) =>
      api.post('events/${_e(anlassId)}/shifts-as-organizer', daten: schicht.alsJson());

  @override
  Future<bool> schichtAendern(
    String anlassId,
    String schichtId,
    SchichtEntwurf original,
    SchichtEntwurf neu,
  ) async {
    final body = neu.aenderungen(original);
    if (body.isEmpty) return false;
    await api.put('events/${_e(anlassId)}/shifts/${_e(schichtId)}/as-organizer', daten: body);
    return true;
  }

  @override
  Future<void> schichtLoeschen(String anlassId, String schichtId, {bool benachrichtigen = true}) =>
      api.delete(
        'events/${_e(anlassId)}/shifts/${_e(schichtId)}/as-organizer',
        daten: benachrichtigen ? null : const {'benachrichtigen': false},
      );

  // -------------------------------------------------------------------
  // Notizen

  @override
  Future<List<Notiz>> notizen(String anlassId) async =>
      jsonListe(await api.get('events/${_e(anlassId)}/organizer-notes'), Notiz.ausJson);

  /// Text und/oder Anhaenge (als Base64 im JSON, wie das Backend es will).
  @override
  Future<void> notizAnlegen(
    String anlassId, {
    String? text,
    List<AnhangUpload> anhaenge = const [],
  }) => api.post(
    'events/${_e(anlassId)}/organizer-notes',
    daten: {
      if (text != null && text.trim().isNotEmpty) 'content': text.trim(),
      if (anhaenge.isNotEmpty) 'attachments': [for (final a in anhaenge) a.alsJson()],
    },
  );

  @override
  Future<void> notizLoeschen(String anlassId, String notizId) =>
      api.delete('events/${_e(anlassId)}/organizer-notes/${_e(notizId)}');

  @override
  Future<void> anhangLoeschen(String anlassId, String notizId, String anhangId) => api.delete(
    'events/${_e(anlassId)}/organizer-notes/${_e(notizId)}/attachments/${_e(anhangId)}',
  );

  @override
  Future<Uint8List> anhang(String anlassId, String notizId, String anhangId) => api.datei(
    'events/${_e(anlassId)}/organizer-notes/${_e(notizId)}/attachments/${_e(anhangId)}',
  );

  // -------------------------------------------------------------------
  // Rezepte und Material (Inventar, ueber das Events-Backend)

  @override
  Future<List<VerknuepftesRezept>> rezepte(String anlassId) async =>
      jsonListe(await api.get('events/${_e(anlassId)}/recipes'), VerknuepftesRezept.ausJson);

  @override
  Future<Einkaufsliste> einkaufsliste(String anlassId) async =>
      Einkaufsliste.ausJson(await api.get('events/${_e(anlassId)}/shopping-list'));

  @override
  Future<List<AuswahlRezept>> verfuegbareRezepte(String anlassId) async =>
      jsonListe(await api.get('events/${_e(anlassId)}/available-recipes'), AuswahlRezept.ausJson);

  @override
  Future<List<AuswahlMaterial>> verfuegbaresMaterial(String anlassId) async =>
      jsonListe(await api.get('events/${_e(anlassId)}/available-items'), AuswahlMaterial.ausJson);

  @override
  Future<void> rezeptVerknuepfen(String anlassId, int rezeptId, int portionen) => api.post(
    'events/${_e(anlassId)}/recipes',
    daten: {'recipe_id': rezeptId, 'servings': portionen},
  );

  @override
  Future<void> portionenAendern(String anlassId, int rezeptId, int portionen) =>
      api.put('events/${_e(anlassId)}/recipes/$rezeptId', daten: {'servings': portionen});

  @override
  Future<void> rezeptLoesen(String anlassId, int rezeptId) =>
      api.delete('events/${_e(anlassId)}/recipes/$rezeptId');

  @override
  Future<void> materialErfassen(String anlassId, int materialId, double menge) => api.post(
    'events/${_e(anlassId)}/manual-items',
    daten: {'item_id': materialId, 'quantity': menge},
  );

  @override
  Future<void> materialEntfernen(String anlassId, int materialId) =>
      api.delete('events/${_e(anlassId)}/manual-items/$materialId');

  // -------------------------------------------------------------------
  // Einkauf (Inventar, ueber das Events-Backend)

  @override
  Future<void> gekauftSetzen(String anlassId, int materialId, bool gekauft, {double? istMenge}) =>
      api.patch(
        'events/${_e(anlassId)}/shopping-list/$materialId',
        daten: {'purchased': gekauft, 'actual_quantity': ?istMenge},
      );

  @override
  Future<List<Beleg>> belege(String anlassId) async =>
      jsonListe(await api.get('events/${_e(anlassId)}/receipts'), Beleg.ausJson);

  @override
  Future<void> belegHochladen(String anlassId, Uint8List jpeg) => api.hochladen(
    'events/${_e(anlassId)}/receipts',
    feld: 'image',
    bytes: jpeg,
    dateiname: 'beleg.jpg',
    inhaltstyp: 'image/jpeg',
  );

  @override
  Future<Uint8List> belegBild(String anlassId, int belegId) =>
      api.datei('events/${_e(anlassId)}/receipts/$belegId/image');

  @override
  Future<void> belegLoeschen(String anlassId, int belegId) =>
      api.delete('events/${_e(anlassId)}/receipts/$belegId');

  @override
  Future<Zurueckbuchung> insLagerZurueckbuchen(String anlassId) async =>
      Zurueckbuchung.ausJson(await api.post('events/${_e(anlassId)}/shopping-list/restock'));

  // -------------------------------------------------------------------
  // PDFs

  @override
  Future<Uint8List> teilnehmerlistePdf(String anlassId) =>
      api.datei('events/${_e(anlassId)}/pdf/teilnehmerliste');

  /// Der an den Anlass gehaengte Aushang.
  @override
  Future<Uint8List> aushangPdf(String anlassId) => api.datei('events/${_e(anlassId)}/pdf');

  @override
  Future<Uint8List> arbeitsplanPdf(String anlassId) =>
      api.datei('events/${_e(anlassId)}/pdf/arbeitsplan');

  // -------------------------------------------------------------------
  // Helfer-Register: `GET/POST helfer`, `PUT/DELETE helfer/:id`. Der Server
  // laesst Vorstand, Organisatoren und den Login externer Organisatoren zu;
  // Entfernen nur Vorstand (die Oberflaeche bietet es dort an).

  @override
  Future<List<Helfer>> helferListe({bool alle = false}) async => jsonListe(
    await api.get('helfer', abfrage: alle ? const {'alle': 'true'} : null),
    Helfer.ausJson,
  );

  @override
  Future<Helfer> helferAnlegen(HelferEntwurf neu) async => Helfer.ausJson(
    _objekt(await api.post('helfer', daten: neu.alsNeuJson())),
  );

  @override
  Future<bool> helferAendern(Helfer alt, HelferEntwurf neu) async {
    final body = neu.aenderungen(HelferEntwurf.aus(alt));
    if (body.isEmpty) return false;
    await api.put('helfer/${_e(alt.id)}', daten: body);
    return true;
  }

  @override
  Future<void> helferEntfernen(String helferId) => api.delete('helfer/${_e(helferId)}');

  static Map<String, dynamic> _objekt(Object? antwort) =>
      antwort is Map ? Map<String, dynamic>.from(antwort) : const <String, dynamic>{};

  // -------------------------------------------------------------------
  // TWINT-QR fuer die Kasse: `PUT/DELETE events/:id/twint-qr` (Vorstand und
  // Organisatoren), der externe Login `events/my-event/twint-qr`. Das Bild
  // selbst ist oeffentlich (`GET events/:id/twint-qr`).

  @override
  Future<String?> twintQrSetzen(String anlassId, GewaehlteDatei bild) async {
    final antwort = await api.put(
      externerLogin ? 'events/my-event/twint-qr' : 'events/${_e(anlassId)}/twint-qr',
      daten: {'data': base64Encode(bild.bytes), 'content_type': bildTyp(bild.bytes)},
    );
    return antwort is Map ? jsonText(antwort['twint_qr_url']) : null;
  }

  @override
  Future<void> twintQrEntfernen(String anlassId) =>
      api.delete(externerLogin ? 'events/my-event/twint-qr' : 'events/${_e(anlassId)}/twint-qr');

  @override
  Future<Uint8List> twintQrBild(String anlassId) => api.datei('events/${_e(anlassId)}/twint-qr');

  // -------------------------------------------------------------------
  // Mitorganisatoren (`events/:id/organizers`). Lesen duerfen alle
  // Organisatoren, aendern nur Vorstand und Haupt-Organisator — das prueft
  // das Backend. Der externe Login hat diese Routen nicht.

  @override
  Future<OrganisatorenListe> organisatoren(String anlassId) async {
    if (externerLogin) throw const NichtErlaubt();
    return OrganisatorenListe.ausJson(await api.get('events/${_e(anlassId)}/organizers'));
  }

  @override
  Future<OrganisatorEintrag> mitorganisatorHinzufuegen(
    String anlassId,
    NeuerMitorganisator neu,
  ) async {
    if (externerLogin) throw const NichtErlaubt();
    final antwort = await api.post('events/${_e(anlassId)}/organizers', daten: neu.alsJson());
    return OrganisatorEintrag.ausJson(
      antwort is Map ? Map<String, dynamic>.from(antwort) : const <String, dynamic>{},
    );
  }

  @override
  Future<void> mitorganisatorEntfernen(String anlassId, String eintragId) async {
    if (externerLogin) throw const NichtErlaubt();
    await api.delete('events/${_e(anlassId)}/organizers/${_e(eintragId)}');
  }
}
