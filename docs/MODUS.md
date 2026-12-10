# Modus der App: Tschernihiw oder Reise

Die App kann zwei Schwerpunkte haben. Jeder Stand ist ein fester Commit auf `main` und kann jederzeit wiederhergestellt werden.

| Commit | Schwerpunkt |
|---|---|
| `1232b7c` (Tschernihiw) | Live = Lage in Tschernihiw (minütlich), News-Reiter, Reiter „Vor Ort“. Stand vor der Rückreise Dezember 2026. |
| `320da76` (Reise-Vorbereitung) | Wie oben, plus vollständiger Reiter „Reise“ (Etappen, Verhalten bei Alarm, Fahrplan, Packliste, Notrufnummern, Grenze). |
| `18a9193` (Reise Dezember 2026) | Reise-Modus: Startseite = Reise (Etappen, Alarm an den Reiseorten, Karte mit Route, Glätte, Strecken-Statistik). Tschernihiw-Reiter = Tageszusammenfassung um 8 Uhr mit News. |

## Was im Reise-Modus anzupassen ist

Für eine neue Reise (anderer Termin oder andere Route) in diesen Stellen:

- `tools/worker.js`
  - `TRIP` (Beginn und Ende), `TRIP_CP` und `TRIP_CP_TEXT` (Etappen-Knöpfe)
  - `LEG` / `LEG_RE` / `LEG_TEXT` (Abschnitte und Orte für Updates und Warnungen)
  - `tripRegion()` (welche Region bei welcher Etappe gilt, geschätzte Fahrzeiten)
  - `WX_PLACES` (Orte für die Glätte), `TRIP_RE` (Raketenmeldungen je Ort)
- `index.html`
  - `TRIP_START` / `TRIP_END`, `TRIP_UI` (Knöpfe)
  - `mapTrip()` (Route auf der Karte), `ROUTE_STATS` / `RS_TX` (Strecken-Statistik)
  - `renderTravel()` (Orte in „Alarm jetzt an den Orten der Reise“)

Nach dem Ende von `TRIP` schaltet der Server von selbst zurück: Tschernihiw-Warnungen laufen wieder normal, Reise-Updates hören auf.

## Zurück zu einem Stand

Inhalt eines Stands übernehmen, ohne die Historie zu verlieren (neuer Commit auf `main`):

```bash
git checkout 1232b7c -- index.html tools/worker.js
git commit -m "Zurück zum Tschernihiw-Modus"
git push origin main
```

Der Server wird automatisch neu eingespielt (Workflow „Worker einspielen“), die Seite über GitHub Pages.

## Ruhemodus (ab 8.12.2026, Tetiana in Berlin)

`tools/worker.js`: `const QUIET = true;`

- Telegram/Push zu Tschernihiw nur noch bei Großangriffen: Ausblick „Großangriff wahrscheinlich“ (höchstens 1× am Tag) und akute Phasen (Bomber in der Luft, Raketenstarts, Raketen/Ballistik Richtung Norden) samt Entwarnung.
- Entfallen: Abend-/Morgen-Lage, Meldungen bei Stufe 4/5, 2-Minuten-Updates, Alarm-Push bei Alarm in Tschernihiw, tägliche Push-Zusammenfassung.
- Tageszusammenfassung im Reiter „Tschernihiw“ und Statistik: weiter einmal täglich um 8:00 Kyjiw (= 7:00 Berlin).
- Volle Begleitung wieder einschalten: `QUIET = false`, committen, pushen (Workflow spielt den Worker ein).

## Reise beendet (9.12.2026)

Tetiana ist am 9.12. in Berlin angekommen. Reisefenster beendet: `TRIP.to` (worker.js) und `TRIP_END` (index.html) auf 2026-12-09T04:00Z.
Die Reise-Seite zeigt nur noch „Angekommen“. Für eine neue Reise beide Zeiten neu setzen; Etappen, Countdown und Karten erscheinen dann wieder.
- Nachtrag 10.12.: Im Ruhemodus meldet Telegram auch einen laufenden Angriff auf die Stadt selbst (Stufe 5 mit mehreren Treffern oder Verletzten in 6 Std.), höchstens alle 12 Std.; der Reiter „Tschernihiw“ aktualisiert dann 6 Std. lang alle 2 Min.
