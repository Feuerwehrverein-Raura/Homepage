// Zugang zum Roten Schopf — die einzige Stelle, ueber die die Oberflaeche
// dieses Pakets mit dem Backend spricht (wie LagerZugang in fwv_lager).
// Die Screens kennen keine Routen.
//
// Heute gibt es einen Zugang: [ApiRoterSchopfZugang] auf api-members
// (https://api.fwv-raura.ch/kiosk/roter-schopf). Der Server erreicht das
// Vereinslokal ueber den WireGuard-Tunnel.

import 'package:fwv_core/fwv_core.dart';

import 'modelle.dart';

/// Authentik-Gruppen, die Licht schalten und die Tiefkuehler sehen
/// (Gross-/Kleinschreibung egal). Dieselbe Regel prueft api-members
/// (src/roter-schopf.js) — die App entscheidet damit nur, ob sie den
/// Reiter zeigt.
const roterSchopfGruppen = ['Roter Schopf', 'Vorstand', 'admin'];

/// Darf diese Sitzung ueber ihre Gruppen in den Roten Schopf? Ueber
/// Authentik oder per QR-Code angemeldet gleich (die Gruppen stehen in
/// beiden Tokens); externe Organisatoren nie. Wer gerade Schicht hat, darf
/// auch ohne Gruppe - das sagt erst der Server ([RoterSchopfZugang.freigabe]).
bool hatRoterSchopfZugang(Sitzung? sitzung) => sitzung?.hatGruppe(roterSchopfGruppen) ?? false;

abstract class RoterSchopfZugang {
  const RoterSchopfZugang();

  /// Lampen, Lichtgruppen und Tiefkuehler.
  Future<RoterSchopfZustand> zustand();

  /// Schaltet eine Gruppe ("gruppe:spots") oder eine Lampe
  /// ("192.168.33.4:1"). Wirft [ApiFehler], wenn es nicht ging.
  Future<void> schalten(String kennung, {required bool an});

  /// Solltemperatur eines Thermostats ("heizkoerper") in Grad, 4-30.
  /// Wirft [ApiFehler], wenn es nicht ging.
  Future<void> heizungSetzen(String kennung, double soll) =>
      throw UnsupportedError('Heizung nicht einstellbar');

  /// Darf ich gerade in den Roten Schopf (Gruppe oder Schicht)?
  Future<SchopfFreigabe> freigabe();

  /// SMS-Alarm der Tiefkuehler (Gruppe Roter Schopf, Vorstand, admin).
  Future<KuehlerAlarm> kuehlerAlarm() => throw UnsupportedError('Kein SMS-Alarm');

  /// Scharf stellen, oder entschaerfen fuer [stunden] (null: bis von Hand).
  Future<KuehlerAlarm> kuehlerAlarmSetzen({required bool scharf, int? stunden}) =>
      throw UnsupportedError('Kein SMS-Alarm');

  /// Verlauf einer Messstelle fuer die Kurven.
  Future<Verlauf> verlauf(String messstelle, VerlaufZeitraum zeitraum) =>
      throw UnsupportedError('Kein Verlauf');

  /// "Ich gehe schauen" zu einem offenen Fall (ohne [schluessel]: der erste);
  /// die anderen bekommen Push und SMS. Mit [sticker] (Inhalt des QR-Stickers
  /// am Geraet): "Ich bin vor Ort" - die naechste Erinnerung erst nach 12 h.
  /// Danach der neue Stand.
  Future<KuehlerAlarm> kuehlerAlarmSchauen([String? schluessel, String? sticker]) =>
      throw UnsupportedError('Kein SMS-Alarm');
}

class ApiRoterSchopfZugang extends RoterSchopfZugang {
  const ApiRoterSchopfZugang(this.api);

  /// `SitzungsVerwaltung.api` (api-members).
  final ApiClient api;

  @override
  Future<RoterSchopfZustand> zustand() async {
    final json = await api.get('kiosk/roter-schopf');
    if (json is! Map) throw const FormatException('Unerwartete Antwort vom Server.');
    return RoterSchopfZustand.ausJson(Map<String, dynamic>.from(json));
  }

  @override
  Future<void> schalten(String kennung, {required bool an}) async {
    await api.post('kiosk/roter-schopf/licht', daten: {'kennung': kennung, 'an': an});
  }

  @override
  Future<void> heizungSetzen(String kennung, double soll) async {
    await api.post('kiosk/roter-schopf/heizung', daten: {'kennung': kennung, 'soll': soll});
  }

  @override
  Future<SchopfFreigabe> freigabe() async =>
      SchopfFreigabe.ausJson(await api.get('kiosk/roter-schopf/zugang'));

  @override
  Future<KuehlerAlarm> kuehlerAlarm() async =>
      KuehlerAlarm.ausJson(await api.get('kiosk/kuehler-alarm'));

  @override
  Future<KuehlerAlarm> kuehlerAlarmSetzen({required bool scharf, int? stunden}) async =>
      KuehlerAlarm.ausJson(
        await api.put('kiosk/kuehler-alarm', daten: {'scharf': scharf, 'stunden': stunden}),
      );

  @override
  Future<Verlauf> verlauf(String messstelle, VerlaufZeitraum zeitraum) async => Verlauf.ausJson(
    await api.get(
      'kiosk/roter-schopf/verlauf',
      abfrage: {'messstelle': messstelle, 'zeitraum': zeitraum.kennung},
    ),
  );

  @override
  Future<KuehlerAlarm> kuehlerAlarmSchauen([String? schluessel, String? sticker]) async {
    await api.post(
      'kiosk/kuehler-alarm/schauen',
      daten: {'schluessel': ?schluessel, 'sticker': ?sticker},
    );
    return kuehlerAlarm();
  }
}
