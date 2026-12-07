# Modus der App: Tschernihiw oder Reise

Die App kann zwei Schwerpunkte haben. Jeder Stand ist im Git als **Tag** gesichert, damit er schnell wiederhergestellt werden kann.

| Tag | Schwerpunkt |
|---|---|
| `stand-tschernihiw` | Live = Lage in Tschernihiw (minütlich), News-Reiter, Reiter „Vor Ort“. Stand vor der Rückreise Dezember 2026. |
| `stand-reise-vorbereitung` | Wie oben, plus vollständiger Reiter „Reise“ (Etappen, Verhalten bei Alarm, Fahrplan, Packliste, Notrufnummern, Grenze). |
| `stand-reise-2026-12` | Reise-Modus: Startseite = Reise (Etappen, Alarm an den Reiseorten, Karte mit Route, Glätte, Strecken-Statistik). Tschernihiw-Reiter = Tageszusammenfassung um 8 Uhr mit News. |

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
git checkout stand-tschernihiw -- index.html tools/worker.js
git commit -m "Zurück zum Tschernihiw-Modus"
git push origin main
```

Der Server wird automatisch neu eingespielt (Workflow „Worker einspielen“), die Seite über GitHub Pages.
