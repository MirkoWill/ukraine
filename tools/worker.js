// Cloudflare Worker für „Sicher in Tschernihiw“.
//
// GET  /            aktueller Luftalarm-Status (Stadt Tschernihiw, Bezirk, Oblast, Kyjiw, Strecke)
//                   plus 24-Stunden-Lage der Stadt und landesweite Lage (wie viele Oblaste im Alarm)
// GET  /news?lang=  aktuelle Meldungen: offizielle Telegram-Kanäle (Luftwaffe, Gebietsverwaltung,
//                   Suspilne Tschernihiw) und Nachrichten zu Tschernihiw aus seriösen Medien (Google News).
//                   Im Speicher des Workers 10 Minuten zwischengespeichert, keine KV-Schreibvorgänge.
// GET  /vapid       öffentlicher Schlüssel für Push-Benachrichtigungen
// POST /subscribe   Push-Abo speichern            { subscription, lang }
// POST /unsubscribe Push-Abo löschen              { endpoint }
// POST /test        Test-Benachrichtigung senden  { endpoint }
// GET  /event?f=…   letztes Ereignis (Alarm, Entwarnung, Tageszusammenfassung oder Lebenszeichen
//                   der eigenen Familie f), liest der Service Worker beim Push
// POST /auth        Gerät mit dem Zugangscode freischalten  { p } -> { token }
//                   Danach schickt das Gerät nur noch den zufälligen Geräte-Schlüssel (Header x-token),
//                   nie mehr den Code. Nach 20 Fehlversuchen insgesamt ist das Freischalten neuer
//                   Geräte eine Stunde gesperrt; freigeschaltete Geräte funktionieren weiter.
// GET  /alive       Zeitpunkt der letzten Bestätigung „Mir geht’s gut“ (Header x-token)
// POST /alive       „Mir geht’s gut“ bestätigen (Header x-token)
// GET  /tg/setup    Telegram-Bot einmalig mit diesem Worker verbinden (Webhook setzen)
// POST /tg          Nachrichten von Telegram (nur mit geheimem Header, den Telegram mitschickt)
//                   Bot-Schlüssel als Secret TG_TOKEN in Cloudflare, nie im Quelltext.
// POST /alive/pin   Zugangscode einmalig festlegen (nur solange noch keiner gespeichert ist)  { p }
//                   Der Code steht nicht im Quelltext, im KV liegt nur sein SHA-256.
// Push-Abos (/subscribe, /unsubscribe, /test) nur mit Geräte-Schlüssel und nur an bekannte Push-Dienste.
//
// Quelle: siren.pp.ua (mit Bezirken und Gemeinden), Ersatz: ubilling.net.ua (nur Oblaste).
//
// Eine Zeitsteuerung (Cron, jede Minute) schreibt Beginn und Ende jedes Alarms für die Stadt
// in den KV-Speicher ("HIST" oder "Ukraine") und schickt dabei Push-Nachrichten an alle Abos.
// Die Push-Nachrichten sind leer (ohne Inhalt); der Service Worker holt den Text über /event.
// Um 8:00 Uhr Kyjiwer Zeit geht eine Zusammenfassung der letzten 24 Stunden an alle Abos,
// die sie eingeschaltet haben.
// Den Schlüssel für Push (VAPID) erzeugt der Worker beim ersten Bedarf selbst und legt ihn im KV ab.

// Schwellen aus den offiziellen Alarmdaten der letzten 90 Tage (Alarmstunden in 24 Std.):
// unteres Viertel = ruhig, oberes Viertel = unruhig.
const QUIET_BELOW = 4.7;
const BUSY_ABOVE = 10.7;
// Vergleich mit der jüngsten Erfahrung: Schnitt der letzten (bis zu) 7 vollständigen Tage davor.
// Abweichung von mindestens 25 % und mindestens 1,5 Std. gilt als "ruhiger" bzw. "unruhiger als zuletzt".
const KEEP_DAYS = 14, BASE_DAYS = 7, BASE_MIN_DAYS = 3;
const DAY = 24 * 3600 * 1000;
const SITE = "https://mirkowill.github.io/ukraine/";
// Ruhemodus (seit 8.12.2026, Tetiana wieder in Berlin): Telegram/Push zu Tschernihiw nur noch bei Großangriffen
// (angekündigt: Ausblick „Großangriff wahrscheinlich“; läuft: Bomber/Raketenstarts). Keine Abend-/Morgen-Lage,
// keine Stufen- und Alarm-Meldungen, keine 2-Min.-Updates. Tageszusammenfassung/Statistik weiter um 8:00 Kyjiw (= 7:00 Berlin).
// Zurück auf volle Begleitung: QUIET = false.
const QUIET = true;

// Stadt Tschernihiw: Gemeinde 1591 liegt im Bezirk 140, der in der Oblast 25 liegt.
// Ein Alarm für eines dieser drei Gebiete gilt auch für die Stadt.
const CITY = "1591", RAION = "140", OBLAST = "25";

// key -> [IDs, die "Alarm hier" bedeuten, ID, deren Untergebiete "Alarm in Teilen" bedeuten]
const AREAS = {
  chernihiv_city: [[OBLAST, RAION, CITY], null],
  chernihiv_raion: [[OBLAST, RAION], RAION],
  chernihiv_obl: [[OBLAST], OBLAST],
  brovary: [["14", "79", "684"], null],
  kyiv: [["31"], null],
  kyivobl: [["14"], "14"],
  lviv: [["27"], "27"],
  rivne: [["5"], "5"],
  zhytomyr: [["10"], "10"],
  ternopil: [["21"], "21"],
  khmelnytskyi: [["3"], "3"],
  vinnytsia: [["4"], "4"],
  kamianets: [["3", "135", "1427"], null], // Stadt Kamjanez-Podilskyj: Oblast Chmelnyzkyj, Bezirk, Gemeinde
};
const UBILLING_NAMES = {
  chernihiv_city: "Чернігівська область", chernihiv_raion: "Чернігівська область", chernihiv_obl: "Чернігівська область",
  brovary: "Київська область", kyivobl: "Київська область", kyiv: "м. Київ",
  lviv: "Львівська область", rivne: "Рівненська область", zhytomyr: "Житомирська область",
  ternopil: "Тернопільська область", khmelnytskyi: "Хмельницька область",
  vinnytsia: "Вінницька область", kamianets: "Хмельницька область",
};
const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, x-token",
  "cache-control": "public, max-age=20",
};
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { ...HEADERS, ...extra } });

async function getJSON(url, ttl) {
  const r = await fetch(url, {
    headers: { "user-agent": "chernihiv-trip-status/1.0" },
    cf: { cacheTtl: ttl, cacheEverything: true },
  });
  if (!r.ok) throw new Error(url + " " + r.status);
  return r.json();
}

// Für jedes Gebiet alle Untergebiete (Bezirke, Gemeinden) sammeln.
function indexChildren(nodes, map = {}) {
  for (const n of nodes || []) {
    const kids = n.regionChildIds || [];
    indexChildren(kids, map);
    const all = new Set();
    for (const c of kids) {
      all.add(String(c.regionId));
      for (const d of map[String(c.regionId)] || []) all.add(d);
    }
    map[String(n.regionId)] = all;
  }
  return map;
}

// Landesweite Lage: Wie viele der 24 Oblaste (inkl. Stadt Kyjiw) haben gerade Alarm, ganz oder in
// einzelnen Bezirken? Nicht gezählt: besetzte Krim und Luhansk, die doppelt geführten Städte
// Saporischschja und Charkiw, die Testregion und Dauer-Alarme an der Front (älter als 2 Tage).
// Schwellen aus den offiziellen Daten der letzten 90 Tage: üblich sind ~7 Oblaste;
// >= 14 kommt in 2–3 % der Zeit vor, >= 18 nur in 0,5 % (passt zu Großangriffen).
const NATION_SKIP = new Set(["9999", "16", "564", "1293", "0"]);
const NATION_HIGH = 14, NATION_MAJOR = 18;
function nationLevel(active, total) {
  return { active, total, level: active >= NATION_MAJOR ? "major" : active >= NATION_HIGH ? "high" : "normal" };
}

async function fromSiren() {
  const [regions, alerts] = await Promise.all([
    getJSON("https://siren.pp.ua/api/v3/regions", 86400),
    getJSON("https://siren.pp.ua/api/v3/alerts", 15),
  ]);
  const children = indexChildren(regions.states);
  const stateOf = {};
  for (const s of regions.states) {
    stateOf[String(s.regionId)] = String(s.regionId);
    for (const d of children[String(s.regionId)] || []) stateOf[d] = String(s.regionId);
  }

  const active = {};
  for (const e of alerts) {
    const list = e.activeAlerts || [];
    if (!list.length) continue;
    const types = new Set();
    let since = null;
    for (const a of list) {
      types.add(a.type || "AIR");
      for (const lvl of a.activeAlertLevels || [{}]) {
        const t = lvl.createdAt || a.lastUpdate;
        if (t && (since === null || t < since)) since = t;
      }
    }
    active[String(e.regionId)] = { types, since };
  }
  const states = regions.states.map((s) => String(s.regionId)).filter((id) => !NATION_SKIP.has(id));
  const alerted = new Set();
  for (const [id, a] of Object.entries(active)) {
    if (a.since && Date.now() - Date.parse(a.since) > 2 * DAY) continue; // Dauer-Alarm
    const st = stateOf[id];
    if (st && !NATION_SKIP.has(st)) alerted.add(st);
  }

  const out = {};
  for (const [key, [ids, parent]] of Object.entries(AREAS)) {
    let hit = ids.filter((i) => active[i]).map((i) => active[i]);
    let status = hit.length ? "alert" : "clear";
    if (!hit.length && parent) {
      hit = [...(children[parent] || [])].filter((i) => active[i]).map((i) => active[i]);
      status = hit.length ? "partial" : "clear";
    }
    const types = [...new Set(hit.flatMap((h) => [...h.types]))].sort();
    const sinces = hit.map((h) => h.since).filter(Boolean).sort();
    out[key] = { status, since: sinces[0] || null, types };
  }
  // Für welches Gebiet gilt der Alarm in der Stadt? (größtes zuerst)
  out.chernihiv_city.scope = active[OBLAST] ? "oblast" : active[RAION] ? "raion" : active[CITY] ? "city" : null;
  out._nation = nationLevel(alerted.size, states.length);
  // Status je Oblast (für den aktuellen Ort auf der Reise): alert = ganze Oblast, partial = Teile
  out._states = {};
  for (const st of regions.states) { const id = String(st.regionId); out._states[id] = { name: st.regionName, status: active[id] ? "alert" : [...(children[id] || [])].some((c) => active[c]) ? "partial" : "clear" }; }
  // Karte: je Oblast „full“ (ganze Oblast) oder „part“ (Bezirke/Gemeinden), dazu Kiew-Stadt
  // Die Quelle meldet Alarme meist je Bezirk: „full“, wenn (fast) alle Bezirke Alarm haben
  const map = {};
  for (const s of regions.states) {
    const id = String(s.regionId);
    if (id === "0" || id === "564" || id === "1293" || id === "31") continue;
    if (active[id]) { map[id] = "full"; continue; }
    const districts = (s.regionChildIds || []).map((d) => String(d.regionId));
    const hit = districts.filter((d) => active[d] || [...(children[d] || [])].some((c) => active[c])).length;
    if (districts.length && hit >= Math.max(1, Math.ceil(districts.length * 0.75))) map[id] = "full";
    else if (hit || [...(children[id] || [])].some((c) => active[c])) map[id] = "part";
  }
  if (active["31"]) map["31"] = "full";
  out._map = map;
  return [out, "siren.pp.ua"];
}

async function fromUbilling() {
  const states = (await getJSON("https://ubilling.net.ua/aerialalerts/", 15)).states;
  const out = {};
  for (const [key, name] of Object.entries(UBILLING_NAMES)) {
    const on = !!(states[name] || {}).alertnow;
    out[key] = { status: on ? "alert" : "clear", since: null, types: on ? ["AIR"] : [] };
  }
  out.chernihiv_city.scope = out.chernihiv_city.status === "alert" ? "oblast" : null;
  const skip = /Крим|Луган|Севастоп/;
  const names = Object.keys(states).filter((n) => !skip.test(n) && /област|м\. Київ/.test(n));
  out._nation = nationLevel(names.filter((n) => states[n].alertnow).length, names.length);
  return [out, "ubilling.net.ua"];
}

async function getAreas() {
  try {
    return await fromSiren();
  } catch (e) {
    return await fromUbilling();
  }
}

// ---------- KV: Verlauf, Ereignis, Push-Abos ----------
// KV-Bindung: Name "HIST" oder "Ukraine" (so wurde sie im Dashboard angelegt).
const kv = (env) => env.HIST || env.Ukraine || null;

// Verlauf: { start, open: Beginn des laufenden Alarms oder null, done: [[von, bis], ...] }
async function readHist(env) {
  if (!kv(env)) return null;
  return (await kv(env).get("chernihiv_city", "json")) || { start: Date.now(), open: null, done: [] };
}

// Gibt "alert" oder "clear" zurück, wenn sich der Status der Stadt geändert hat, sonst null.
async function record(env, area) {
  const h = await readHist(env);
  if (!h) return null;
  const now = Date.now();
  let changed = false, transition = null;
  if (area.status === "alert" && h.open === null) {
    h.open = area.since ? Math.min(Date.parse(area.since), now) : now;
    changed = true; transition = "alert";
  } else if (area.status !== "alert" && h.open !== null) {
    h.done.push([h.open, now]);
    h.open = null;
    changed = true; transition = "clear";
  }
  // Verlauf 14 Tage aufbewahren. "cover": ab wann der Verlauf lückenlos ist (frühere Fassungen
  // hielten nur 2 Tage vor; beim ersten Lauf dieser Fassung sind also die letzten 2 Tage vollständig).
  if (!h.cover) { h.cover = Math.max(h.start, now - 2 * DAY); changed = true; }
  const keep = h.done.filter(([, b]) => b > now - KEEP_DAYS * DAY);
  if (keep.length !== h.done.length) { h.done = keep; changed = true; }
  if (h.cover < now - KEEP_DAYS * DAY) { h.cover = now - KEEP_DAYS * DAY; changed = true; }
  if (changed || !(await kv(env).get("chernihiv_city"))) await kv(env).put("chernihiv_city", JSON.stringify(h));
  return transition;
}

// Alarme der Stadt in den letzten 24 Stunden: [[Beginn, Ende oder null], ...]
function alarms24(h) {
  if (!h) return null;
  const from = Date.now() - DAY;
  const iso = (x) => new Date(x).toISOString();
  return h.done.filter(([, b]) => b > from).map(([a, b]) => [iso(a), iso(b)])
    .concat(h.open !== null ? [[iso(h.open), null]] : []);
}

function alarmHours(spans, from, to) {
  let ms = 0, count = 0;
  for (const [a, b] of spans) {
    const s = Math.max(a, from), e = Math.min(b, to);
    if (e > s) { ms += e - s; count++; }
  }
  return [ms / 3600000, count];
}
function last24(h) {
  if (!h) return null;
  const now = Date.now(), from = now - DAY;
  const spans = h.done.concat(h.open !== null ? [[h.open, now]] : []);
  const [hrs, count] = alarmHours(spans, from, now);
  const hours = Math.round(hrs * 10) / 10;
  const level = hours < QUIET_BELOW ? "quiet" : hours > BUSY_ABOVE ? "busy" : "normal";
  // Vergleichstage: volle 24-Std.-Fenster vor den letzten 24 Std., nur soweit der Verlauf lückenlos ist
  const cover = h.cover || Math.max(h.start, now - 2 * DAY);
  const days = [];
  for (let k = 1; k <= BASE_DAYS; k++) {
    const a = now - (k + 1) * DAY, b = now - k * DAY;
    if (a < cover) break;
    days.push(alarmHours(spans, a, b)[0]);
  }
  let base = null, rel = "collect";
  if (days.length >= BASE_MIN_DAYS) {
    base = Math.round((days.reduce((x, y) => x + y, 0) / days.length) * 10) / 10;
    const diff = hours - base, enough = Math.abs(diff) >= Math.max(1.5, base * 0.25);
    rel = !enough ? "same" : diff < 0 ? "lower" : "higher";
  }
  // Tageswerte für die Entwicklung: [letzte 24 Std., 24–48 Std. davor, …], null = nicht vollständig erfasst
  const series = [hours];
  for (let k = 1; k < BASE_DAYS; k++) {
    const a = now - (k + 1) * DAY, b = now - k * DAY;
    series.push(a < cover ? null : Math.round(alarmHours(spans, a, b)[0] * 10) / 10);
  }
  return { hours, count, level, rel, base, baseDays: days.length, series, complete: h.start <= from, since: new Date(h.start).toISOString() };
}

// ---------- Web Push (ohne Inhalt, nur VAPID-Signatur) ----------
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uText = (s) => b64u(new TextEncoder().encode(s));

async function getVapid(env) {
  let v = await kv(env).get("vapid", "json");
  if (v) return v;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  v = {
    jwk: await crypto.subtle.exportKey("jwk", pair.privateKey),
    pub: b64u(await crypto.subtle.exportKey("raw", pair.publicKey)),
  };
  await kv(env).put("vapid", JSON.stringify(v));
  return v;
}

async function vapidHeader(endpoint, v) {
  const key = await crypto.subtle.importKey("jwk", v.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64uText(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = b64uText(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE }));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head + "." + body));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.pub}`;
}

async function sendPush(endpoint, v) {
  const r = await fetch(endpoint, {
    method: "POST",
    headers: { TTL: "900", Urgency: "high", Authorization: await vapidHeader(endpoint, v), "Content-Length": "0" },
  });
  return r.status;
}

async function subId(endpoint) {
  return b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint))).slice(0, 32);
}

// Push an alle Abos, für die want(abo) zutrifft
async function pushAll(env, want = () => true) {
  const v = await getVapid(env);
  let cursor;
  do {
    const page = await kv(env).list({ prefix: "sub:", cursor });
    for (const k of page.keys) {
      const s = await kv(env).get(k.name, "json");
      if (!s || !want(s)) continue;
      try {
        const status = await sendPush(s.endpoint, v);
        if (status === 404 || status === 410) await kv(env).delete(k.name); // Abo existiert nicht mehr
      } catch (e) {}
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
}

// ---------- „Mir geht’s gut“ ----------
// { at: letzte Bestätigung, list: alle Bestätigungen der letzten 24 Stunden }
// kind: "ok" (Mir geht's gut) oder "shelter" (Ich bin an einem sicheren Platz). Beides zählt als Lebenszeichen.
async function confirmAlive(env, kind = "ok") {
  const last = await kv(env).get("alive:main", "json");
  if (last && Date.now() - Date.parse(last.at) < 5000 && (last.kind || "ok") === kind) return last;
  const at = new Date().toISOString();
  const list = ((last && last.list) || (last && last.at ? [last.at] : []))
    .filter((x) => Date.now() - Date.parse(x) < DAY).concat(at);
  const now = { at, list, kind, shelterAt: kind === "shelter" ? at : null, note: (last && last.note) || null };
  await kv(env).put("alive:main", JSON.stringify(now));
  return now;
}
// Nachricht aus dem Bot („💬 …“ oder „/note …“), wird oben in der App angezeigt (24 Std.)
async function saveNote(env, text) {
  const last = (await kv(env).get("alive:main", "json")) || {};
  last.note = { x: text.slice(0, 300), at: new Date().toISOString() };
  await kv(env).put("alive:main", JSON.stringify(last));
}

// ---------- Telegram-Bot ----------
const TG_TEXT = {
  uk: {
    ok: "✓ Зі мною все гаразд", status: "Статус",
    shelter: "🛡 Я в безпечному місці", shelterApp: (t) => `🛡 Застосунок: «Я в безпечному місці» о ${t} (за Києвом).`, shelterBot: (t) => `🛡 «Я в безпечному місці» о ${t} (за Києвом).`,
    okApp: (t) => `✓ Застосунок: «Зі мною все гаразд» о ${t} (за Києвом).`, noteSaved: "💬 Повідомлення показується вгорі в застосунку (24 год).", okBot: (t) => `✓ «Зі мною все гаразд» о ${t} (за Києвом).`,
    askCode: "Будь ласка, введіть код доступу.", wrong: "Код неправильний.", locked: "Забагато спроб. Спробуйте через годину.",
    welcome: "Готово. Кнопка «✓ Зі мною все гаразд» підтверджує, що все гаразд. «Статус» показує ситуацію в Чернігові.",
    confirmed: (t) => `✓ Підтверджено о ${t} (за Києвом).`,
    alert: "🔴 Повітряна тривога в Чернігові", clear: "🟢 У Чернігові тривоги немає", unknown: "Статус невідомий",
    scope: { city: "для міста", raion: "для всього Чернігівського району", oblast: "для всієї області" },
    since: "з", day: (h, c, l) => `За 24 год: ${h} год під тривогою, тривог: ${c}` + (l ? ` (${l}).` : "."),
    rel: { lower: "спокійніше, ніж останнім часом", same: "як останнім часом", higher: "неспокійніше, ніж останнім часом" },
    base: (b, n) => `Середнє за ${n} дн.: ${b} год.`,
    level: { quiet: "спокійно", normal: "звично", busy: "неспокійно" },
    lastOk: (a) => `Останнє «все гаразд»: ${a} тому.`, never: "«Все гаразд» ще не підтверджували за добу.", tz: "(за Києвом)",
    min: "хв", h: "год", app: "Застосунок",
    nation: (n, t, l) => (l === "major" ? "⚠️ Можлива масована атака: " : "") + `Тривога в ${n} з ${t} областей.`,
    lvl: ["", "спокійно", "звично", "підвищено", "високо", "критично"],
    lvlLine: (l, n) => `Рівень загрози в Чернігові: ${l}/5 — ${n}.`,
    rise: (l, n) => (l >= 5 ? "🔴" : "🟠") + ` Рівень загрози в Чернігові: ${l}/5 — ${n}.`,
    why: { cityHurt: "Є постраждалі або загиблі в місті (24 год).", cityHit24: "Влучання в місті (24 год).", heavyCity6: "Ракети в напрямку Чернігова (6 год).", heavyCity24: "Ракети в напрямку Чернігова (24 год).", boom24: "Вибухи в місті (24 год).", hit6: "Вибухи або влучання в місті (6 год).", nationMajor: "Тривога майже по всій Україні.", nationHigh: "Тривога в багатьох областях.", alarmHigher: "Тривоги довші, ніж останнім часом.", massive: "Уночі масована атака на Україну." },
    advice: "Будь ласка, будь обережна: при тривозі — в коридор чи ванну, подалі від вікон.",
    air: { bombers: "⚠️ Стратегічна авіація в повітрі: ракетна атака можлива за 1–3 години, також на Чернігів. Тримай телефон поруч, при тривозі — одразу в коридор чи ванну (дві стіни від вулиці).", launchedFar: "🟠 Ракети летять на інші регіони (не на Чернігів). Курс може змінитися — тримай телефон поруч, при тривозі одразу в коридор чи ванну (дві стіни від вулиці).", launched: "🔴 Відмічено пуски ракет. Залежно від типу вони можуть долетіти до Чернігова за кілька хвилин або до 2 годин. При тривозі — одразу в коридор чи ванну (дві стіни від вулиці) і залишатися там до відбою.", ballisticNorth: "🔴 Загроза балістики з півночі (Брянськ/Курськ). Ракета долітає за кілька хвилин — одразу в коридор чи ванну, подалі від вікон!", missilesNorth: "🔴 Ракети над Чернігівщиною. Одразу в коридор чи ванну, подалі від вікон!" },
    srcName: { af: "Повітряні сили", mon: "Монітори (неофіційно)" },
    brief: { eve: "🌙 Вечірня ситуація, Чернігів", morn: "☀️ Ранкова ситуація, Чернігів", lvl: (l, n) => `Рівень загрози: ${l}/5 — ${n}.`,
      attack: ["Масована атака найближчими днями: малоймовірна.", "Масована атака найближчими днями: можлива.", "Масована атака найближчими днями: підвищена ймовірність.", "Масована атака найближчими днями: ймовірна."],
      src: (t, x) => `Монітори (неофіційно), ${t}: «${x}»`, alarm: (h, p, n) => `Тривога в місті в найближчі ${h} год: у ${p} % з останніх ${n} днів у цей час.`,
      hit: { low: "Ризик вибуху чи влучання в місті: низький (≈5 % за 3 год).", raised: "Ризик вибуху чи влучання в місті: підвищений.", high: "Ризик вибуху чи влучання в місті: високий." },
      night: (h, c) => `За добу: ${h} год під тривогою, тривог: ${c}.`, advice: "При тривозі — одразу в коридор чи ванну (дві стіни від вулиці).",
      since: (t) => `За останні 12 год (з ${t}):`, prev: (a) => `(у попередньому зведенні: ${a}/5)`, alarms: (h, c) => `• Тривога в місті: ${h} год, тривог: ${c}.`, noAlarm: "• Тривоги в місті не було.",
      toward: (n, t) => `• Курсом на Чернігів: ${n} повідомл. (останнє о ${t}).`, noToward: "• Курсом на Чернігів нічого не летіло.", impact: (n, x) => `• Влучання/вибухи в місті: ${n}. «${x}»`, noImpact: "• Влучань у місті не повідомляли.",
      obl: (n, h) => `• Удари по області: ${n} повідомл.${h ? `, з постраждалими: ${h}` : ""}.`, nat: (d, m) => `• Уночі по Україні: ${d} дронів, ${m} ракет.`,
      fcNew: "Нове від моніторів", fcOld: (d) => `Нових ознак підготовки з минулого зведення немає (останні: ${d}).`, powT: (u) => `💡 Графік відключень на завтра вже є: ${u}`, powN: "💡 Графік на завтра ще не опубліковано (зазвичай пізно ввечері).", powCh: (n) => `💡 Сьогодні вже ${n} змін у графіку відключень — див. застосунок.` },
    upd: "🔴 Оновлення", tzShort: "(Київ)", noNews: "Нових повідомлень немає, ситуація без змін.", stay: "При тривозі — у безпечному місці до відбою.",
    airShort: { bombers: "бомбардувальники в повітрі", launchedFar: "ракети летять на інші регіони", launched: "триває ракетна атака", ballisticNorth: "балістика з півночі", missilesNorth: "ракети над Чернігівщиною" },
    airEnd: "🟢 Гострої ракетної загрози більше не повідомляють. Залишати безпечне місце лише після відбою тривоги.",
    fc: "🟠 Прогноз: масована атака найближчими днями ймовірна.",
    fcBody: "Монітори повідомляють, що Росія завершує підготовку. Будь ласка, заряди телефон і павербанк, приготуй воду та теплі речі, при тривозі одразу йди в коридор чи ванну.",
    warn: "⚠️ Попередження: у повітрі стратегічна авіація або відмічено пуски ракет.",
    warnBody: "Ракети можуть долетіти за 1–3 години, також до Чернігова. Будь ласка, тримай телефон поруч і при тривозі одразу йди в коридор чи ванну.",
  },
  ru: {
    ok: "✓ Со мной всё в порядке", status: "Статус",
    shelter: "🛡 Я в безопасном месте", shelterApp: (t) => `🛡 Приложение: «Я в безопасном месте» в ${t} (по Киеву).`, shelterBot: (t) => `🛡 «Я в безопасном месте» в ${t} (по Киеву).`,
    okApp: (t) => `✓ Приложение: «Со мной всё в порядке» в ${t} (по Киеву).`, noteSaved: "💬 Сообщение показывается вверху в приложении (24 ч).", okBot: (t) => `✓ «Со мной всё в порядке» в ${t} (по Киеву).`,
    askCode: "Пожалуйста, введите код доступа.", wrong: "Неверный код.", locked: "Слишком много попыток. Попробуйте через час.",
    welcome: "Готово. Кнопка «✓ Со мной всё в порядке» подтверждает, что всё хорошо. «Статус» показывает ситуацию в Чернигове.",
    confirmed: (t) => `✓ Подтверждено в ${t} (по Киеву).`,
    alert: "🔴 Воздушная тревога в Чернигове", clear: "🟢 В Чернигове тревоги нет", unknown: "Статус неизвестен",
    scope: { city: "для города", raion: "для всего Черниговского района", oblast: "для всей области" },
    since: "с", day: (h, c, l) => `За 24 ч: ${h} ч под тревогой, тревог: ${c}` + (l ? ` (${l}).` : "."),
    rel: { lower: "спокойнее, чем в последнее время", same: "как в последнее время", higher: "неспокойнее, чем в последнее время" },
    base: (b, n) => `Среднее за ${n} дн.: ${b} ч.`,
    level: { quiet: "спокойно", normal: "обычно", busy: "неспокойно" },
    lastOk: (a) => `Последнее «всё в порядке»: ${a} назад.`, never: "«Всё в порядке» за сутки ещё не подтверждали.", tz: "(по Киеву)",
    min: "мин", h: "ч", app: "Приложение",
    nation: (n, t, l) => (l === "major" ? "⚠️ Возможна массированная атака: " : "") + `Тревога в ${n} из ${t} областей.`,
    lvl: ["", "спокойно", "обычно", "повышенно", "высоко", "критично"],
    lvlLine: (l, n) => `Уровень угрозы в Чернигове: ${l}/5 — ${n}.`,
    rise: (l, n) => (l >= 5 ? "🔴" : "🟠") + ` Уровень угрозы в Чернигове: ${l}/5 — ${n}.`,
    why: { cityHurt: "Есть пострадавшие или погибшие в городе (24 ч).", cityHit24: "Попадание в городе (24 ч).", heavyCity6: "Ракеты в направлении Чернигова (6 ч).", heavyCity24: "Ракеты в направлении Чернигова (24 ч).", boom24: "Взрывы в городе (24 ч).", hit6: "Взрывы или попадания в городе (6 ч).", nationMajor: "Тревога почти по всей Украине.", nationHigh: "Тревога во многих областях.", alarmHigher: "Тревоги дольше, чем в последнее время.", massive: "Ночью массированная атака на Украину." },
    advice: "Пожалуйста, будь осторожна: при тревоге — в коридор или ванную, подальше от окон.",
    air: { bombers: "⚠️ Стратегическая авиация в воздухе: ракетная атака возможна через 1–3 часа, в том числе на Чернигов. Держи телефон рядом, при тревоге — сразу в коридор или ванную (две стены от улицы).", launchedFar: "🟠 Ракеты летят на другие регионы (не на Чернигов). Курс может измениться — держи телефон рядом, при тревоге сразу в коридор или ванную (две стены от улицы).", launched: "🔴 Отмечены пуски ракет. В зависимости от типа они могут долететь до Чернигова за несколько минут или до 2 часов. При тревоге — сразу в коридор или ванную (две стены от улицы) и оставаться там до отбоя.", ballisticNorth: "🔴 Угроза баллистики с севера (Брянск/Курск). Ракета долетает за несколько минут — сразу в коридор или ванную, подальше от окон!", missilesNorth: "🔴 Ракеты над Черниговщиной. Сразу в коридор или ванную, подальше от окон!" },
    srcName: { af: "Воздушные силы", mon: "Мониторы (неофициально)" },
    brief: { eve: "🌙 Вечерняя обстановка, Чернигов", morn: "☀️ Утренняя обстановка, Чернигов", lvl: (l, n) => `Уровень угрозы: ${l}/5 — ${n}.`,
      attack: ["Массированная атака в ближайшие дни: маловероятна.", "Массированная атака в ближайшие дни: возможна.", "Массированная атака в ближайшие дни: повышенная вероятность.", "Массированная атака в ближайшие дни: вероятна."],
      src: (t, x) => `Мониторы (неофициально), ${t}: «${x}»`, alarm: (h, p, n) => `Тревога в городе в ближайшие ${h} ч: в ${p} % из последних ${n} дней в это время.`,
      hit: { low: "Риск взрыва или попадания в городе: низкий (≈5 % за 3 ч).", raised: "Риск взрыва или попадания в городе: повышенный.", high: "Риск взрыва или попадания в городе: высокий." },
      night: (h, c) => `За сутки: ${h} ч под тревогой, тревог: ${c}.`, advice: "При тревоге — сразу в коридор или ванную (две стены от улицы).",
      since: (t) => `За последние 12 ч (с ${t}):`, prev: (a) => `(в прошлой сводке: ${a}/5)`, alarms: (h, c) => `• Тревога в городе: ${h} ч, тревог: ${c}.`, noAlarm: "• Тревоги в городе не было.",
      toward: (n, t) => `• Курсом на Чернигов: ${n} сообщ. (последнее в ${t}).`, noToward: "• Курсом на Чернигов ничего не летело.", impact: (n, x) => `• Попадания/взрывы в городе: ${n}. «${x}»`, noImpact: "• О попаданиях в городе не сообщали.",
      obl: (n, h) => `• Удары по области: ${n} сообщ.${h ? `, с пострадавшими: ${h}` : ""}.`, nat: (d, m) => `• Ночью по Украине: ${d} дронов, ${m} ракет.`,
      fcNew: "Новое от мониторов", fcOld: (d) => `Новых признаков подготовки с прошлой сводки нет (последние: ${d}).`, powT: (u) => `💡 График отключений на завтра уже есть: ${u}`, powN: "💡 График на завтра ещё не опубликован (обычно поздно вечером).", powCh: (n) => `💡 Сегодня уже ${n} изменений в графике отключений — см. приложение.` },
    upd: "🔴 Обновление", tzShort: "(Киев)", noNews: "Новых сообщений нет, ситуация без изменений.", stay: "При тревоге — в безопасном месте до отбоя.",
    airShort: { bombers: "бомбардировщики в воздухе", launchedFar: "ракеты летят на другие регионы", launched: "идёт ракетная атака", ballisticNorth: "баллистика с севера", missilesNorth: "ракеты над Черниговщиной" },
    airEnd: "🟢 Об острой ракетной угрозе больше не сообщают. Покидать безопасное место только после отбоя тревоги.",
    fc: "🟠 Прогноз: массированная атака в ближайшие дни вероятна.",
    fcBody: "Мониторы сообщают, что Россия завершает подготовку. Пожалуйста, заряди телефон и павербанк, приготовь воду и тёплые вещи, при тревоге сразу иди в коридор или ванную.",
    warn: "⚠️ Предупреждение: в воздухе стратегическая авиация или отмечены пуски ракет.",
    warnBody: "Ракеты могут долететь за 1–3 часа, в том числе до Чернигова. Пожалуйста, держи телефон рядом и при тревоге сразу иди в коридор или ванную.",
  },
  de: {
    ok: "✓ Mir geht’s gut", status: "Status",
    shelter: "🛡 Ich bin an einem sicheren Platz", shelterApp: (t) => `🛡 App: „Ich bin an einem sicheren Platz“ um ${t} Uhr (Kyjiwer Zeit).`, shelterBot: (t) => `🛡 „Ich bin an einem sicheren Platz“ um ${t} Uhr (Kyjiwer Zeit).`,
    okApp: (t) => `✓ App: „Mir geht’s gut“ um ${t} Uhr (Kyjiwer Zeit).`, noteSaved: "💬 Die Nachricht steht jetzt oben in der App (24 Std.).", okBot: (t) => `✓ „Mir geht’s gut“ um ${t} Uhr (Kyjiwer Zeit).`,
    askCode: "Bitte den Zugangscode eingeben.", wrong: "Der Code stimmt nicht.", locked: "Zu viele Versuche. Bitte in einer Stunde noch einmal.",
    welcome: "Fertig. Der Knopf „✓ Mir geht’s gut“ bestätigt, dass alles in Ordnung ist. „Status“ zeigt die Lage in Tschernihiw.",
    confirmed: (t) => `✓ Bestätigt um ${t} Uhr (Kyjiwer Zeit).`,
    alert: "🔴 Luftalarm in Tschernihiw", clear: "🟢 Kein Alarm in Tschernihiw", unknown: "Status unbekannt",
    scope: { city: "für die Stadt", raion: "für den ganzen Bezirk Tschernihiw", oblast: "für die ganze Oblast" },
    since: "seit", day: (h, c, l) => `Letzte 24 Std.: ${String(h).replace(".", ",")} Std. unter Alarm, Anzahl Alarme: ${c}` + (l ? ` (${l}).` : "."),
    rel: { lower: "ruhiger als zuletzt", same: "wie zuletzt", higher: "unruhiger als zuletzt" },
    base: (b, n) => `Schnitt der letzten ${n} Tage: ${String(b).replace(".", ",")} Std.`,
    level: { quiet: "ruhig", normal: "normal", busy: "unruhig" },
    lastOk: (a) => `Letztes „Mir geht’s gut“: vor ${a}` + (a.endsWith(".") ? "" : "."), never: "In den letzten 24 Std. wurde noch nicht bestätigt.", tz: "Uhr (Kyjiwer Zeit)",
    min: "Min.", h: "Std.", app: "App",
    nation: (n, t, l) => (l === "major" ? "⚠️ Möglicher Großangriff: " : "") + `Alarm in ${n} von ${t} Oblasten.`,
    lvl: ["", "ruhig", "normal", "erhöht", "hoch", "kritisch"],
    lvlLine: (l, n) => `Gefahrenstufe Tschernihiw: ${l}/5 – ${n}.`,
    rise: (l, n) => (l >= 5 ? "🔴" : "🟠") + ` Gefahrenstufe Tschernihiw: ${l}/5 – ${n}.`,
    why: { cityHurt: "Verletzte oder Tote in der Stadt (24 Std.).", cityHit24: "Einschlag in der Stadt (24 Std.).", heavyCity6: "Raketen Richtung Tschernihiw (6 Std.).", heavyCity24: "Raketen Richtung Tschernihiw (24 Std.).", boom24: "Explosionen in der Stadt (24 Std.).", hit6: "Explosionen oder Einschläge in der Stadt (6 Std.).", nationMajor: "Alarm in fast der ganzen Ukraine.", nationHigh: "Alarm in vielen Oblasten.", alarmHigher: "Längere Alarme als zuletzt.", massive: "Nachts Großangriff auf die Ukraine." },
    advice: "Bitte vorsichtig sein und bei Alarm in Flur oder Bad gehen.",
    air: { bombers: "⚠️ Langstreckenbomber in der Luft: Raketenangriff in 1–3 Stunden möglich, auch auf Tschernihiw. Telefon in der Nähe lassen, bei Alarm sofort in Flur oder Bad (zwei Wände zur Straße).", launchedFar: "🟠 Raketen fliegen auf andere Regionen (nicht auf Tschernihiw). Kurswechsel möglich – Telefon in der Nähe, bei Alarm sofort in Flur oder Bad (zwei Wände zur Straße).", launched: "🔴 Raketenstarts gemeldet. Je nach Typ können Raketen Tschernihiw in wenigen Minuten bis 2 Stunden erreichen. Bei Alarm sofort in Flur oder Bad (zwei Wände zur Straße) und dort bis zur Entwarnung bleiben.", ballisticNorth: "🔴 Ballistische Raketen aus dem Norden (Brjansk/Kursk) möglich. Flugzeit nur Minuten – sofort in Flur oder Bad, weg von Fenstern!", missilesNorth: "🔴 Raketen über der Oblast Tschernihiw gemeldet. Sofort in Flur oder Bad, weg von Fenstern!" },
    srcName: { af: "Luftwaffe", mon: "Beobachter (inoffiziell)" },
    brief: { eve: "🌙 Abend-Lage Tschernihiw", morn: "☀️ Morgen-Lage Tschernihiw", lvl: (l, n) => `Gefahrenstufe: ${l}/5 – ${n}.`,
      attack: ["Großangriff in den nächsten Tagen: wenig wahrscheinlich.", "Großangriff in den nächsten Tagen: möglich.", "Großangriff in den nächsten Tagen: erhöhte Wahrscheinlichkeit.", "Großangriff in den nächsten Tagen: wahrscheinlich."],
      src: (t, x) => `Beobachter (inoffiziell), ${t}: «${x}»`, alarm: (h, p, n) => `Alarm in der Stadt in den nächsten ${h} Std.: an ${p} % der letzten ${n} Tage zu dieser Zeit.`,
      hit: { low: "Risiko Explosion/Einschlag in der Stadt: gering (≈5 % je 3 Std.).", raised: "Risiko Explosion/Einschlag in der Stadt: erhöht.", high: "Risiko Explosion/Einschlag in der Stadt: hoch." },
      night: (h, c) => `Letzte 24 Std.: ${String(h).replace(".", ",")} Std. Alarm, Anzahl Alarme: ${c}.`, advice: "Bei Alarm sofort in Flur oder Bad (zwei Wände zur Straße).",
      since: (t) => `Letzte 12 Std. (seit ${t}):`, prev: (a) => `(letzte Meldung: ${a}/5)`, alarms: (h, c) => `• Alarm in der Stadt: ${String(h).replace(".", ",")} Std., Anzahl: ${c}.`, noAlarm: "• Kein Alarm in der Stadt.",
      toward: (n, t) => `• Kurs auf Tschernihiw: ${n} Meldungen (zuletzt ${t}).`, noToward: "• Nichts flog Kurs auf Tschernihiw.", impact: (n, x) => `• Einschläge/Explosionen in der Stadt: ${n}. «${x}»`, noImpact: "• Keine Einschläge in der Stadt gemeldet.",
      obl: (n, h) => `• Angriffe in der Oblast: ${n} Meldungen${h ? `, mit Verletzten/Toten: ${h}` : ""}.`, nat: (d, m) => `• Nachts landesweit: ${d} Drohnen, ${m} Raketen.`,
      fcNew: "Neu von Beobachtern", fcOld: (d) => `Seit der letzten Meldung keine neuen Hinweise auf Vorbereitung (zuletzt: ${d}).`, powT: (u) => `💡 Stromplan für morgen ist da: ${u}`, powN: "💡 Stromplan für morgen noch nicht veröffentlicht (meist spät abends).", powCh: (n) => `💡 Heute schon ${n} Änderungen am Stromplan – siehe App.` },
    upd: "🔴 Lage-Update", tzShort: "(Kyjiw)", noNews: "Keine neuen Meldungen, Lage unverändert.", stay: "Bei Alarm an einem sicheren Platz bleiben, bis die Entwarnung kommt.",
    airShort: { bombers: "Bomber in der Luft", launchedFar: "Raketen fliegen auf andere Regionen", launched: "Raketenangriff läuft", ballisticNorth: "Ballistik aus dem Norden", missilesNorth: "Raketen über der Oblast Tschernihiw" },
    airEnd: "🟢 Keine akute Raketengefahr mehr gemeldet. Den sicheren Platz erst nach der Entwarnung verlassen.",
    fc: "🟠 Ausblick: Großangriff in den nächsten Tagen wahrscheinlich.",
    fcBody: "Beobachter melden, dass Russland die Vorbereitung abschließt. Telefon und Powerbank laden, Wasser und warme Sachen bereitlegen, bei Alarm sofort in Flur oder Bad (zwei Wände zur Straße).",
    warn: "⚠️ Vorwarnung: Langstreckenbomber in der Luft oder Raketenstarts gemeldet.",
    warnBody: "Raketen können in 1–3 Stunden eintreffen, auch in Tschernihiw. Telefon in der Nähe lassen und bei Alarm sofort in Flur oder Bad (zwei Wände zur Straße).",
  },
};
const tgLang = (code) => (/^ru/.test(code || "") ? "ru" : /^de/.test(code || "") ? "de" : "uk");
const kyivTime = (iso) => new Date(iso).toLocaleTimeString("uk-UA", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Kyiv" });
const tgSecret = async (env) => (await subId("tg:" + env.TG_TOKEN)).replace(/[^A-Za-z0-9_-]/g, "");

async function tgCall(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return r.json().catch(() => ({}));
}
function tgKeyboard(T) {
  return { keyboard: [[{ text: T.ok }], [{ text: T.shelter }, { text: T.status }]], resize_keyboard: true, is_persistent: true };
}
function ago(T, ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  if (m < 60) return `${m} ${T.min}`;
  return `${Math.floor(m / 60)} ${T.h}` + (m % 60 ? ` ${m % 60} ${T.min}` : "");
}
async function tgStatus(env, T) {
  let lines = [], nationNow = null;
  try {
    const [areas] = await getAreas();
    nationNow = areas._nation || null;
    const c = areas.chernihiv_city;
    if (c.status === "alert") lines.push(`${T.alert}${c.scope ? " (" + T.scope[c.scope] + ")" : ""}${c.since ? ", " + T.since + " " + kyivTime(c.since) + " " + T.tz : ""}`);
    else lines.push(T.clear);
  } catch (e) { lines.push(T.unknown); }
  if (nationNow) lines.push(T.nation(nationNow.active, nationNow.total, nationNow.level));
  const d = last24(await readHist(env));
  if (d && d.complete) lines.push(T.day(d.hours, d.count, d.rel === "collect" ? "" : T.rel[d.rel]) + (d.base !== null ? " " + T.base(d.base, d.baseDays) : ""));
  try {
    const th = assessThreat(await kv(env).get("threat3", "json"), d, nationNow, await readHist(env));
    if (th && th.ready) lines.push(T.lvlLine(th.level, T.lvl[th.level]));
    if (th && th.outlook && th.outlook.attack !== null && th.outlook.attack !== undefined) lines.push(T.brief.attack[th.outlook.attack]);
  } catch (e) {}
  const a = await kv(env).get("alive:main", "json");
  lines.push(a && a.at && Date.now() - Date.parse(a.at) < DAY ? T.lastOk(ago(T, Date.now() - Date.parse(a.at))) : T.never);
  lines.push(`${T.app}: ${SITE}`);
  return lines.join("\n");
}
async function tgHandle(env, upd) {
  const msg = upd.message;
  if (!msg || !msg.chat || msg.chat.type !== "private") return;
  const chat = msg.chat.id, text = String(msg.text || "").trim();
  const T = TG_TEXT[tgLang(msg.from && msg.from.language_code)];
  const send = (t, kb) => tgCall(env, "sendMessage", { chat_id: chat, text: t, ...(kb ? { reply_markup: kb } : {}), disable_web_page_preview: true });
  const known = await kv(env).get("tgchat:" + chat);
  if (!known) {
    if (!text || text.startsWith("/")) return send(T.askCode);
    const r = await checkPin(env, text);
    if (r === "locked") return send(T.locked);
    if (r !== "ok") return send(T.wrong);
    await kv(env).put("tgchat:" + chat, JSON.stringify({ t: Date.now(), lang: tgLang(msg.from && msg.from.language_code) }));
    await tgChatSave(env, chat, tgLang(msg.from && msg.from.language_code));
    return send(T.welcome, tgKeyboard(T));
  }
  try { // Sprache merken (für Warnungen)
    const info = JSON.parse(known), l = tgLang(msg.from && msg.from.language_code);
    if (info.lang !== l) { await kv(env).put("tgchat:" + chat, JSON.stringify({ ...info, lang: l })); await tgChatSave(env, chat, l); }
  } catch (e) {}
  if (/^\/reisetest\b/i.test(text)) return tripTest(env, chat);
  const all = Object.values(TG_TEXT);
  if (all.some((x) => x.ok === text) || /^\/ok\b/.test(text)) {
    const now = await confirmAlive(env);
    await tgBroadcast(env, (X) => X.okBot(kyivTime(now.at)), chat); // die anderen erfahren es
    return send(T.confirmed(kyivTime(now.at)), tgKeyboard(T));
  }
  if (all.some((x) => x.shelter === text) || /^\/shelter\b/.test(text)) {
    const now = await confirmAlive(env, "shelter");
    await tgBroadcast(env, (X) => X.shelterBot(kyivTime(now.at)));
    return;
  }
  const note = text.match(/^(?:💬|\/note|\/notiz)\s*(.+)$/su);
  if (note && note[1].trim()) {
    await saveNote(env, note[1].trim());
    return send(T.noteSaved, tgKeyboard(T));
  }
  return send(await tgStatus(env, T), tgKeyboard(T));
}

// ---------- News ----------
const TG_CHANNELS = [
  ["kpszsu", "airforce"],            // Повітряні сили ЗСУ (offiziell)
  ["chernigivskaODA", "oda"],        // В'ячеслав Чаус / Чернігівська ОВА (offiziell)
  ["suspilnechernihiv", "suspilne"], // Суспільне Чернігів (öffentlich-rechtlich)
];
// Inoffizieller Beobachtungskanal (єРадар): nur Einschätzungen und Vorwarnungen, keine einzelnen Flugbewegungen.
// Wird nur angezeigt, fließt nicht in die Gefahrenstufe ein.
const MONITOR = "ERadarrua";
const MONITOR_RE = /масован|комбінован|план(ує|ують)|готу(є|ють)|найближч|ймовірн|прогноз|Ту-95|Ту-160|Ту-22|МіГ-31|Калібр|носі[їй]|відмічено пуск|зліт|балістик|Циркон|Іскандер|KN-23/i;
// Lagekarten (Bilder) inoffizieller Beobachter: „Обстановка по ракетах станом на зараз“ u. ä.
const MAP_CHANNELS = [["truexanewsua", "Труха⚡️Україна"], ["kudy_letyt", "Ринда моніторить"]];
const MAP_RE = /обстановк|ситуаці|станом на|позначк|на карті|мапа|карта/i;
async function mapPosts(name, label) {
  const h = await fetchText("https://t.me/s/" + name);
  const out = [];
  for (const p of h.split('<div class="tgme_widget_message_wrap').slice(1)) {
    const id = (p.match(/data-post="([^"]+)"/) || [])[1];
    const at = (p.match(/<time datetime="([^"]+)"/) || [])[1];
    const img = (p.match(/tgme_widget_message_photo_wrap[^>]*background-image:url\('(https:\/\/cdn\d?\.telesco\.pe\/file\/[^']+)'\)/) || [])[1];
    const m = p.match(/<div class="tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/);
    const text = m ? unescapeHtml(m[1].replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "")).trim() : "";
    if (!id || !at || !img || !MAP_RE.test(text) || Date.now() - Date.parse(at) > 3 * 3600e3) continue;
    const clean = text.split(/🛍|Безкоштовно в|Найшвидші попередження|Підписатися|Підпишись/)[0].trim();
    out.push({ src: label, at: new Date(at).toISOString(), img, url: "https://t.me/" + id, text: clean.slice(0, 200) });
  }
  return out;
}
// ---------- Stromplan (Графік погодинних відключень) ----------
const UA_MONTHS = { січня: 1, лютого: 2, березня: 3, квітня: 4, травня: 5, червня: 6, липня: 7, серпня: 8, вересня: 9, жовтня: 10, листопада: 11, грудня: 12 };
function planDate(text, at) { // „на 2 грудня“ / „2 грудня в області“ / „02.12“ → "2026-12-02"
  const y = +kyivDay(at).slice(0, 4);
  let m = text.match(/(\d{1,2})\s+(січня|лютого|березня|квітня|травня|червня|липня|серпня|вересня|жовтня|листопада|грудня)/i);
  if (m) { // Jahreswechsel: „1 січня“, gepostet im Dezember, gehört ins nächste Jahr (und umgekehrt)
    const mo = UA_MONTHS[m[2].toLowerCase()], pm = +kyivDay(at).slice(5, 7);
    const yy = mo === 1 && pm === 12 ? y + 1 : mo === 12 && pm === 1 ? y - 1 : y;
    return `${yy}-${String(mo).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  }
  m = text.match(/\b(\d{2})\.(\d{2})\.(20\d\d)\b/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return null;
}
async function getPower() {
  let html = await fetchText("https://t.me/s/chernigivoblenergo");
  const min = Math.min(...[...html.matchAll(/data-post="[^"/]+\/(\d+)"/g)].map((x) => +x[1]));
  if (isFinite(min)) html += await fetchText("https://t.me/s/chernigivoblenergo?before=" + min).catch(() => "");
  const plans = {}, notices = [], changes = {};
  for (const p of html.split('<div class="tgme_widget_message_wrap').slice(1)) {
    const id = (p.match(/data-post="([^"]+)"/) || [])[1], at = (p.match(/<time datetime="([^"]+)"/) || [])[1];
    const img = (p.match(/tgme_widget_message_photo_wrap[^>]*background-image:url\('(https:\/\/cdn\d?\.telesco\.pe\/file\/[^']+)'\)/) || [])[1] || null;
    const m = p.match(/<div class="tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/);
    const text = m ? unescapeHtml(m[1].replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")).trim() : "";
    if (!id || !at || Date.now() - Date.parse(at) > 2 * DAY) continue;
    const item = { at: new Date(at).toISOString(), img, url: "https://t.me/" + id, text: text.slice(0, 600) };
    if (img && /Графік\S* погодинних|ГПВ/i.test(text)) {
      // Teilpläne nur für andere Bezirke betreffen Tschernihiw nicht
      if (/для\s+(Ніжинськ|Прилуцьк|Корюківськ|Новгород)/i.test(text) && !/Чернігів/i.test(text)) continue;
      const d = planDate(text, Date.parse(at)) || kyivDay(Date.parse(at));
      const lines = (text.match(/🕗[^\n]+/g) || []).map((l) => l.replace(/^🕗\s*/, "").trim()).filter((l) => /\d{1,2}:\d{2}/.test(l));
      if (lines.length) { // Änderungspost: nur Werbebild, die Info steht im Text
        (changes[d] = changes[d] || []).push({ at: item.at, url: item.url, lines });
        if (!plans[d] || (plans[d].change && plans[d].at < item.at)) plans[d] = { date: d, ...item, change: true };
      } else if (!plans[d] || plans[d].change || plans[d].at < item.at) plans[d] = { date: d, ...item };
    } else if (/знеструмлен|відключен\S* електро|аварійн\S* відключ/i.test(text) && Date.now() - Date.parse(at) < DAY) {
      notices.push(item);
    }
  }
  const today = kyivDay(Date.now()), tomorrow = kyivDay(Date.now() + DAY);
  const notice = notices.sort((a, b) => (a.at < b.at ? 1 : -1))[0] || null;
  const withCh = (d) => plans[d] ? { ...plans[d], changes: (changes[d] || []).sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 6) } : null;
  return { today: withCh(today), tomorrow: withCh(tomorrow), notice };
}
// Ukrainische Medien: nur bekannte, seriöse Quellen (Google News liefert sonst auch Fahrpläne, Sport, Werbung)
const NEWS_UK_OK = /(^|\.)(suspilne\.media|ukrinform\.ua|che\.cn\.ua|cntime\.cn\.ua|cheline\.com\.ua|gorod\.cn\.ua|fakty\.com\.ua|5\.ua|pravda\.com\.ua|unian\.ua|rbc\.ua|nv\.ua|zn\.ua|hromadske\.ua|lb\.ua|liga\.net|tsn\.ua|24tv\.ua|censor\.net|radiosvoboda\.org|bbc\.com|kyivindependent\.com|interfax\.com\.ua|rubryka\.com|ua\.news)$/;
const NEWS_UK_TOPIC = /атак|обстріл|удар|дрон|БпЛА|безпілот|ракет|тривог|вибух|загибл|поранен|світл|відключ|енерг|евакуац|ОВА|Чаус|шахед|балістик|комендант|ворог|ППО|укритт/i;
// Deutsche Medien: alles außer Spam und russischen Staatsmedien, aber nur zum Thema
const NEWS_DE_BAD = /(\.ru|\.su|\.es|rt\.com|sputnik|tass|ria\.)$/;
const NEWS_DE_TOPIC = /Angriff|Drohne|Rakete|Tote|Verletzt|Strom|Beschuss|Luftalarm|Krieg|Explosion|Einschlag|Energie|Front/i;
const NEWS_Q = {
  uk: "https://news.google.com/rss/search?q=" + encodeURIComponent("Чернігів OR Чернігівщина when:2d") + "&hl=uk&gl=UA&ceid=UA:uk",
  de: "https://news.google.com/rss/search?q=" + encodeURIComponent("Tschernihiw OR Tschernigow OR Nischyn when:7d") + "&hl=de&gl=DE&ceid=DE:de",
};
// Ersatzquelle, falls Google aus der EU nur die Cookie-Zustimmungsseite liefert
const NEWS_BING = {
  uk: "https://www.bing.com/news/search?format=rss&setlang=uk&cc=UA&q=" + encodeURIComponent("Чернігів"),
  de: "https://www.bing.com/news/search?format=rss&setlang=de&cc=DE&q=" + encodeURIComponent("Tschernihiw"),
};
const NEWS_CACHE = {};

function unescapeHtml(s) {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}
async function fetchText(url, extra = {}, ms = 8000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { "user-agent": "Mozilla/5.0 (compatible; chernihiv-trip-status/1.0)", ...extra }, cf: { cacheTtl: /^https:\/\/t\.me\//.test(url) ? 45 : 300, cacheEverything: true } });
  if (!r.ok) throw new Error(url + " " + r.status);
  return r.text();
}
async function tgPosts(name, kind, only) {
  const h = await fetchText("https://t.me/s/" + name);
  const parts = h.split('<div class="tgme_widget_message_wrap').slice(1);
  const out = [];
  for (const p of parts) {
    const id = (p.match(/data-post="([^"]+)"/) || [])[1];
    const at = (p.match(/<time datetime="([^"]+)"/) || [])[1];
    const m = p.match(/<div class="tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/);
    if (!id || !at || !m) continue;
    const text = unescapeHtml(m[1].replace(/<br\s*\/?>/gi, "\n").replace(/<i class="emoji"[^>]*>|<\/i>/g, "").replace(/<[^>]+>/g, "")).replace(/\n{3,}/g, "\n\n").trim();
    if (text && (!only || only(text))) out.push({ kind, text: text.slice(0, 1200), at: new Date(at).toISOString(), url: "https://t.me/" + id });
  }
  return out.slice(-8);
}
// Ein Feed-Eintrag -> { title, source, url, at, host } oder null
function rssItem(it, kind) {
  const get = (re) => ((it.match(re) || [])[1] || "").trim();
  let title = unescapeHtml(get(/<title>([\s\S]*?)<\/title>/));
  let link = unescapeHtml(get(/<link>([\s\S]*?)<\/link>/));
  const date = get(/<pubDate>([\s\S]*?)<\/pubDate>/);
  let source = "", host = "";
  if (kind === "google") {
    source = unescapeHtml(get(/<source[^>]*>([\s\S]*?)<\/source>/));
    try { host = new URL(get(/<source url="([^"]+)"/)).hostname; } catch (e) {}
    if (source && title.endsWith(" - " + source)) title = title.slice(0, -(source.length + 3));
    if (!/^https:\/\/news\.google\.com\//.test(link)) return null;
  } else {
    source = unescapeHtml(get(/<News:Source>([\s\S]*?)<\/News:Source>/));
    try { const u = new URL(link); link = u.searchParams.get("url") || link; host = new URL(link).hostname; } catch (e) { return null; }
    if (!/^https:\/\//.test(link)) return null;
  }
  return { title, source, url: link, at: date ? new Date(date).toISOString() : null, host: host.replace(/^www\./, "") };
}
async function mediaNews(lang) {
  const feeds = [
    // Google antwortet aus Cloudflare oft erst nach Sekunden oder mit Fehlern: höchstens 3 s warten
    // ein zweiter Versuch, falls der erste scheitert (14.12.: Google lieferte aus Cloudflare 0 Einträge)
    fetchText(NEWS_Q[lang], { cookie: "CONSENT=YES+cb; SOCS=CAI" }, 3000)
      .catch(() => fetchText(NEWS_Q[lang] + "&_=1", { cookie: "CONSENT=YES+cb; SOCS=CAI" }, 5000))
      .then((x) => [x, "google"]),
    fetchText(NEWS_BING[lang], {}, 4000).then((x) => [x, "bing"]),
  ];
  const out = [], count = { google: 0, bing: 0 };
  for (const res of await Promise.allSettled(feeds)) {
    if (res.status !== "fulfilled") continue;
    const [x, kind] = res.value;
    const items = x.match(/<item>[\s\S]*?<\/item>/g) || [];
    count[kind] = items.length; // zur Kontrolle: wie viele Einträge jede Quelle geliefert hat
    for (const it of items) {
      const n = rssItem(it, kind);
      if (!n || !n.at || Date.now() - Date.parse(n.at) > 36 * 3600e3) continue; // nur frische Berichte (Mirko: 3 Tage alte Nachrichten braucht niemand)
      const ok = lang === "uk"
        ? NEWS_UK_OK.test(n.host) && NEWS_UK_TOPIC.test(n.title)
        : !NEWS_DE_BAD.test(n.host) && NEWS_DE_TOPIC.test(n.title);
      if (!ok) continue;
      const key = n.title.toLowerCase().slice(0, 60);
      if (out.some((o) => o.title.toLowerCase().slice(0, 60) === key)) continue;
      delete n.host;
      out.push(n);
    }
  }
  const list = out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 15);
  list.count = count;
  return list;
}
// News frisch zusammenstellen: alle Quellen gleichzeitig (vorher nacheinander, bis zu 6 s)
async function buildNews(key) {
  const [lists, mon, news, power, mapLists] = await Promise.all([
    Promise.all(TG_CHANNELS.map(([n, k]) => tgPosts(n, k).catch(() => []))),
    tgPosts(MONITOR, "monitor", (x) => x.length >= 60 && MONITOR_RE.test(x)).catch(() => []),
    mediaNews(key).catch(() => []),
    getPower().catch(() => null),
    Promise.all(MAP_CHANNELS.map(([n, l]) => mapPosts(n, l).then((L) => L.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 1)).catch(() => []))),
  ]);
  // je Kanal getrennt, neueste zuerst (die Luftwaffe meldet so oft, dass sie die anderen sonst verdrängt)
  const tg = {};
  TG_CHANNELS.forEach(([, k], i) => { tg[k] = lists[i].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, k === "airforce" ? 8 : 5); });
  // Beobachter: Einschätzungen der letzten 3 Tage, ohne Wiederholungen und Kurzmeldungen
  tg.monitor = mon.filter((p, i) => Date.now() - Date.parse(p.at) < 3 * DAY && !mon.slice(i + 1).some((q) => q.text.replace(/\s+/g, " ").slice(0, 80) === p.text.replace(/\s+/g, " ").slice(0, 80)))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 4);
  const maps = mapLists.flat().sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const ok = lists.some((l) => l.length) || news.length;
  return { data: { at: new Date().toISOString(), tg, maps, power, news, sources: news.count || null }, ok };
}
// Schnell ausliefern: Speicher im Worker → vorbereitete Fassung im KV (alle 2 Min. vom Minutenlauf erneuert) → frisch
async function getNews(lang, env, ctx) {
  const key = lang === "de" ? "de" : "uk";
  const c = NEWS_CACHE[key];
  if (c && Date.now() - c.t < 90 * 1000) return c.data;
  if (env && kv(env)) {
    const s = await kv(env).get("news_" + key, "json");
    if (s && Date.now() - Date.parse(s.at) < 10 * 60e3) {
      NEWS_CACHE[key] = { t: Date.parse(s.at), data: s };
      // älter als 2 Min.: im Hintergrund erneuern, Antwort trotzdem sofort
      if (Date.now() - Date.parse(s.at) > 120e3 && ctx) ctx.waitUntil(refreshNews(env, key));
      return s;
    }
  }
  const { data, ok } = await buildNews(key);
  await keepMedia(env, key, data);
  if (ok) { NEWS_CACHE[key] = { t: Date.now(), data }; if (env && kv(env)) await kv(env).put("news_" + key, JSON.stringify(data)); }
  return data;
}
// Liefert Google keine Einträge (14.12.: aus Cloudflare 0), die letzten guten Berichte weiterzeigen, solange sie jünger als 36 Std. sind
async function keepMedia(env, key, data) {
  if (!env || !kv(env) || !data) return;
  const k = "media_" + key;
  if (data.news && data.news.length && data.sources && data.sources.google) { await kv(env).put(k, JSON.stringify(data.news)); return; }
  const old = (await kv(env).get(k, "json")) || [];
  const fresh = old.filter((n) => Date.now() - Date.parse(n.at) < 36 * 3600e3 && !(data.news || []).some((m) => m.title === n.title));
  if (fresh.length) data.news = (data.news || []).concat(fresh).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 15);
}
async function refreshNews(env, key) {
  const { data, ok } = await buildNews(key);
  await keepMedia(env, key, data);
  if (ok) { NEWS_CACHE[key] = { t: Date.now(), data }; await kv(env).put("news_" + key, JSON.stringify(data)); }
}

// ---------- Lagebild: Telegram-Meldungen laufend auswerten ----------
// Der Worker liest Luftwaffe, Suspilne Tschernihiw und Gebietsverwaltung mit (auch rückwirkend 8 Tage),
// ordnet jede Meldung ein und speichert nur Zeitpunkt und Art (KV "threat").
const OBL_RE = /Чернігів|Чернігов|Ніжин|Корюків|Новгород-Сівер|Семенівк|Остер|Городн|Козел|Прилук|Бахмач|Мен[уиа]\b|Сосниц|Ічн|Борзн|Носів|Сновськ|Короп|Батурин|Ріпк|Олишів|Куликів|Холм|Березн|Десн/;
const CITY_RE = /Чернігів(?![а-яіїєґʼ'])|Чернігова|Чернігові|Черніговом/;
const HEAVY_RE = /балістич|ракет|Бандероль|Кинджал|Іскандер|Калібр|крилат/i;
const OUT_RE = /Київщин|на Київ|Бровари|Чорнобил|Полтавщин|Пирятин|Славутич|Згурів|Вишгород|Яготин|Красятич|Білорус|водосховищ/;
const BOOM_RE = /чутно (ще )?вибух/i;
const HIT_RE = /влучан|атакува|атак\S* по|завда\S* удар|вдари\S* по|удар(у|ом)? по|наслідки атак|падіння\S* .{0,20}(БпЛА|дрон|ракет)|уламк|пошкодж|зруйнов|пожеж/i;
const HURT_RE = /загину|загибл|поранен|постраждал|травм|забрал\S* житт/i;
const ATTACK_RE = /атак|удар|обстріл|влучан|акубаротравм|БпЛА|дрон|безпілот|ракет|Бандерол|шахед|Гербер|герань|КАБ(?:и|ів|ами|ам|ом)?(?![а-яіїєґА-ЯІЇЄҐ])|авіабомб|ворог|росіян|РФ|окупант/i;
const KILLED_RE = /загину|загибл|забрал\S* житт|вбит|смертельн/i;
// Vorwarnung: Start von Langstreckenbombern, Marschflugkörpern, Kinschal (kommt 1–3 Std. vor dem Einschlag)
const STRAT_RE = /стратегічн\S* (авіац|бомбардувальник)|Ту-95|Ту-160|Ту-22|МіГ-31К|Міг-31К|пуск\S* (крилат|ракет)|ракетоносі|носі\S* (крилат|Калібр)/i;
const NOHURT_RE = /постраждалих (немає|нема|не має|уточнюють)|(інформаці\S*|даних|відомост\S*) про постраждалих (не надходил|немає|нема|поки немає|наразі немає)|(не надходил\S*|немає|відсутн\S*) (інформаці\S*|даних|відомост\S*) про постраждалих|без постраждалих|обійшлося без|ніхто не постраждав/i;
const NOT_RE = /дайджест|новини тижня|суд|вирок|меморіал|конкурс|бюджет|маршрут|автобус|попрощал|жалоб|кадри|облог|2022|пам.?ят|розслідуван|ЧИТАТИ|історі|репортаж|інтерв|орден|нагород|солдат|військовослужб|захисник/i;
// Gewicht je Meldung für den Tageswert
const W = { transit: 0.1, oblast: 0.25, city: 2, heavy: 1.5, heavyCity: 5, boom: 3, hit: 2, hurt: 3, killed: 6, cityHit: 5, cityHurt: 10, strat: 0, prep: 0, prepStrong: 0, bombers: 0 };

// Beobachter (єРадар): Hinweise auf einen bevorstehenden Großangriff. Rückblicke, Angriffe auf Russland
// und Drohnenpositionen zählen nicht. Getestet an den Großangriffen vom 17. und 20.11.2026.
const MON_RETRO_RE = /\d{1,2} (січня|лютого|березня|квітня|травня|червня|липня|серпня|вересня|жовтня|листопада|грудня) \d{4} року|поки що ₚосія|так звана ₚосія|У ніч (на|проти)|здійснили|завдали|Найближч\S* (до|реактивн|безпілот)|залітає|чисто/i;
const MON_STRONG_RE = /(завершив|завершує|завершили|завершують) підготовк|найближч\S* (дн|час|доб)|протягом (доби|найближч)/i;
const MON_PREP_RE = /підготовк|готу(є|ють)|план(ує|ують)|підвищен\S* загроз|загроз\S* (нанесення )?масован/i;
const MON_BOMBER_RE = /передислокац|споряджен|виведено .{0,40}носі|носі[їй] .{0,30}(Калібр|ракет)/i;
// Beobachter melden Bomber in der Luft oder Starts oft früher als die Luftwaffe
const MON_AIR_RE = /(в повітрі|у повітрі|повітряному просторі|виліт|вилет\S*|зліт|злет\S*|піднят\S*|пускові рубежі|пусков\S* маневр|пуск\S* (крилат|ракет)|відмічено пуск\S* .{0,20}(крилат|ракет|Калібр|Кинджал))/i;
const MON_PLANE_RE = /Ту-95|Ту-160|Ту-22|МіГ-31|Міг-31|стратегічн|крилат|Калібр|Кинджал/i;
const monAirborne = (text) => MON_AIR_RE.test(text) && MON_PLANE_RE.test(text) && !/повернул|приземлил|посадк/i.test(text);
// Kernsatz einer Ankündigung (statt des Textanfangs): der Satz mit „in den nächsten Tagen“, „plant“, „Vorbereitung“ …
function keySentence(x) {
  const parts = x.split(/(?<=[.!?])\s+|\s*(?:▪️|ℹ️|🚀|✈️|❗️|📌)\s*/).map((s) => s.trim()).filter((s) => s.length > 15);
  let i = parts.findIndex((s) => MON_STRONG_RE.test(s));
  if (i < 0) i = parts.findIndex((s) => MON_PREP_RE.test(s));
  if (i < 0) i = parts.findIndex((s) => MON_BOMBER_RE.test(s));
  if (i < 0) i = 0;
  // Aufzählung („Перший — …; Другий — …“): einleitenden Satz und den zweiten Punkt mitnehmen
  const sel = [parts[i]];
  if (/^(Перш|Друг|—)/.test(parts[i]) && i > 0) sel.unshift(parts[i - 1]);
  if (parts[i + 1] && /^(Друг|—)/.test(parts[i + 1])) sel.push(parts[i + 1]);
  const out = sel.join(" ");
  return out.length > 260 ? out.slice(0, 257) + "…" : out;
}
const MON_SUCCESS_RE = /знищено|збито|збили|уражен|екіпаж|льотчик|наші|ЗСУ|Сил\S* оборони|ППО/i;
function classifyMonitor(text) {
  if (text.length < 40 || MON_RETRO_RE.test(text)) return null;
  if (MON_SUCCESS_RE.test(text) && !/ворог (план|готу|заверш)/i.test(text)) return null; // Erfolgsmeldungen der Ukraine
  // Gleitbomben (Front/Süden) sagen nichts über Großangriffe auf Tschernihiw/Kiew; nur zählen, wenn zugleich „масован“ angekündigt wird
  if (KAB_RE.test(text) && !/масован\S* (ракет|удар|атак)/i.test(text.replace(/[^.]*КАБ[^.]*\./g, ""))) return null;
  if (MON_STRONG_RE.test(text) && (MON_PREP_RE.test(text) || /масован/i.test(text))) return "prepStrong";
  // zeitlich konkrete Warnung: „heute Nacht / diese Nacht … Gefahr eines (ballistischen) Angriffs“
  if (/сьогодні вночі|цієї ночі|найближчої ночі|сьогодні ввечері/i.test(text) && /загроз|не ігноруйте/i.test(text) && /балісти|ракет|масован|удар/i.test(text)) return "prepStrong";
  if (MON_PREP_RE.test(text) && /масован|балісти|ракет|удар/i.test(text)) return "prep";
  if (MON_BOMBER_RE.test(text) && !(/переліт|перебазув|тренуван|навчальн/i.test(text) && !/бойов/i.test(text))) return "bombers";
  return null;
}

function classifyAir(text) { // Luftwaffe: jede Zeile einzeln (eine Meldung nennt oft mehrere Gebiete)
  if (/ЗБИТО|ПОДАВЛЕНО/.test(text)) return [];
  const out = [];
  if (/Увага|зліт|пуск/i.test(text) && STRAT_RE.test(text) && !/КАБ(?:и|ів|ами|ам|ом)?(?![а-яіїєґА-ЯІЇЄҐ])|керованих авіаційних бомб/i.test(text)) out.push("strat");
  for (const l of text.split(/\n+/)) {
    if (!OBL_RE.test(l) || /^\W*Полтавщин|Полтавщині в р-ні Семенівки/.test(l)) continue;
    const heavy = HEAVY_RE.test(l), city = CITY_RE.test(l) && !/з Чернігівщини|повз Чернігів/.test(l);
    out.push(heavy ? (city ? "heavyCity" : "heavy") : city ? "city" : OUT_RE.test(l) ? "transit" : "oblast");
  }
  return out;
}
// Verwaltungsmeldungen über Hilfe/Entschädigung nach früheren Angriffen – kein neuer Einschlag
const AID_RE = /допомог|виплат|компенсац|виділили|виділен|виконавч\S* комітет|ухвалив|рішенн|відшкод|єВідновлен|відбудов/i;
function classifyLocal(text) { // Suspilne / Gebietsverwaltung: Folgen von Angriffen
  if (AID_RE.test(text)) return null;
  if (NOT_RE.test(text) || /Повітряних сил/.test(text) || text.length > 700) return null;
  const city = CITY_RE.test(text);
  if (BOOM_RE.test(text)) return city ? "boom" : null;
  if (!HIT_RE.test(text) || !OBL_RE.test(text) || !ATTACK_RE.test(text)) return null; // z. B. Hausbrand ohne Angriff
  if (/аварі|планов|графік/i.test(text) && !/атак|удар|обстріл/i.test(text)) return null;
  if (/ППО знешкодила|по Україні|локаціях/i.test(text)) return null; // landesweite Bilanz, nicht die Oblast
  const hurt = HURT_RE.test(text) && !NOHURT_RE.test(text);
  return city ? (hurt ? "cityHurt" : "cityHit") : hurt ? (KILLED_RE.test(text) ? "killed" : "hurt") : "hit";
}
function nightSummary(text) { // Morgenbilanz der Luftwaffe: Drohnen und Raketen landesweit
  if (!/ЗБИТО|ПОДАВЛЕНО/.test(text) || !/У ніч|Упродовж|Протягом|Уранці|Вранці|Вдень|Увечері/.test(text)) return null;
  const head = text.split(/Повітряний напад|За попередніми/)[0];
  let d = +((head.match(/(\d+)\s+ударн\S* БпЛА/) || [])[1] || 0);
  if (!d && /понад сто ударн/i.test(head)) d = 100;
  let m = 0;
  const word = { одн: 1, дв: 2, тр: 3, чотир: 4 };
  for (const x of head.matchAll(/(\d+|одн\S+|дв\S+|тр\S+|чотир\S+|п.ят\S+)\s+(балістичн|крилат|керован|протикораб|зенітн)\S*\s+(\S+\s+)?ракет/g))
    m += isNaN(+x[1]) ? word[Object.keys(word).find((k) => x[1].startsWith(k))] || 5 : +x[1];
  for (const x of head.matchAll(/(\d+)\s+ракет\S*\s+(Іскандер|Калібр|Х-|Циркон|Кинджал|KN)/g)) m += +x[1]; // „4 ракет Іскандер-М“
  return { d, m };
}
async function tgPage(name, before) {
  const h = await fetchText("https://t.me/s/" + name + (before ? "?before=" + before : ""));
  const out = [];
  for (const p of h.split('<div class="tgme_widget_message_wrap').slice(1)) {
    const id = +((p.match(/data-post="[^"/]+\/(\d+)"/) || [])[1] || 0);
    const at = (p.match(/<time datetime="([^"]+)"/) || [])[1];
    const m = p.match(/<div class="tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/);
    if (!id || !at || !m) continue;
    const text = unescapeHtml(m[1].replace(/<br\s*\/?>/gi, "\n").replace(/<i class="emoji"[^>]*>|<\/i>/g, "").replace(/<[^>]+>/g, "")).replace(/\n{3,}/g, "\n\n").trim();
    if (text) out.push({ id, at: Date.parse(at), text });
  }
  return out;
}
const kyivDay = (t) => new Date(t).toLocaleString("sv-SE", { timeZone: "Europe/Kyiv" }).slice(0, 10);
function takePost(st, kind, p) {
  if (kind === "airforce") {
    for (const c of classifyAir(p.text)) st.ev.push([p.at, c]);
    const n = nightSummary(p.text);
    if (n && (n.d || n.m)) st.nights[kyivDay(p.at)] = [Math.max(n.d, (st.nights[kyivDay(p.at)] || [0])[0]), Math.max(n.m, (st.nights[kyivDay(p.at)] || [0, 0])[1])];
    return;
  }
  if (kind === "monitor" && monAirborne(p.text) && !st.ev.some(([t, k]) => k === "strat" && Math.abs(t - p.at) < 60000)) st.ev.push([p.at, "strat"]);
  const c = kind === "monitor" ? classifyMonitor(p.text) : classifyLocal(p.text);
  if (!c) return;
  if (kind === "monitor" && !(st.fcx || []).some((f) => f.t === p.at)) { // Belege für den Ausblick (mit Text)
    st.fcx = (st.fcx || []).concat({ t: p.at, c, x: p.text.replace(/\s+/g, " ").slice(0, 1500) }).filter((f) => f.t > Date.now() - 4 * DAY).slice(-12);
  }
  // Dieselbe Nachricht wird oft mehrmals gepostet; mehrere Explosionen kurz hintereinander zählen einmal
  const key = p.text.replace(/\s+/g, " ").slice(0, 60), nkey = "n:" + normText(p.text).slice(0, 80);
  if (st.keys.some(([k, t]) => (k === key || k === nkey) && Math.abs(p.at - t) < 2 * DAY)) return;
  // Rückblick („Учора росіяни атакували Чернігів …“): kein neuer Treffer. Meldet er Verletzte,
  // wird der Treffer von gestern (bis 36 Std. zurück) zu „mit Verletzten“, zum damaligen Zeitpunkt.
  if ((c === "cityHit" || c === "cityHurt") && (RETRO_RE.test(p.text) || RETRO2_RE.test(p.text) || retroDate(p.text, p.at))) {
    st.keys.push([key, p.at], [nkey, p.at]);
    if (c === "cityHurt") { const e = st.ev.filter(([t, k]) => (k === "cityHit" || k === "cityHurt") && t < p.at - 3600e3 && t > p.at - 36 * 3600e3).pop(); if (e) e[1] = "cityHurt"; }
    return;
  }
  // Treffer in der Stadt: dieselbe Meldung (auch leicht verändert, z. B. erneut gepostet) zählt in 12 Std. nur einmal
  if ((c === "cityHit" || c === "cityHurt") && (st.city || []).some((x) => (x.k === "impact" || x.k === "boom") && p.at - x.t > 60e3 && p.at - x.t < 12 * 3600e3 && sameText(x.x, p.text))) return;
  st.keys.push([key, p.at], [nkey, p.at]);
  if (c === "boom" && st.ev.some(([t, x]) => x === "boom" && Math.abs(p.at - t) < 15 * 60000)) return;
  st.ev.push([p.at, c]);
}
const THREAT_BACK = KEEP_DAYS * DAY;
// Lagebericht zum Strom („знеструмлені через пошкодження внаслідок атак“) ohne neuen Treffer = kein Einschlag
const PWRSTAT_RE = /електропостачан|знеструмлен|відновлен\S* (живлен|електро)|енергосистем|енергетичн\S* (компан|інфраструктур)|графік\S* відключ/i;
const STRIKE_NOW_RE = /вибух|влучанн|прил[еі]т|уламк|падіння|пожеж|загин|поранен|постражд/i;
const RETRO_RE = /(^|[\s«"(])(учора|вчора|минулої доби|за минулу добу|напередодні|протягом (минулої )?доби|за добу)(?![а-яіїєґ])/i;
const RETRO_DATE_RE = /атак\S*[^.]{0,40}? (\d{1,2}) (січня|лютого|березня|квітня|травня|червня|липня|серпня|вересня|жовтня|листопада|грудня)/i;
// „Загибла внаслідок атаки на Чернігів 9 грудня“ = Rückblick, wenn das Datum nicht der Tag des Posts (Kyjiw) ist
function retroDate(text, at) {
  const m = RETRO_DATE_RE.exec(text || ""); if (!m) return false;
  const d = +new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Kyiv", day: "numeric" }).format(new Date(at || Date.now()));
  return +m[1] !== d;
}
const RETRO2_RE = /учорашн|вчорашн|ліквідац\S* наслідків|завершен\S* (пошуков|аварійн)|законсерв|переведуть до інших/i; // „наслідки учорашніх атак“ = Rückblick
async function updateThreat(env, force) {
  const st = (await kv(env).get("threat3", "json")) || { ev: [], keys: [], nights: {}, last: {}, back: {}, done: {} };
  const chans = [...TG_CHANNELS, [MONITOR, "monitor"]];
  const backfilling = chans.some(([, k]) => !st.done[k]);
  // akute Luftlage jede Minute (Luftwaffe + Beobachter, nur die neueste Seite)
  let changed = await airScan(st);
  if (!force && !backfilling && new Date().getUTCMinutes() % 5 !== 0) {
    if (changed) await kv(env).put("threat3", JSON.stringify(st));
    return st;
  }
  changed = true;
  for (const [name, kind] of chans) {
    try {
      // neue Meldungen seit dem letzten Lauf (bei vielen Meldungen mehrere Seiten zurück)
      let page = await tgPage(name), pages = 1;
      const fresh = [];
      const last = st.last[kind] || 0;
      while (page.length) {
        fresh.push(...page.filter((p) => p.id > last));
        const min = Math.min(...page.map((p) => p.id));
        if (!last || min <= last + 1 || pages >= 4) break;
        page = await tgPage(name, min); pages++;
      }
      if (kind === "monitor") {
        for (const p of page.concat(fresh)) {
          if (p.id <= last && Date.now() - p.at < 3 * 3600e3 && monAirborne(p.text) && !st.ev.some(([t, k]) => k === "strat" && Math.abs(t - p.at) < 60000)) { st.ev.push([p.at, "strat"]); changed = true; }
        }
      }
      if (kind === "airforce") for (const p of fresh) if (Date.now() - p.at < 6 * 3600e3) takeDest(st, p);
      if (kind === "suspilne" || kind === "oda") for (const p of fresh) takeCity(st, kind, p);
      if (fresh.length) {
        for (const p of fresh) takePost(st, kind, p);
        st.last[kind] = Math.max(last, ...fresh.map((p) => p.id));
        if (!st.back[kind]) st.back[kind] = Math.min(...fresh.map((p) => p.id));
        changed = true;
      }
      // rückwirkend auffüllen, ein paar Seiten pro Lauf
      for (let i = 0; i < 3 && !st.done[kind] && st.back[kind]; i++) {
        const old = await tgPage(name, st.back[kind]);
        if (!old.length) { st.done[kind] = true; break; }
        for (const p of old) takePost(st, kind, p);
        st.back[kind] = Math.min(...old.map((p) => p.id));
        if (Math.min(...old.map((p) => p.at)) < Date.now() - (kind === "monitor" ? 4 * DAY : THREAT_BACK)) st.done[kind] = true;
        changed = true;
      }
    } catch (e) {}
  }
  // erster Lauf: Stadt-Meldungen der letzten Stunden nachlesen
  if (!st.cityInit) {
    for (const [name, src] of [["suspilnechernihiv", "suspilne"], ["chernigivskaODA", "oda"], ["kpszsu", "af"], [MONITOR, "mon"]]) {
      try {
        let page = await tgPage(name);
        for (let i = 0; i < (src === "af" ? 4 : 2) && page.length; i++) {
          for (const p of page) takeCity(st, src, p);
          page = await tgPage(name, Math.min(...page.map((p) => p.id)));
        }
      } catch (e) {}
    }
    st.cityInit = true;
  }
  // „Daten aktuell“ nur, wenn mindestens die Luftwaffe gerade gelesen werden konnte (sonst zeigt die Seite nach 12 Min. eine Warnung)
  if (st.okAt && st.okAt.af && Date.now() - st.okAt.af < 3 * 60e3) st.at = Date.now();
  // Stadtrat und Stromversorger (alle 5 Min.)
  for (const [name, src] of CITY_CHANNELS) {
    try { for (const p of await tgPage(name)) takeCity(st, src, p); } catch (e) {}
  }
  // einmalig: Belege für den Ausblick (Texte der Beobachter) der letzten Tage nachlesen
  if (st.fcxInit !== 2) { // 2: Texte bis 1500 Zeichen (der Kernsatz steht oft am Ende)
    st.fcx = [];
    try {
      let page = await tgPage(MONITOR);
      for (let i = 0; i < 12 && page.length; i++) {
        for (const p of page) {
          const c = Date.now() - p.at < 4 * DAY && classifyMonitor(p.text);
          if (c && !(st.fcx || []).some((f) => f.t === p.at)) st.fcx = (st.fcx || []).concat({ t: p.at, c, x: p.text.replace(/\s+/g, " ").slice(0, 1500) });
        }
        if (Math.min(...page.map((p) => p.at)) < Date.now() - 4 * DAY) break;
        page = await tgPage(MONITOR, Math.min(...page.map((p) => p.id)));
      }
      st.fcx = (st.fcx || []).sort((a, b) => a.t - b.t).slice(-12);
      st.fcxInit = 2;
    } catch (e) {}
  }
  // einmalig: Bilanzen der letzten Seiten neu lesen (Tagesangriffe „Уранці …“ wurden vorher nicht erfasst)
  if (!st.sumFix) {
    try {
      let page = await tgPage("kpszsu");
      for (let i = 0; i < 8 && page.length; i++) {
        for (const p of page) { const n = nightSummary(p.text); if (n && (n.d || n.m)) st.nights[kyivDay(p.at)] = [Math.max(n.d, (st.nights[kyivDay(p.at)] || [0])[0]), Math.max(n.m, (st.nights[kyivDay(p.at)] || [0, 0])[1])]; }
        page = await tgPage("kpszsu", Math.min(...page.map((p) => p.id)));
      }
      st.sumFix = true;
    } catch (e) {}
  }
  // einmalige Korrektur: „кабельної“ wurde vor dem Fix als КАБ gelesen (Suspilne 1.12.2026, 08:49 Kyjiw) → kein Einschlag
  if (!st.fixKab) {
    st.ev = st.ev.filter(([t, k]) => !(k === "cityHit" && Math.abs(t - Date.parse("2026-12-01T06:49:03Z")) < 5 * 60e3));
    st.fixKab = true;
  }
  // einmalige Korrektur: Suspilne 3.12.2026, 16:15 Kyjiw „виділили грошову допомогу … пошкоджених атаками“ war kein Einschlag
  if (!st.fixAid) {
    st.ev = st.ev.filter(([t, k]) => !(k === "cityHit" && Math.abs(t - Date.parse("2026-12-03T14:15:21Z")) < 5 * 60e3));
    st.city = (st.city || []).map((c) => (c.k === "impact" && AID_RE.test(c.x) ? { ...c, k: "info" } : c));
    st.fixAid = true; changed = true;
  }
  if (!st.fixAid2) { // 17.12. Suspilne „відшкодовуватимуть витрати … вікон“ (Hilfe, kein Treffer); 18.12. Tu-95 „Переліт на Якутію“ (kein Angriff)
    const T0 = Date.parse("2026-12-17T12:35:00Z");
    st.ev = st.ev.filter(([t, k]) => !((k === "cityHit" || k === "cityHurt") && Math.abs(t - T0) < 2 * 60e3));
    st.city = (st.city || []).map((c) => (c.k === "impact" && AID_RE.test(c.x) ? { ...c, k: "info" } : c));
    st.air = (st.air || []).filter((a) => !/Якут|переліт/i.test(a.x || ""));
    st.fixAid2 = true; changed = true;
  }
  if (!st.fixRetro4) { // Suspilne 11.12. 09:13: Nachruf zur Attacke vom 9.12., kein neuer Treffer
    const T0 = Date.parse("2026-12-11T09:13:02Z");
    st.ev = st.ev.filter(([t, k]) => !((k === "cityHit" || k === "cityHurt") && Math.abs(t - T0) < 90e3));
    st.city = (st.city || []).map((c) => (c.k === "impact" && Math.abs(c.t - T0) < 90e3 && retroDate(c.x, c.t) ? { ...c, k: "info" } : c));
    st.fixRetro4 = true; changed = true;
  }
  if (!st.fixRetro3) { // Suspilne 10.12. 08:30 („пошукові роботи завершені“) und 14:40 („ТЕЦ законсервувати“) waren keine neuen Treffer
    for (const T0 of [Date.parse("2026-12-10T08:30:00Z"), Date.parse("2026-12-10T14:40:00Z")]) {
      st.ev = st.ev.filter(([t, k]) => !((k === "cityHit" || k === "cityHurt") && Math.abs(t - T0) < 90e3));
      st.city = (st.city || []).map((c) => (c.k === "impact" && Math.abs(c.t - T0) < 90e3 && RETRO2_RE.test(c.x) ? { ...c, k: "info" } : c));
    }
    st.fixRetro3 = true; changed = true;
  }
  if (!st.fixRetro2) { // Stadtrat 10.12. 04:16 UTC „ліквідація наслідків учорашніх атак“ war kein neuer Treffer
    const T0 = Date.parse("2026-12-10T04:16:41Z");
    st.ev = st.ev.filter(([t, k]) => !((k === "cityHit" || k === "cityHurt") && Math.abs(t - T0) < 2 * 60e3));
    st.city = (st.city || []).map((c) => (c.k === "impact" && Math.abs(c.t - T0) < 2 * 60e3 ? { ...c, k: "info" } : c));
    st.fixRetro2 = true; changed = true;
  }
  if (!st.fixPwr) { // Stadtrat 8.12. 12:59 UTC: Lagebericht Stromausfall wurde als Einschlag gezählt
    const T0 = Date.parse("2026-12-08T12:59:19Z");
    st.ev = st.ev.filter(([t, k]) => !((k === "cityHit" || k === "cityHurt") && Math.abs(t - T0) < 2 * 60e3));
    st.city = (st.city || []).map((c) => (c.k === "impact" && PWRSTAT_RE.test(c.x) && !STRIKE_NOW_RE.test(c.x) ? { ...c, k: "info" } : c));
    st.fixPwr = true; changed = true;
  }
  if (!st.fixRetro) { // Rückblick der Gebietsverwaltung 6.12. 07:01 UTC wurde als neuer Treffer gezählt
    const T0 = Date.parse("2026-12-06T07:01:29Z");
    if (st.ev.some(([t, k]) => k === "cityHurt" && Math.abs(t - T0) < 2 * 60e3)) {
      st.ev = st.ev.filter(([t, k]) => !((k === "cityHit" || k === "cityHurt") && Math.abs(t - T0) < 2 * 60e3));
      const e = st.ev.filter(([t, k]) => k === "cityHit" && t < T0 && t > T0 - 36 * 3600e3).pop(); if (e) e[1] = "cityHurt";
    }
    st.city = (st.city || []).map((c) => (c.src === "oda" && Math.abs(c.t - T0) < 2 * 60e3 && c.k === "impact" ? { ...c, k: "info" } : c));
    st.fixRetro = true; changed = true;
  }
  if (!st.fixRepost) { // Suspilne hat die Meldung zum Nova-Poschta-Terminal um 16:31 UTC erneut gepostet (5.12.)
    st.ev = st.ev.filter(([t, k]) => !((k === "cityHit" || k === "cityHurt") && Math.abs(t - Date.parse("2026-12-05T16:31:21Z")) < 2 * 60e3));
    st.fixRepost = true; changed = true;
  }
  if (!st.fixHurt) { // „keine Informationen über Verletzte“ wurde als Verletzte gezählt (5.12.)
    const wrong = (st.city || []).filter((c) => c.h && NOHURT_RE.test(c.x || "")).map((c) => c.t);
    st.city = (st.city || []).map((c) => (c.h && NOHURT_RE.test(c.x || "") ? { ...c, h: 0 } : c));
    st.ev = st.ev.map(([t, k, ...r]) => (k === "cityHurt" && wrong.some((w) => Math.abs(w - t) < 5 * 60e3) ? [t, "cityHit", ...r] : [t, k, ...r]));
    st.fixHurt = true; changed = true;
  }
  const keep = Date.now() - KEEP_DAYS * DAY;
  st.ev = st.ev.filter(([t]) => t > keep).sort((a, b) => a[0] - b[0]);
  st.keys = st.keys.filter(([, t]) => t > Date.now() - 2 * DAY);
  for (const d of Object.keys(st.nights)) if (d < kyivDay(keep)) delete st.nights[d];
  if (changed) await kv(env).put("threat3", JSON.stringify(st));
  return st;
}


// ---------- Lagebild Stadt Tschernihiw ----------
// Alle Meldungen, die die Stadt selbst betreffen: Ziel Stadt (Luftwaffe/Beobachter), Explosionen und Einschläge
// (Suspilne/Gebietsverwaltung), Strom (Чернігівобленерго), Hinweise der Stadt (Stadtrat). 24 Std., mit Text.
const CITY_CHANNELS = [["chernihivrada", "rada"], ["chernigivoblenergo", "energo"]];
const POWER_RE = /знеструм|відключен|ГПВ|графік\S* (погодинн|відключ)|електропостач|світл[оа]? (немає|відсутн|повернул)/i;
const CITY_INFO_RE = /укритт|тривог|атак|пошкодж|сирен|ліквідац|наслідк|незламн|водопостач|тепло|опален|евакуац|зупинк\S* транспорт|тролейбус|автобус\S* не/i;
function cityItems(text, src) {
  const out = [];
  if (src === "energo") {
    if (POWER_RE.test(text) && (CITY_RE.test(text) || /ГПВ|графік|черг/i.test(text))) out.push({ k: "power", x: text });
    return out;
  }
  if (src === "rada") {
    // Angriff mit Schäden in der Stadt (z. B. „Внаслідок ворожої атаки пошкоджено об’єкт енергетики“) = Einschlag
    if (HIT_RE.test(text) && ATTACK_RE.test(text) && !NOT_RE.test(text)) out.push({ k: "impact", h: HURT_RE.test(text) && !NOHURT_RE.test(text) ? 1 : 0, x: text });
    else if (POWER_RE.test(text)) out.push({ k: "power", x: text });
    else if (CITY_INFO_RE.test(text)) out.push({ k: "info", x: text });
    return out;
  }
  if (src === "af" || src === "mon") { // Flugbewegungen: nur die Zeilen mit der Stadt
    if (/ЗБИТО|ПОДАВЛЕНО/.test(text)) return out;
    for (const l of text.split(/\n+/)) {
      // nur echte Bewegungsangaben zur Stadt („на/повз/курсом на Чернігів“), keine Erwähnungen in Texten
      if (l.length > 200 || KAB_RE.test(l) || !/(на|повз|напрямку|курсом на|над|районі|біля|до|через)\s+(м\.\s*)?Черніг(ів|ова|ові|овом)(?![а-яіїєґʼ'])/i.test(l)) continue;
      const missile = /ракет|Калібр|крилат|балісти|швидкісн|Бандерол|Іскандер/i.test(l);
      if (missile || /БпЛА|дрон|Шахед|Гербер|Герань|безпілот/i.test(l)) out.push({ k: "toward", m: missile ? 1 : 0, x: l });
    }
    return out;
  }
  // Suspilne / Gebietsverwaltung
  if (!CITY_RE.test(text) || /Повітряних сил/.test(text)) return out;
  const c = classifyLocal(text);
  if (c === "boom") out.push({ k: "boom", x: text });
  else if (c === "cityHit" || c === "cityHurt") out.push({ k: "impact", h: c === "cityHurt" ? 1 : 0, x: text });
  else if (POWER_RE.test(text) && !NOT_RE.test(text)) out.push({ k: "power", x: text });
  return out;
}
function takeCity(st, src, p) {
  st.city = st.city || [];
  if (Date.now() - p.at > DAY) return false;
  const its = cityItems(p.text, src).map((it) => ((RETRO_RE.test(p.text) || RETRO2_RE.test(p.text) || retroDate(p.text, p.at) || AID_RE.test(p.text) || (PWRSTAT_RE.test(p.text) && !STRIKE_NOW_RE.test(p.text))) && (it.k === "impact" || it.k === "boom") ? { ...it, k: "info" } : it)); // Rückblick = kein neuer Treffer
  const old = st.city.find((c) => c.id === src + p.id);
  if (old) { // schon erfasst; nur neu einordnen, wenn die Erkennung inzwischen „Einschlag“ statt „Strom“ ergibt
    if (!((old.k === "power" || old.k === "info") && its[0] && its[0].k === "impact")) return false;
    st.city = st.city.filter((c) => c.id !== src + p.id);
  }
  // Einschläge laut Stadtrat zählen auch für die Gefahrenstufe
  if (src === "rada") for (const it of its) if (it.k === "impact" && !st.ev.some(([t, k]) => (k === "cityHit" || k === "cityHurt") && Math.abs(t - p.at) < 30 * 60e3)) st.ev.push([p.at, it.h ? "cityHurt" : "cityHit"]);
  its.forEach((it, i) => st.city.push({ id: src + p.id + (i ? "_" + i : ""), t: p.at, src, k: it.k, m: it.m || 0, h: it.h || 0, x: it.x.replace(/\s+/g, " ").slice(0, 500) }));
  if (!its.length) return false;
  st.city = st.city.filter((c) => c.t > Date.now() - DAY).sort((a, b) => a.t - b.t).slice(-80);
  return true;
}
const normText = (s) => s.toLowerCase().replace(/[^а-яіїєґa-z0-9]+/g, "");
function sameText(a, b) { const x = normText(a), y = normText(b); return x.includes(y.slice(0, 40)) || y.includes(x.slice(0, 40)); }
function assessCity(st) {
  const C = ((st && st.city) || []).filter((c) => c.t > Date.now() - DAY);
  const iso = (c) => c && { at: new Date(c.t).toISOString(), src: c.src, k: c.k, m: c.m, h: c.h, x: c.x };
  const toward6 = C.filter((c) => c.k === "toward" && c.t > Date.now() - 6 * 3600e3);
  const impacts = C.filter((c) => c.k === "boom" || c.k === "impact");
  const power = C.filter((c) => c.k === "power");
  return {
    toward6: toward6.length, towardMissiles6: toward6.filter((c) => c.m).length, lastToward: iso(toward6[toward6.length - 1]),
    impacts24: impacts.length, hurt24: impacts.filter((c) => c.h).length, lastImpact: iso(impacts[impacts.length - 1]),
    power: iso(power[power.length - 1]),
    // Zeitleiste: alles außer oblastweiten Strom-Fahrplänen; gleiche Texte (Stadtrat/Versorger/Suspilne) nur einmal
    items: C.filter((c) => c.k !== "power" || CITY_RE.test(c.x) || c === power[power.length - 1])
      .filter((c, i, A) => !A.slice(0, i).some((d) => sameText(c.x, d.x))) // erste Meldung behalten (spätere = erneut gepostet)
      .slice(-12).reverse().map(iso),
  };
}

// ---------- Akute Luftlage: Phasen eines Raketenangriffs (jede Minute) ----------
// Quellen: Luftwaffe (offiziell) und єРадар (inoffiziell, meldet Bomber oft früher).
// Phasen: bombers (Bomber in der Luft) → launched (Raketen gestartet / unterwegs)
//         → ballisticNorth (ballistische Bedrohung aus Brjansk/Kursk/Norden) → missilesNorth (Raketen über der Oblast Tschernihiw)
const KAB_RE = /КАБ(?:и|ів|ами|ам|ом)?(?![а-яіїєґА-ЯІЇЄҐ])|авіабомб|керованих авіаційних/i;
const AIR_SKIP_RE = /ЗБИТО|ПОДАВЛЕНО|\d{1,2} (листопада|грудня|січня|лютого) \d{4} року|поки що ₚосія|так звана ₚосія/i;
const AIR_NORTH_RE = /Брянськ|Курськ|півн|Чернігів|Чернігов/i;
const AIR_LAUNCH_DONE_RE = /(відмічено|здійснено|зафіксовано|ймовірно здійснено)\s+(\S+\s+){0,3}пуск|(?<!можливі |Можливі |очікуємо |Очікуємо |очікуємо на )пуски\s+(\S+\s+){0,2}(крилат|ракет)|хвил\S* пусків/i;
const MISSILE_WORD_RE = /ракет|Калібр|крилат|балісти|Х-101|Х-555|Кинджал|Циркон|Іскандер|швидкісн/i;
function airLine(l) { // eine Zeile → Phase oder null
  if (KAB_RE.test(l)) return null; // Gleitbomben (Front), andere Zeilen derselben Meldung zählen weiter
  if (/(МіГ-31К|Міг-31К)/i.test(l) && /зліт|в повітрі/i.test(l)) return "ballistic";
  if (/Загроза (застосування )?балісти|балістичн\S* ракет|Балістика|Вихід балістики|швидкісн\S* ціл/i.test(l))
    return OBL_RE.test(l) ? "missilesNorth" : AIR_NORTH_RE.test(l) ? "ballisticNorth" : "ballistic";
  const drones = /БпЛА|Shahed|Шахед|Герань|Гербер|груп/i.test(l) && !/ракет|Калібр|крилат|балісти/i.test(l);
  if (drones) return null; // Drohnenstarts, keine Raketen
  // Marschflugkörper-Welle (Start oder unterwegs) betrifft das ganze Land
  if (AIR_LAUNCH_DONE_RE.test(l) || /крилат\S* ракет|Калібр|Х-101|Х-555/i.test(l)) return OBL_RE.test(l) ? "missilesNorth" : "launched";
  // einzelne Rakete: nur relevant, wenn im Norden/über der Oblast
  if (/(^|[^а-яіїєґА-ЯІЇЄҐ])Ракет[аи]? (на|з|в|у|над|через|повз)\s/i.test(l)) return OBL_RE.test(l) ? "missilesNorth" : "ballistic";
  return null;
}
const LINE_RANK = { ballistic: 0, launched: 1, ballisticNorth: 2, missilesNorth: 3 };
function airItem(text, src) {
  if (AIR_SKIP_RE.test(text) || text.length > (src === "mon" ? 320 : 600)) return null; // lange Beobachter-Texte = Analysen
  if (/Відбій загрози|відбій ракетної/i.test(text)) return { ph: "end" };
  if (src === "mon" && /^\W*Кот(и|ики)[\s,!.]|модифікац|характеристик/i.test(text)) return null;
  if (MON_PREP_RE.test(text) && !/зараз|в повітрі|виліт/i.test(text)) return null; // Ankündigungen, keine laufende Lage
  if (/переліт|перебазув|тренуван|навчальн/i.test(text) && !AIR_LAUNCH_DONE_RE.test(text) && !/бойов/i.test(text)) return null; // Überführung/Training (18.12.: „Переліт на Якутію“), kein Angriff
  if (monAirborne(text) && !AIR_LAUNCH_DONE_RE.test(text)) return /Ту-95|Ту-160/i.test(text) ? { ph: "bombers" } : { ph: "ballistic" }; // Tu-22M3/MiG-31K allein: nur Hinweis
  if (/передислокац|споряджен|виведено .{0,40}носі/i.test(text)) return null; // Vorbereitung → Ausblick, kein laufender Angriff
  if (!MISSILE_WORD_RE.test(text)) return null; // z. B. Drohnenstarts („Відмічено пуски: Орел — 4 групи“)
  if (/Кримськ\S* міст|пабліки|по (території )?(рф|ₚосі)|НПЗ|нафтобаз/i.test(text)) return null; // ukrainische Angriffe auf Russland
  let best = null;
  for (const l of text.split(/\n+/)) {
    const ph = airLine(l);
    if (ph && (best === null || LINE_RANK[ph] > LINE_RANK[best])) best = ph;
  }
  return best ? { ph: best } : null;
}
async function airScan(st) {
  st.air = (st.air || []).filter((a) => a.t > Date.now() - 6 * 3600e3);
  let changed = false;
  for (const [name, src] of [["kpszsu", "af"], [MONITOR, "mon"]]) {
    try {
      let page = await tgPage(name);
      if (src === "af") {
        // beim ersten Lauf 6 Std. nachlesen, danach reicht die neueste Seite (jede Minute)
        if (!st.destInit && page.length) {
          let before = Math.min(...page.map((p) => p.id));
          for (let i = 0; i < 6; i++) {
            const old = await tgPage(name, before);
            if (!old.length) break;
            page = page.concat(old);
            before = Math.min(...old.map((p) => p.id));
            if (Math.min(...old.map((p) => p.at)) < Date.now() - 6 * 3600e3) break;
          }
          st.destInit = true; changed = true;
        }
        st.dest = (st.dest || []).filter((d) => d.t > Date.now() - 6 * 3600e3);
        // nur im Speicher ergänzen; gespeichert wird mit dem 5-Minuten-Lauf (Schreiblimit von Cloudflare)
        for (const p of page) if (Date.now() - p.at < 6 * 3600e3) takeDest(st, p);
      }
      for (const p of page) if (takeCity(st, src, p)) changed = true;
      for (const p of page) {
        if (Date.now() - p.at > 6 * 3600e3) continue;
        let it = airItem(p.text, src);
        // für die Lage-Updates auch sonstige Meldungen der Luftwaffe zur Oblast Tschernihiw (z. B. Drohnen)
        if (!it && src === "af" && OBL_RE.test(p.text) && !AIR_SKIP_RE.test(p.text)) it = { ph: "local" };
        if (!it || st.air.some((a) => a.id === src + p.id)) continue;
        st.air.push({ id: src + p.id, t: p.at, s: Date.now(), src, ph: it.ph, x: p.text.replace(/\s+/g, " ").slice(0, 160) });
        changed = true;
      }
      st.okAt = st.okAt || {};
      st.okAt[src] = Date.now();
    } catch (e) {}
  }
  st.air.sort((a, b) => a.t - b.t);
  return changed;
}

// ---------- Wohin die Angriffe gehen: Ziele aus den Meldungen der Luftwaffe (letzte 6 Std.) ----------
const DEST_RE = {
  kyiv: /на Київ(?![щс])|Київ з |над Києвом|столиц/,
  kyivObl: /Київщин|Бровар|Бориспіл|Біла Церкв|Вишгород|Обухів|Фастів|Яготин|Згурів/,
  chernihiv: /Чернігів|Чернігов|Ніжин|Прилук|Корюків|Козел|Остер|Мен[уиа]\b|Ічн|Бахмач|Сновськ|Олишів|Березн|Носів/,
  sumy: /Сумщин|Суми|Шостк|Конотоп|Ромн/,
  kharkiv: /Харків/,
  poltava: /Полтав|Кременчук|Пирятин|Лубн|Миргород/,
  cherkasy: /Черкас|Черкащин|Сміл|Умань|Золотонош/,
  dnipro: /Дніпр|Павлоград|Кривий Ріг|Криворіж|Кам.янськ|Нікопол/,
  zaporizhzhia: /Запоріж/,
  kirovohrad: /Кропивницьк|Кіровоградщин|Олександрі/,
  zhytomyr: /Житомир|Коростен|Коростиш|Малин|Олевськ|Звягел|Бердичів/,
  vinnytsia: /Вінниц|Вінниччин|Козятин|Ладижин/,
  west: /Рівн|Волин|Луцьк|Львів|Тернопіл|Франків|Бурштин|Хмельницьк|Чернівц|Закарпат/,
  south: /Одес|Миколаїв|Херсон|Ізмаїл/,
};
function destOf(line) { return Object.keys(DEST_RE).filter((k) => DEST_RE[k].test(line)); }
function takeDest(st, p) {
  if (/ЗБИТО|ПОДАВЛЕНО/i.test(p.text)) return false;
  st.dest = st.dest || [];
  if (st.dest.some((d) => d.id === p.id)) return false;
  const out = [];
  for (const l of p.text.split(/\n+/)) {
    if (KAB_RE.test(l)) continue;
    const missile = /ракет|Калібр|крилат|балісти|швидкісн|Х-\d|Кинджал|Бандерол/i.test(l);
    if (!missile && !/БпЛА|Шахед|Shahed|дрон|Гербер/i.test(l)) continue;
    const r = destOf(l);
    if (r.length) out.push([missile ? 1 : 0, r]);
  }
  st.dest.push({ id: p.id, t: p.at, l: out });
  return true;
}
function assessDest(st) {
  const from = Date.now() - 6 * 3600e3, drones = {}, missiles = {};
  for (const d of (st && st.dest) || []) {
    if (d.t < from) continue;
    for (const [m, r] of d.l) for (const k of r) { const o = m ? missiles : drones; o[k] = (o[k] || 0) + 1; }
  }
  return { hours: 6, drones, missiles };
}
const AIR_RANK = { bombers: 1, launched: 2, launchedFar: 2, ballisticNorth: 3, missilesNorth: 4 };
const AIR_WINDOW = { bombers: 4 * 3600e3, launched: 3 * 3600e3, ballisticNorth: 30 * 60e3, missilesNorth: 45 * 60e3 };
function assessAir(st) {
  const now = Date.now(), A = (st && st.air) || [];
  // Entwarnung der Luftwaffe beendet die ballistische Bedrohung
  const lastEnd = Math.max(0, ...A.filter((a) => a.ph === "end").map((a) => a.t));
  let phase = null;
  for (const ph of ["missilesNorth", "ballisticNorth", "launched", "bombers"]) {
    const hits = A.filter((a) => a.ph === ph && now - a.t < AIR_WINDOW[ph] && (ph !== "ballisticNorth" || a.t > lastEnd));
    if (hits.length) { phase = ph; break; }
  }
  if (!phase) return null;
  // Beginn der Episode: erste Meldung dieser oder einer niedrigeren Phase in den letzten 6 Std.
  const rel = A.filter((a) => AIR_RANK[a.ph]);
  const since = rel.length ? rel[0].t : now;
  const items = A.filter((a, i) => (AIR_RANK[a.ph] || a.ph === "ballistic") && !A.slice(i + 1).some((b) => b.x === a.x)).slice(-6).reverse()
    .map((a) => ({ at: new Date(a.t).toISOString(), src: a.src, ph: a.ph, x: a.x }));
  // Raketenstarts: zuerst Stufe 5. Erst wenn alle Meldungen der letzten 30 Min. ein Ziel nennen und keins davon
  // bei uns liegt (Tschernihiw, Norden, Kiew), Stufe 4 mit Vorbehalt („launchedFar“). Neue Meldung ohne Ziel → wieder 5.
  if (phase === "launched") {
    const ev = A.filter((a) => a.ph === "launched" || a.ph === "ballistic");
    let recent = ev.filter((a) => now - a.t < 30 * 60e3);
    if (!recent.length) recent = ev.slice(-1); // seit 30 Min. nichts Neues: die letzte Meldung zählt
    if (recent.length && recent.every((a) => AIM_RE.test(a.x || "")) && !recent.some((a) => NEAR_RE.test(a.x || ""))) phase = "launchedFar";
  }
  const level = phase === "ballisticNorth" || phase === "launchedFar" ? 4 : 5;
  return { phase, rank: AIR_RANK[phase], level, since: new Date(since).toISOString(), items };
}
// Meldung nennt ein Ziel/eine Richtung („на Канів“, „у напрямку Тальне“, „на Черкащину“)
const AIM_RE = /(^|\s)(на|у напрямку|в напрямку|напрямок|курсом на|в бік|у бік|повз)\s+[А-ЯІЇЄҐ]/;
const NEAR_RE = /Чернігів|Чернігов|Ніжин|Бровар|Остер|Київ|Києв|Брянськ|Курськ|півн/i;
// Stufe 5: alle 2 Min. Lage-Update mit neuen Meldungen, ohne Neues alle 10 Min. „unverändert“
// Ohne eigenen Speicher (Schreiblimit): Takt aus der Uhrzeit. In jeder geraden Minute gehen die Meldungen raus,
// die in den 2 Minuten davor erkannt wurden; ohne Neues alle 10 Minuten „unverändert“.
async function airDigest(env, st, air) {
  if (!air || air.level < 5) return;
  const T0 = Math.floor(Date.now() / 60000) * 60000, min = T0 / 60000;
  if (min % 2 !== 0) return;
  const fresh = (st.air || []).filter((a) => (a.s || a.t) >= T0 - 120000 && (a.s || a.t) < T0 && a.ph !== "end")
    .filter((a, i, A) => !A.slice(i + 1).some((b) => b.x === a.x)).slice(-6);
  if (!fresh.length && min % 10 !== 0) return;
  await tgBroadcast(env, (T) => [
    `${T.upd} ${kyivTime(new Date(T0).toISOString())} ${T.tzShort} – ${T.airShort[air.phase]}`,
    ...(fresh.length ? fresh.map((a) => `• ${kyivTime(new Date(a.t).toISOString())} ${T.srcName[a.src]}: ${a.x}`) : [T.noNews]),
    T.stay,
  ].join("\n"));
}
async function airAlert(env, air) {
  let prev = await kv(env).get("airAlert", "json");
  if (!prev) { // Übergang von der alten Vorwarnung: schon gesendete Bomber-Meldung nicht wiederholen
    const w = await kv(env).get("threatWarn", "json");
    prev = w && Date.now() - w.at < 6 * 3600e3 ? { rank: 1, at: w.at } : { rank: 0, at: 0 };
  }
  if (!air) {
    if (prev.rank) {
      await kv(env).put("airAlert", JSON.stringify({ rank: 0, at: prev.at }));
      await tgBroadcast(env, (T) => T.airEnd);
    }
    return;
  }
  if (air.rank <= prev.rank && Date.now() - prev.at < 3 * 3600e3) return;
  await kv(env).put("airAlert", JSON.stringify({ rank: air.rank, at: Date.now() }));
  await kv(env).put("event", JSON.stringify({ kind: "warn", phase: air.phase, at: new Date().toISOString() }));
  await pushAll(env);
  const src = air.items.find((i) => i.ph === air.phase) || air.items[0];
  await tgBroadcast(env, (T) => [T.air[air.phase], src ? `${T.srcName[src.src]}, ${kyivTime(src.at)}: «${src.x}»` : "", `${T.app}: ${SITE}#live`].filter(Boolean).join("\n"));
}

// ---------- Reise (Rückreise nach Berlin) ----------
// Zeitraum, in dem Telegram bei Alarm in jedem der drei Orte warnt (sie kann an jedem davon sein).
// Danach schaltet sich alles von selbst ab. Zeiten in UTC (Kyjiw = UTC+2).
const TRIP = { from: Date.parse("2026-12-07T03:00:00Z"), to: Date.parse("2026-12-09T04:00:00Z") }; // Ankunft Berlin 9.12. // endet früher mit „Grenze überquert“ / „In Berlin“
const TRIP_KEYS = ["chernihiv_city", "kyiv", "kamianets"];
// Raketen-/Ballistik-Meldungen, die einen der Reiseorte nennen (Tschernihiw deckt die bisherige Warnung ab)
const TRIP_RE = { kyiv: /Київ|Києв|Киев|столиц/i, kamianets: /Хмельни[цч]|Кам['’ʼ`]?янець|Кам['’ʼ`]?янецьк|Поділл/i };
const TRIP_TEXT = {
  uk: {
    place: { chernihiv_city: "Чернігів", kyiv: "Київ", kamianets: "Кам'янець-Подільський" },
    on: (p, t) => `🔴 Тривога: ${p} (з ${t})`, off: (p, t) => `🟢 Відбій: ${p} (${t})`,
    todo: "Якщо ти там:\n• на автовокзалі — до найближчого укриття (вказівник «Укриття»); у Києві укриттям є найближча станція метро\n• в автобусі чи авто — якщо поруч вибухи або ракетна загроза: зупинитися (не біля мостів, АЗС, великих будівель), вийти й сховатися або лягти в канаву; інакше слухати водія\n• у помешканні — коридор чи ванна, дві стіни від вулиці",
    msl: (p) => `🚀 Ракетна загроза: ${p}`, mslTodo: "Якщо ти там — одразу в укриття або подалі від вікон; в авто чи автобусі — зупинитися, вийти, лягти. Ракета може долетіти за кілька хвилин.",
    test: "ТЕСТ — так виглядатиме повідомлення в дорозі:",
  },
  ru: {
    place: { chernihiv_city: "Чернигов", kyiv: "Киев", kamianets: "Каменец-Подольский" },
    on: (p, t) => `🔴 Тревога: ${p} (с ${t})`, off: (p, t) => `🟢 Отбой: ${p} (${t})`,
    todo: "Если ты там:\n• на автовокзале — в ближайшее укрытие (указатель «Укриття»); в Киеве укрытие — ближайшая станция метро\n• в автобусе или машине — если рядом взрывы или ракетная угроза: остановиться (не у мостов, АЗС, больших зданий), выйти и укрыться или лечь в канаву; иначе слушать водителя\n• в квартире — коридор или ванная, две стены от улицы",
    msl: (p) => `🚀 Ракетная угроза: ${p}`, mslTodo: "Если ты там — сразу в укрытие или подальше от окон; в машине или автобусе — остановиться, выйти, лечь. Ракета может долететь за несколько минут.",
    test: "ТЕСТ — так будет выглядеть сообщение в дороге:",
  },
  de: {
    place: { chernihiv_city: "Tschernihiw", kyiv: "Kiew", kamianets: "Kamjanez-Podilskyj" },
    on: (p, t) => `🔴 Alarm: ${p} (seit ${t})`, off: (p, t) => `🟢 Entwarnung: ${p} (${t})`,
    todo: "Falls sie dort ist:\n• am Busbahnhof – in den nächsten Schutzraum (Schild „Укриття“); in Kiew ist die nächste Metro-Station Schutzraum\n• im Bus oder Auto – bei Explosionen oder Raketengefahr in der Nähe: anhalten (nicht an Brücken, Tankstellen, großen Gebäuden), aussteigen, Schutz suchen oder flach in einen Graben legen; sonst Anweisungen des Fahrers folgen\n• in der Unterkunft – Flur oder Bad, zwei Wände zur Straße",
    msl: (p) => `🚀 Raketengefahr: ${p}`, mslTodo: "Falls sie dort ist – sofort in den Schutzraum oder weg von Fenstern; im Auto oder Bus: anhalten, aussteigen, flach hinlegen. Flugzeit nur wenige Minuten.",
    test: "TEST – so sieht eine Nachricht unterwegs aus:",
  },
};
for (const l of Object.keys(TRIP_TEXT)) if (TG_TEXT[l]) TG_TEXT[l].trip = TRIP_TEXT[l];
const tripOn = (now = Date.now(), pos = null) => now >= TRIP.from && now < TRIP.to && !(pos && pos.done && pos.at >= TRIP.from); // Test-Meldungen vor dem Start beenden nichts
// ---------- Reise-Etappen und aktueller Ort (aus der App) ----------
const TRIP_CP = ["dep", "kyivArr", "kyivDep", "kamArr", "kamDep", "border", "home"];
const TRIP_CP_TEXT = {
  uk: { kmB: "Ще приблизно {k} км до Берліна", hereOk: "🟢 Тут зараз немає тривоги", herePart: "🟠 Тривога в частині області", hereAl: "🔴 Тут зараз тривога", km: "Ще приблизно {k} км до Кам’янця-Подільського", dep: "🧳 Виїхала з Чернігова", kyivArr: "🏙 Приїхала до Києва", kyivDep: "🚌 Автобус з Києва до Кам'янця-Подільського", kamArr: "🏨 Приїхала до Кам'янця-Подільського", kamDep: "🚗 Виїхала з Кам'янця-Подільського", border: "🛂 Перетнула кордон", home: "🏠 Приїхала до Берліна", now: "📍 Зараз у місті: {c}", obl: "Попередження про тривогу тепер для: {o}", pre: "📍 Подорож", end: "Попередження про тривогу для подорожі вимкнено.", test: "(ТЕСТ — до понеділка не враховується)" },
  ru: { kmB: "Ещё примерно {k} км до Берлина", hereOk: "🟢 Здесь сейчас нет тревоги", herePart: "🟠 Тревога в части области", hereAl: "🔴 Здесь сейчас тревога", km: "Ещё примерно {k} км до Каменца-Подольского", dep: "🧳 Выехала из Чернигова", kyivArr: "🏙 Приехала в Киев", kyivDep: "🚌 Автобус из Киева в Каменец-Подольский", kamArr: "🏨 Приехала в Каменец-Подольский", kamDep: "🚗 Выехала из Каменца-Подольского", border: "🛂 Пересекла границу", home: "🏠 Приехала в Берлин", now: "📍 Сейчас в городе: {c}", obl: "Предупреждения о тревоге теперь для: {o}", pre: "📍 Поездка", end: "Предупреждения о тревоге для поездки выключены.", test: "(ТЕСТ — до понедельника не учитывается)" },
  de: { kmB: "Noch ca. {k} km bis Berlin", hereOk: "🟢 Hier gerade kein Alarm", herePart: "🟠 Alarm in Teilen der Oblast", hereAl: "🔴 Hier gerade Alarm", km: "Noch ca. {k} km bis Kamjanez-Podilskyj", dep: "🧳 Abfahrt in Tschernihiw", kyivArr: "🏙 In Kiew angekommen", kyivDep: "🚌 Bus ab Kiew nach Kamjanez-Podilskyj", kamArr: "🏨 In Kamjanez-Podilskyj angekommen", kamDep: "🚗 Weiterfahrt ab Kamjanez-Podilskyj", border: "🛂 Grenze überquert", home: "🏠 In Berlin angekommen", now: "📍 Jetzt in: {c}", obl: "Alarm-Warnungen gelten jetzt für: {o}", pre: "📍 Reise", end: "Reise-Warnungen sind jetzt beendet.", test: "(TEST – zählt erst ab Montag)" },
};
for (const l of Object.keys(TRIP_CP_TEXT)) if (TG_TEXT[l]) TG_TEXT[l].tripCp = TRIP_CP_TEXT[l];
async function nominatim(params) { // OpenStreetMap, Antwort auf Ukrainisch
  const r = await fetch("https://nominatim.openstreetmap.org/" + params + "&format=json&addressdetails=1&accept-language=uk", { headers: { "user-agent": "travel-safety-helper/1.0" } });
  if (!r.ok) throw new Error("nominatim " + r.status);
  return r.json();
}
// Oblast (siren.pp.ua) zu einem Namen aus OpenStreetMap („Хмельницька область“, „Київ“)
async function stateFor(name) {
  if (!name) return null;
  const regions = await getJSON("https://siren.pp.ua/api/v3/regions", 86400);
  const n = name.toLowerCase().replace(/[’ʼ`]/g, "'");
  if (/^(м\.\s*)?київ$/.test(n)) return { id: "31", name: "м. Київ" };
  const st = regions.states.find((x) => String(x.regionName || "").toLowerCase().replace(/[’ʼ`]/g, "'") === n);
  return st ? { id: String(st.regionId), name: st.regionName } : null;
}
const TRIP_RECENT = new Map(); // gegen schnell wiederholte Meldungen (mehrfach getippt), vor jedem KV-Zugriff
async function tripReport(env, b) {
  const now = Date.now(), pos = { at: now };
  const sig = [b && b.cp, b && b.city, b && b.lat !== undefined ? (+b.lat).toFixed(2) : "", b && b.lon !== undefined ? (+b.lon).toFixed(2) : ""].join("|");
  if (now - (TRIP_RECENT.get(sig) || 0) < 3 * 60e3) return (await kv(env).get("trip_pos", "json")) || null;
  TRIP_RECENT.set(sig, now);
  const lastSig = await kv(env).get("trip_sig", "json").catch(() => null);
  if (lastSig && lastSig.sig === sig && now - lastSig.at < 3 * 60e3) return (await kv(env).get("trip_pos", "json")) || null;
  await kv(env).put("trip_sig", JSON.stringify({ sig, at: now }));
  if (b && TRIP_CP.includes(b.cp)) pos.cp = b.cp;
  if (b && typeof b.city === "string" && b.city.trim()) pos.city = b.city.trim().replace(/[<>]/g, "").slice(0, 60);
  const lat = b && +b.lat, lon = b && +b.lon;
  if (isFinite(lat) && isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && b.lat !== undefined) { pos.lat = Math.round(lat * 1000) / 1000; pos.lon = Math.round(lon * 1000) / 1000; }
  if (!pos.cp && !pos.city && pos.lat === undefined) return null;
  try { // Ort und Oblast bestimmen
    let a = null;
    if (pos.lat !== undefined) { const j = await nominatim(`reverse?lat=${pos.lat}&lon=${pos.lon}&zoom=14`); a = j && j.address; }
    else if (pos.city) { const j = await nominatim(`search?limit=1&q=${encodeURIComponent(pos.city)}&countrycodes=ua,pl,md,ro,sk,hu,de`); a = j && j[0] && j[0].address; }
    if (a) {
      pos.place = a.city || a.town || a.village || a.hamlet || a.suburb || a.municipality || a.county || null;
      pos.country = a.country_code || null;
      if (a.country_code === "ua") { const st = await stateFor(a.state || a.city); if (st) { pos.stateId = st.id; pos.state = st.name; } }
    }
  } catch (e) {}
  if (pos.cp === "border" || pos.cp === "home" || (pos.country && pos.country !== "ua")) pos.done = true;
  const prev = (await kv(env).get("trip_pos", "json")) || null;
  // doppelt getippt (gleiche Etappe, Stadt oder GPS-Punkt innerhalb von 3 Min.): aktualisieren, aber nicht erneut senden
  const near = prev && pos.lat !== undefined && prev.lat !== undefined && Math.abs(prev.lat - pos.lat) < 0.03 && Math.abs(prev.lon - pos.lon) < 0.03;
  const dup = prev && now - prev.at < 3 * 60e3 && (prev.cp || null) === (pos.cp || null) && (near || (pos.lat === undefined && (prev.city || "") === (pos.city || "")));
  const log = dup ? prev.log || [] : ((prev && prev.log) || []).concat([{ at: now, cp: pos.cp || null, city: pos.city || pos.place || null }]).slice(-80);
  await kv(env).put("trip_pos", JSON.stringify({ ...pos, log }));
  const test = now < TRIP.from, abroad = pos.country && pos.country !== "ua";
  const time = abroad ? new Date(now).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" }) : kyivTime(new Date(now).toISOString());
  if (dup) return { ...pos, log };
  // Standort (GPS oder Stadt): Karte + kurze Zeile, keine Abschnitts-Analyse
  if (!pos.cp) {
    let here = null;
    try { if (pos.stateId) { const [ar] = await getAreas(); const x = pos.stateId === "31" ? ar.kyiv : ar._states && ar._states[pos.stateId]; if (x) here = x.status; } } catch (e) {}
    const lat = pos.lat !== undefined ? pos.lat : null, lon = pos.lon !== undefined ? pos.lon : null;
    const cps = log.map((x) => x.cp).filter(Boolean);
    let km = null;
    // Ziel: bis zur Ankunft Kamjanez, ab der Weiterfahrt Berlin
    const toBer = cps.includes("kamDep") && !cps.includes("home"), toKam = !cps.includes("kamArr") && !cps.includes("kamDep");
    if (lat !== null && (toKam || toBer)) {
      const [tl, tn] = toBer ? [52.52, 13.405] : [48.678, 26.585];
      const R = Math.PI / 180, dLat = (tl - lat) * R, dLon = (tn - lon) * R;
      const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat * R) * Math.cos(tl * R) * Math.sin(dLon / 2) ** 2;
      km = Math.round((2 * 6371 * Math.asin(Math.sqrt(h)) * 1.2) / 10) * 10; // Luftlinie × 1,2 ≈ Straße
      if (toBer) km = -km;
    }
    for (const c of await tgChats(env)) {
      const T = TG_TEXT[c.lang] || TG_TEXT.uk, X = T.tripCp || TRIP_CP_TEXT.uk;
      if (lat !== null) await tgCall(env, "sendLocation", { chat_id: c.id, latitude: lat, longitude: lon }).catch(() => {});
      const name = [pos.city && pos.place && pos.city !== pos.place ? `${pos.city} (${pos.place})` : pos.place || pos.city, pos.state].filter(Boolean).join(", ");
      await tgCall(env, "sendMessage", { chat_id: c.id, disable_web_page_preview: true, text: [`${X.pre} · ${time}: ${name || "?"}`,
        here ? (here === "clear" ? X.hereOk : here === "partial" ? X.herePart : X.hereAl) : "", km ? (km < 0 ? X.kmB.replace("{k}", -km) : X.km.replace("{k}", km)) : "", test ? X.test : ""].filter(Boolean).join("\n") });
    }
    return { ...pos, log };
  }
  const leg = pos.done ? null : await legInfo(env, effCp(now >= TRIP.from ? { ...pos, log } : null), stateKey(pos)).catch(() => null);
  await tgBroadcast(env, (T) => {
    const X = T.tripCp || TRIP_CP_TEXT.uk;
    const what = pos.cp ? X[pos.cp] : X.now.replace("{c}", pos.city || pos.place || "?");
    const where = pos.cp && (pos.city || pos.place) ? ` – ${pos.city || pos.place}` : !pos.cp && pos.place && pos.city && pos.place !== pos.city ? ` (${pos.place})` : "";
    return [`${X.pre} · ${time}: ${what}${where}`, pos.state && !["25", "31"].includes(pos.stateId) ? X.obl.replace("{o}", pos.state) : "", pos.done ? X.end : "", leg ? "\n" + leg((T.wx && T.wx.l) || "uk") : "", test ? X.test : "", `${T.app}: ${SITE}`].filter(Boolean).join("\n");
  });
  return { ...pos, log };
}
// Lage für die nächste Etappe – hängt an jeder Etappen-Meldung (Alarm, Luftlage, Glätte)
const LEG = {
  start: ["chernihiv_city", "kyivobl", "kyiv"], dep: ["kyivobl", "kyiv"], kyivArr: ["kyiv"],
  kyivDep: ["kyivobl", "zhytomyr", "vinnytsia", "khmelnytskyi", "kamianets"], kamArr: ["kamianets"],
  kamDep: ["kamianets", "khmelnytskyi", "ternopil", "lviv"],
};
const LEG_RE = { chernihiv_city: /Чернігів|Чернигов/i, kyivobl: /Київщин|Бровар|Бориспіл|Ірпін|Бучі|Фастів/i, kyiv: TRIP_RE.kyiv, zhytomyr: /Житомир/i,
  vinnytsia: /Вінниц|Калинівк|Хмільник|Бар[\s,.]|Летичів/i, khmelnytskyi: /Хмельни[цч]/i, kamianets: /Кам['’ʼ`]?янець|Поділл/i, ternopil: /Терноп/i, lviv: /Львів|Львов/i };
const LEG_WX = { chernihiv_city: "chernihiv_city", kyivobl: "kyiv", kyiv: "kyiv", zhytomyr: "zhytomyr", vinnytsia: "vinnytsia", khmelnytskyi: "khmelnytskyi", kamianets: "kamianets" };
const LEG_TEXT = {
  uk: { name: { chernihiv_city: "Чернігів", kyivobl: "Київщина", kyiv: "Київ", zhytomyr: "Житомирщина", vinnytsia: "Вінниччина", khmelnytskyi: "Хмельниччина", kamianets: "Кам'янець-Подільський", ternopil: "Тернопільщина", lviv: "Львівщина" },
    t: "🧭 Наступний відрізок:", here: "📍 Зараз тут:", al: (n, s) => `🔴 Тривога: ${n}${s ? ` (з ${s})` : ""}`, noAl: "🟢 Тривог на маршруті зараз немає", part: (n) => `🟠 Тривога в частині: ${n}`,
    air: (t, x) => `✈️ ${t}: «${x}»`, noAir: "Загроз з неба на маршрут за останню годину не повідомлялося.", wx: (n, l, k) => `🧊 ${n}: ожеледиця – ${l}, ${k}`,
    upd: (t) => `🧭 Дорога · оновлення ${t}`, last: (w, t) => `Останнє повідомлення: ${w} (${t})`, none: "Етапів ще не повідомлено.",
    todo: "Під час тривоги на вокзалі чи зупинці: в укриття, підземний перехід або метро; в автобусі – слухати водія. Не чекати надворі." },
  ru: { name: { chernihiv_city: "Чернигов", kyivobl: "Киевщина", kyiv: "Киев", zhytomyr: "Житомирщина", vinnytsia: "Винничина", khmelnytskyi: "Хмельнитчина", kamianets: "Каменец-Подольский", ternopil: "Тернопольщина", lviv: "Львовщина" },
    t: "🧭 Следующий отрезок:", here: "📍 Сейчас здесь:", al: (n, s) => `🔴 Тревога: ${n}${s ? ` (с ${s})` : ""}`, noAl: "🟢 Тревог на маршруте сейчас нет", part: (n) => `🟠 Тревога в части: ${n}`,
    air: (t, x) => `✈️ ${t}: «${x}»`, noAir: "Угроз с неба на маршрут за последний час не сообщалось.", wx: (n, l, k) => `🧊 ${n}: гололёд – ${l}, ${k}`,
    upd: (t) => `🧭 Поездка · обновление ${t}`, last: (w, t) => `Последнее сообщение: ${w} (${t})`, none: "Этапов ещё не сообщено.",
    todo: "При тревоге на вокзале или остановке: в укрытие, подземный переход или метро; в автобусе – слушать водителя. Не ждать на улице." },
  de: { name: { chernihiv_city: "Tschernihiw", kyivobl: "Oblast Kyjiw", kyiv: "Kyjiw", zhytomyr: "Oblast Schytomyr", vinnytsia: "Oblast Winnyzja", khmelnytskyi: "Oblast Chmelnyzkyj", kamianets: "Kamjanez-Podilskyj", ternopil: "Oblast Ternopil", lviv: "Oblast Lwiw" },
    t: "🧭 Nächster Abschnitt:", here: "📍 Aktueller Ort:", al: (n, s) => `🔴 Alarm: ${n}${s ? ` (seit ${s})` : ""}`, noAl: "🟢 Zurzeit kein Alarm auf der Strecke", part: (n) => `🟠 Alarm in Teilen: ${n}`,
    air: (t, x) => `✈️ ${t}: «${x}»`, noAir: "Keine Luftbedrohung für die Strecke in der letzten Stunde gemeldet.", wx: (n, l, k) => `🧊 ${n}: Glätte – ${l}, ${k}`,
    upd: (t) => `🧭 Reise · Update ${t}`, last: (w, t) => `Letzte Meldung: ${w} (${t})`, none: "Noch keine Etappe gemeldet.",
    todo: "Bei Alarm am Busbahnhof oder an der Haltestelle: in einen Schutzraum, eine Unterführung oder die Metro; im Bus den Anweisungen des Fahrers folgen. Nicht draußen warten." },
};
// gemeldete Oblast → Schlüssel der Strecke
function stateKey(p) {
  if (!p || !p.stateId) return null;
  if (p.stateId === "31") return "kyiv";
  const n = p.state || "";
  return /Київськ/.test(n) ? "kyivobl" : /Житомир/.test(n) ? "zhytomyr" : /Вінниц/.test(n) ? "vinnytsia" : /Хмельни/.test(n) ? "khmelnytskyi" : /Тернопіл/.test(n) ? "ternopil" : /Львів/.test(n) ? "lviv" : null;
}
async function legInfo(env, cp, here) {
  let keys = LEG[cp || "start"];
  if (!keys) return null;
  if (here && keys.includes(here)) keys = keys.slice(keys.indexOf(here)); // schon zurückgelegte Abschnitte weglassen
  let areas = {};
  try { [areas] = await getAreas(); } catch (e) {}
  const st = await kv(env).get("threat3", "json").catch(() => null), wx = await kv(env).get("wx", "json").catch(() => null);
  const now = Date.now();
  const air = ((st && st.air) || []).filter((a) => now - (a.s || a.t) < 3600e3 && a.ph !== "end" && keys.some((k) => LEG_RE[k] && LEG_RE[k].test(a.x || ""))).slice(-2);
  return (l) => {
    const L = LEG_TEXT[l] || LEG_TEXT.uk, W = WX_TEXT[l] || WX_TEXT.uk;
    const on = keys.filter((k) => areas[k] && areas[k].status === "alert"), part = keys.filter((k) => areas[k] && areas[k].status === "partial");
    const lines = [(cp === "kyivArr" || cp === "kamArr" ? L.here : L.t) + " " + keys.map((k) => L.name[k]).join(" → ")];
    if (on.length) for (const k of on) lines.push(L.al(L.name[k], areas[k].since ? kyivTime(areas[k].since) : ""));
    if (part.length) lines.push(L.part(part.map((k) => L.name[k]).join(", ")));
    if (!on.length && !part.length && keys.some((k) => areas[k])) lines.push(L.noAl); // ohne Daten nichts behaupten
    lines.push(...(air.length ? air.map((a) => L.air(kyivTime(new Date(a.t).toISOString()), a.x.slice(0, 120))) : [L.noAir]));
    const seen = new Set();
    for (const k of keys) {
      const w = wx && wx.places && wx.places[LEG_WX[k]];
      const ws = w && (w.s || w);
      if (!ws || ws.lvl < 2 || seen.has(LEG_WX[k])) continue; seen.add(LEG_WX[k]);
      lines.push(L.wx(L.name[k], W.lvl[ws.lvl], W.kind[ws.kind]));
    }
    if (on.length) lines.push(L.todo);
    return lines.join("\n");
  };
}
// Etappe, auf die sich die Lage bezieht: letzte Etappen-Taste, ergänzt durch eine gemeldete Stadt (z. B. „Київ“ = in Kiew angekommen)
const CP_ORDER = ["dep", "kyivArr", "kyivDep", "kamArr", "kamDep", "border", "home"];
function effCp(real) {
  if (!real) return "start";
  const cps = (real.log || []).filter((x) => x.cp && x.at >= TRIP.from);
  let cp = real.cp || (cps.length ? cps[cps.length - 1].cp : null);
  const idx = (c) => (c ? CP_ORDER.indexOf(c) : -1);
  const where = `${real.city || ""} ${real.place || ""}`;
  if (!real.cp && real.stateId === "31" && idx(cp) < idx("kyivArr")) cp = "kyivArr";
  if (!real.cp && /Кам['’ʼ`]?ян|Камен|Kamjan|Kamian/i.test(where) && idx(cp) < idx("kamArr")) cp = "kamArr";
  return cp || "start";
}
// Wo ist Tetiana gerade? → nur für diese Region warnen. null = Reise nicht aktiv (normaler Tschernihiw-Betrieb)
const STATE_KEY = { "31": "kyiv", "25": "chernihiv_obl" };
function tripRegion(pos, now = Date.now()) {
  if (!tripOn(now, pos)) return null;
  const real = pos && pos.at >= TRIP.from ? pos : null;
  if (!real) return { keys: ["chernihiv_city"], home: true }; // noch nicht abgefahren
  if (real.stateId) { const k = STATE_KEY[real.stateId] || "st" + real.stateId; return { keys: [k], home: false, dyn: !STATE_KEY[real.stateId] }; }
  const cps = (real.log || []).filter((x) => x.cp && x.at >= TRIP.from), last = real.cp ? { cp: real.cp, at: real.at } : cps[cps.length - 1];
  if (!last) return { keys: ["chernihiv_city"], home: true };
  const h = (now - last.at) / 3600e3;
  const K = {
    dep: ["kyivobl", "kyiv"], kyivArr: ["kyiv"],
    kyivDep: h < 1.5 ? ["kyiv", "kyivobl"] : h < 3.5 ? ["zhytomyr"] : h < 5 ? ["vinnytsia"] : ["khmelnytskyi", "kamianets"], // geschätzt nach Fahrzeit (über Winnyzja)
    kamArr: ["kamianets"], kamDep: ["khmelnytskyi"],
  }[last.cp];
  return { keys: K || ["chernihiv_city"], home: !K };
}
// während der Reise alle 30 Min. ein Update in Telegram (07:00–23:30 Kyjiwer Zeit)
async function tripUpdate(env) {
  if (!env.TG_TOKEN) return;
  const now = Date.now(), pos = await kv(env).get("trip_pos", "json").catch(() => null);
  if (!tripOn(now, pos)) return;
  const kt = new Date(now).toLocaleTimeString("sv-SE", { timeZone: "Europe/Kyiv" }).slice(0, 5);
  if (kt < "07:00") return;
  const slot = String(Math.floor(now / 1800e3));
  if ((await kv(env).get("trip_upd")) === slot) return;
  const real = pos && pos.at >= TRIP.from ? pos : null; // Tests vor dem Start nicht zeigen
  // in Kamjanez angekommen: Nachtruhe bis zum nächsten Morgen 07:00 (Alarme meldet tripTick weiter)
  const kd = (t) => new Date(t).toLocaleDateString("sv-SE", { timeZone: "Europe/Kyiv" });
  if (real && effCp(real) === "kamArr" && kd(real.at) === kd(now)) return;
  if (now < Date.parse("2026-12-08T05:00:00Z")) return; // Mirko: am 7.12. in Kamjanez angekommen, Ruhe bis 07:00
  await kv(env).put("trip_upd", slot);
  const leg = await legInfo(env, effCp(real), stateKey(real)).catch(() => null);
  await tgBroadcast(env, (T) => {
    const l = (T.wx && T.wx.l) || "uk", L = LEG_TEXT[l] || LEG_TEXT.uk, X = T.tripCp || TRIP_CP_TEXT.uk;
    const w = real ? (real.cp ? X[real.cp] : X.now.replace("{c}", real.city || real.place || "?")) + (real.cp && (real.city || real.place) ? ` – ${real.city || real.place}` : "") : "";
    return [L.upd(kyivTime(new Date(now).toISOString())), real ? L.last(w, kyivTime(new Date(real.at).toISOString())) : L.none, "", leg ? leg(l) : "", `${T.app}: ${SITE}`].filter((x, i, a) => x || (x === "" && a[i - 1])).join("\n");
  });
}
// jede Minute während der Reise: Alarm/Entwarnung je Ort, Raketen Richtung Kiew/Chmelnyzkyj. KV nur bei Änderung.
async function tripTick(env, areas, st) {
  const pos = await kv(env).get("trip_pos", "json");
  if (!tripOn(Date.now(), pos) || !env.TG_TOKEN) return;
  // nur die Region, in der sie gerade ist (Meldung, sonst geschätzt aus Etappe und Fahrzeit)
  const R = tripRegion(pos), keys = R ? R.keys : [], dynName = pos ? [pos.city || pos.place, pos.state].filter(Boolean).join(", ") : "";
  const dyn = R && R.dyn && areas._states && areas._states[pos.stateId];
  if (dyn) areas = { ...areas, ["st" + pos.stateId]: { status: dyn.status === "clear" ? "clear" : "alert", since: null } };
  const prev = (await kv(env).get("trip_st", "json")) || { s: {}, air: Date.now() - 10 * 60e3, msl: {} };
  const next = { s: {}, air: prev.air, msl: { ...(prev.msl || {}) } };
  for (const k of keys) if (prev.s[k] !== undefined) next.s[k] = prev.s[k]; // verlassene Regionen vergessen
  const nm = (T, k) => (T.place && T.place[k]) || (LEG_TEXT[T === TRIP_TEXT.de ? "de" : T === TRIP_TEXT.ru ? "ru" : "uk"].name[k]) || dynName;
  const msgs = [];
  for (const k of keys) {
    const a = areas[k]; if (!a) continue;
    const on = a.status === "alert";
    if (prev.s[k] === undefined) { next.s[k] = on; if (on) msgs.push((T) => [T.on(nm(T, k), kyivTime(a.since || new Date().toISOString())), T.todo].join("\n")); continue; }
    if (on !== prev.s[k]) { next.s[k] = on; msgs.push(on ? (T) => [T.on(nm(T, k), kyivTime(a.since || new Date().toISOString())), T.todo].join("\n") : (T) => T.off(nm(T, k), kyivTime(new Date().toISOString()))); }
  }
  const fresh = ((st && st.air) || []).filter((x) => (x.s || x.t) > prev.air && x.ph && x.ph !== "end" && x.ph !== "bombers");
  for (const x of fresh) {
    next.air = Math.max(next.air, x.s || x.t);
    for (const k of keys) {
      if (!LEG_RE[k] || !LEG_RE[k].test(x.x || "") || Date.now() - (next.msl[k] || 0) < 15 * 60e3) continue; // höchstens alle 15 Min. je Ort
      next.msl[k] = Date.now();
      msgs.push((T) => [T.msl(nm(T, k)), `«${x.x}»`, T.mslTodo].join("\n"));
    }
  }
  if (JSON.stringify(next) === JSON.stringify(prev)) return;
  await kv(env).put("trip_st", JSON.stringify(next));
  for (const m of msgs) await tgBroadcast(env, (T) => m(T.trip || TRIP_TEXT.uk));
}
// /reisetest: Beispiel-Nachrichten nur an den fragenden Chat (in allen drei Sprachen)
async function tripTest(env, chat) {
  for (const l of ["de", "uk", "ru"]) {
    const T = TRIP_TEXT[l];
    await tgCall(env, "sendMessage", { chat_id: chat, disable_web_page_preview: true,
      text: [T.test, "", T.on(T.place.kyiv, "14:05"), T.todo, "", T.msl(T.place.kamianets), "«Балістика на Хмельниччину!»", T.mslTodo, "", T.off(T.place.kyiv, "14:40")].join("\n") });
  }
}


// ---- Wetter: Straßenglätte an den Orten der Reise (Open-Meteo, Ersatz: MET Norway) ----
const WX_PLACES = { chernihiv_city: [51.494, 31.294], kyiv: [50.45, 30.523], zhytomyr: [50.254, 28.658], vinnytsia: [49.233, 28.468], khmelnytskyi: [49.422, 26.987], kamianets: [48.678, 26.585], frankivsk: [48.922, 24.711], lviv: [49.842, 24.031], krakow: [50.062, 19.938], wroclaw: [51.108, 17.038], forst: [51.735, 14.64], berlin: [52.52, 13.405] };
const WX_SNOW = new Set([71, 73, 75, 77, 85, 86]), WX_FRZ = new Set([56, 57, 66, 67]);
// eine Stunde → [Stufe 0–3, Art]; wet = Niederschlag in den 6 Std. davor (mm)
function iceHour(h, wet) {
  const T = h.T, p = h.p || 0;
  if (T === null || T === undefined) return [0, ""];
  if (WX_FRZ.has(h.c) || (h.c === "sleet" && T <= 0.5)) return [3, "frz"];
  // Schnee: leichter Schneefall (unter 0,3 cm/Std.) nur „möglich“ – Hauptstraßen werden geräumt und gestreut
  if ((h.sn > 0 || WX_SNOW.has(h.c) || h.c === "snow" || h.c === "sleet") && T <= 1.5) return [h.sn >= 1 || p >= 1.5 ? 3 : h.sn >= 0.3 || p >= 0.4 ? 2 : 1, "snow"];
  if (p >= 0.1 && T <= 0.5) return [3, "rainFrz"];
  if (T <= 0 && wet >= 0.3) return [wet >= 1 ? 2 : 1, "wetFrz"]; // nur nach nennenswertem Niederschlag „hoch“
  if ((h.c === 48 || h.c === "fog") && T <= 0.5) return [2, "fog"]; // Eisnebel: Raureif auf der Fahrbahn
  if (h.c === 45 && T <= 0) return [1, "fog"];
  if (T <= 0 && h.d !== null && h.d !== undefined && T - h.d <= 1.5) return [1, "frost"];
  return [0, ""];
}
function wxSummary(hours, now) {
  const H = hours.filter((h) => h.t > now - 7 * 3600e3).sort((a, b) => a.t - b.t);
  const next = [];
  let best = [0, ""], from = null, to = null, tmin = null, tmax = null;
  const soon = { lvl: 0, kind: "", from: null, to: null }; // nächste 6 Std. – das zählt unterwegs
  for (let i = 0; i < H.length; i++) {
    const h = H[i]; if (h.t < now - 3600e3 || h.t > now + 24 * 3600e3) continue;
    const wet = H.filter((x) => x.t < h.t && x.t >= h.t - 6 * 3600e3).reduce((s, x) => s + (x.p || 0), 0);
    const [l, k] = iceHour(h, wet);
    tmin = tmin === null ? h.T : Math.min(tmin, h.T); tmax = tmax === null ? h.T : Math.max(tmax, h.T);
    if (l > best[0]) { best = [l, k]; from = h.t; to = h.t; } else if (l === best[0] && l > 0) to = h.t;
    if (h.t <= now + 6 * 3600e3) { if (l > soon.lvl) Object.assign(soon, { lvl: l, kind: k, from: h.t, to: h.t }); else if (l === soon.lvl && l > 0) soon.to = h.t; }
    next.push([h.t, Math.round(h.T), l]);
  }
  return { lvl: best[0], kind: best[1], from, to, s: soon, tmin: tmin === null ? null : Math.round(tmin), tmax: tmax === null ? null : Math.round(tmax), h: next.filter((_, i) => i % 3 === 0) };
}
async function wxOpenMeteo(pts) {
  const q = (i) => pts.map((p) => p[i]).join(",");
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${q(0)}&longitude=${q(1)}&hourly=temperature_2m,dew_point_2m,precipitation,snowfall,weather_code&past_hours=8&forecast_hours=30&timeformat=unixtime&timezone=GMT`, { headers: { "user-agent": "travel-safety-helper/1.0" } });
  const d = await r.json();
  const arr = Array.isArray(d) ? d : [d];
  if (!r.ok || arr.length !== pts.length || !arr[0].hourly) throw new Error("open-meteo " + r.status + " " + String(d && d.reason || "").slice(0, 80));
  return arr.map((x) => { const H = x.hourly; return H.time.map((t, i) => ({ t: t * 1000, T: H.temperature_2m[i], d: H.dew_point_2m[i], p: H.precipitation[i], sn: H.snowfall[i], c: H.weather_code[i] })); });
}
async function wxMet(p) {
  const r = await fetch(`https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${p[0].toFixed(3)}&lon=${p[1].toFixed(3)}`, { headers: { "user-agent": "travel-safety-helper/1.0" } });
  if (!r.ok) throw new Error("met.no " + r.status);
  const d = await r.json();
  return d.properties.timeseries.slice(0, 32).map((x) => {
    const i = x.data.instant.details, n = x.data.next_1_hours || {}, sym = (n.summary && n.summary.symbol_code) || "", p = (n.details && n.details.precipitation_amount) || 0;
    const c = /sleet/.test(sym) ? "sleet" : /snow/.test(sym) ? "snow" : /rain/.test(sym) ? "rain" : "";
    return { t: Date.parse(x.time), T: i.air_temperature, d: i.dew_point_temperature, p, sn: c === "snow" ? p : 0, c };
  });
}
// alle 30 Min.; aktueller Ort aus der Reise-Meldung kommt dazu
async function refreshWx(env, force) {
  const old = await kv(env).get("wx", "json").catch(() => null);
  const now = Date.now();
  if (!force && old && old.v === 2 && now - old.at < 30 * 60e3 && Object.values(old.places || {}).every((p) => p.s) && Object.keys(WX_PLACES).every((k) => old.places[k])) return old;
  const pos = await kv(env).get("trip_pos", "json").catch(() => null);
  const keys = Object.keys(WX_PLACES), pts = keys.map((k) => WX_PLACES[k]);
  if (pos && pos.lat && pos.lon && now < TRIP.to && !((pos.log || []).some((x) => x.cp === "home"))) { keys.push("pos"); pts.push([+pos.lat, +pos.lon]); }
  let raw, src = "open-meteo";
  try { raw = await wxOpenMeteo(pts); }
  catch (e) { src = "met.no"; raw = []; for (const p of pts) raw.push(await wxMet(p)); }
  const places = {};
  keys.forEach((k, i) => { places[k] = wxSummary(raw[i], now); });
  if (places.pos) places.pos.name = [pos.city || pos.place, pos.state].filter(Boolean).join(", ");
  // Deutschland: amtliche Glätte-Warnungen des DWD (über Bright Sky) – das Modell übersieht z. B. Eisnebel/Reif
  const inDE = (lat, lon) => lat > 47.2 && lat < 55.1 && lon > 5.8 && lon < 14.6; // grob, Grenzgebiet über pos.country
  for (let i = 0; i < keys.length; i++) {
    const [la, lo] = pts[i];
    if (!(keys[i] === "forst" || keys[i] === "berlin" || (keys[i] === "pos" && pos && pos.country === "de") || (keys[i] === "pos" && inDE(la, lo)))) continue;
    try {
      const r = await fetch(`https://api.brightsky.dev/alerts?lat=${la.toFixed(3)}&lon=${lo.toFixed(3)}`, { headers: { "user-agent": "travel-safety-helper/1.0" } });
      const j = r.ok ? await r.json() : null;
      const al = ((j && j.alerts) || []).filter((a) => /GLÄTTE|GLATTEIS|EISREGEN|SCHNEE|REIF|EISNEBEL/i.test(`${a.event_de || ""} ${a.headline_de || ""}`) && (!a.expires || Date.parse(a.expires) > now));
      if (!al.length) continue;
      const sevL = { minor: 2, moderate: 2, severe: 3, extreme: 3 }, A = al.sort((a, b) => (sevL[b.severity] || 2) - (sevL[a.severity] || 2))[0];
      const P = places[keys[i]], L = sevL[A.severity] || 2, from = Math.max(now, Date.parse(A.onset || A.effective) || now), to = Date.parse(A.expires) || now + 6 * 3600e3;
      P.dwd = { ev: A.event_de || A.headline_de || "Glätte", until: to };
      if (from < now + 6 * 3600e3 && (!P.s || P.s.lvl < L)) P.s = { lvl: L, kind: "dwd", from, to };
      if (P.lvl < L) Object.assign(P, { lvl: L, kind: "dwd", from, to });
    } catch (e) {}
  }
  const wx = { at: now, src, places, v: 2 };
  await kv(env).put("wx", JSON.stringify(wx));
  return wx;
}
const WX_TEXT = {
  uk: { l: "uk", kind: { fog: "крижаний туман – іній на дорозі", dwd: "офіційне попередження (DWD)", frz: "крижаний дощ", rainFrz: "дощ при морозі – ожеледь", snow: "сніг / сніжна каша", wetFrz: "мокра дорога замерзає", frost: "можлива ожеледь (іній)" }, lvl: ["", "ймовірна", "висока", "дуже висока"],
    warn: "🧊 Ожеледиця на дорогах", line: (p, l, k, f, t) => `• ${p}: небезпека ${l} – ${k}, ${f}–${t}`, todo: "Автобус/авто: більше часу на дорогу, обережно на зупинках і сходах, взуття з протектором. Затримки – нормально.", brief: (l, k, f, t) => `🧊 Ожеледиця: небезпека ${l} – ${k} (${f}–${t}).` },
  ru: { l: "ru", kind: { fog: "ледяной туман – иней на дороге", dwd: "официальное предупреждение (DWD)", frz: "ледяной дождь", rainFrz: "дождь при морозе – гололёд", snow: "снег / снежная каша", wetFrz: "мокрая дорога подмерзает", frost: "возможен гололёд (иней)" }, lvl: ["", "возможна", "высокая", "очень высокая"],
    warn: "🧊 Гололёд на дорогах", line: (p, l, k, f, t) => `• ${p}: опасность ${l} – ${k}, ${f}–${t}`, todo: "Автобус/авто: больше времени на дорогу, осторожно на остановках и ступенях, обувь с протектором. Задержки – это нормально.", brief: (l, k, f, t) => `🧊 Гололёд: опасность ${l} – ${k} (${f}–${t}).` },
  de: { l: "de", kind: { fog: "Eisnebel – Reif auf der Fahrbahn", dwd: "amtliche Warnung (DWD)", frz: "Eisregen", rainFrz: "Regen bei Frost – Glatteis", snow: "Schnee / Schneematsch", wetFrz: "überfrierende Nässe", frost: "Reifglätte möglich" }, lvl: ["", "möglich", "hoch", "sehr hoch"],
    warn: "🧊 Glätte auf den Straßen", line: (p, l, k, f, t) => `• ${p}: Gefahr ${l} – ${k}, ${f}–${t}`, todo: "Bus/Auto: mehr Zeit einplanen, Vorsicht an Haltestellen und Stufen, Schuhe mit Profil. Verspätungen sind normal.", brief: (l, k, f, t) => `🧊 Glätte: Gefahr ${l} – ${k} (${f}–${t}).` },
};
for (const l of Object.keys(WX_TEXT)) if (TG_TEXT[l]) TG_TEXT[l].wx = WX_TEXT[l];
const WX_NAME = { uk: { krakow: "Краків", wroclaw: "Вроцлав", forst: "Форст", berlin: "Берлін", frankivsk: "Івано-Франківськ", lviv: "Львів", zhytomyr: "Житомир", vinnytsia: "Вінниця", khmelnytskyi: "Хмельницький" }, ru: { krakow: "Краков", wroclaw: "Вроцлав", forst: "Форст", berlin: "Берлин", frankivsk: "Ивано-Франковск", lviv: "Львов", zhytomyr: "Житомир", vinnytsia: "Винница", khmelnytskyi: "Хмельницкий" }, de: { krakow: "Krakau", wroclaw: "Breslau", forst: "Forst", berlin: "Berlin", frankivsk: "Iwano-Frankiwsk", lviv: "Lwiw", zhytomyr: "Schytomyr", vinnytsia: "Winnyzja", khmelnytskyi: "Chmelnyzkyj" } };
const wxPlaceName = (l, k, P) => k === "pos" ? P.name : (TRIP_TEXT[l] || TRIP_TEXT.uk).place[k] || WX_NAME[l][k] || k;
// während der Reise: Warnung, wenn irgendwo auf der Strecke Glätte „hoch“ droht; je Tag einmal, erneut nur bei höherer Stufe
async function wxAlert(env, wx) {
  if (!wx || !env.TG_TOKEN) return;
  const pos = await kv(env).get("trip_pos", "json").catch(() => null);
  if (!tripOn(Date.now(), pos)) return;
  const ahead = ((pos && pos.log) || []).some((x) => x.cp === "kamDep") ? ["kamianets", "frankivsk", "lviv", "pos"] : ["chernihiv_city", "kyiv", "zhytomyr", "vinnytsia", "khmelnytskyi", "kamianets", "pos"];
  const bad = Object.entries(wx.places).filter(([k]) => ahead.includes(k)).map(([k, p]) => [k, { ...(p.s || p), name: p.name }]).filter(([, p]) => p.lvl >= 2); // nur die nächsten 6 Std.
  if (!bad.length) return;
  const max = Math.max(...bad.map(([, p]) => p.lvl)), day = kyivDay(Date.now());
  const prev = (await kv(env).get("wx_sent", "json").catch(() => null)) || {};
  if (prev.day === day && prev.lvl >= max) return;
  await kv(env).put("wx_sent", JSON.stringify({ day, lvl: max }));
  await tgBroadcast(env, (T) => {
    const W = T.wx || WX_TEXT.uk, l = W.l;
    return [W.warn, ...bad.map(([k, p]) => W.line(wxPlaceName(l, k, p), W.lvl[p.lvl], W.kind[p.kind], kyivTime(new Date(p.from).toISOString()), kyivTime(new Date(p.to + 3600e3).toISOString()))), "", W.todo, `${T.app}: ${SITE}`].join("\n");
  });
}
// Warnung bei Stufe 4/5: nur wenn die Stufe steigt, höchstens alle 12 Std. auf derselben Stufe
// Liste der angemeldeten Chats als ein Eintrag (spart Auflisten und Lesen bei jeder Nachricht)
async function tgChats(env) {
  let idx = await kv(env).get("tgchats", "json");
  if (!idx) {
    idx = [];
    const list = await kv(env).list({ prefix: "tgchat:" });
    for (const k of list.keys) {
      let info = {};
      try { info = JSON.parse((await kv(env).get(k.name)) || "{}"); } catch (e) {}
      idx.push({ id: k.name.slice(7), lang: info.lang || "uk" });
    }
    await kv(env).put("tgchats", JSON.stringify(idx));
  }
  return idx;
}
async function tgChatSave(env, chat, lang) {
  const idx = (await tgChats(env)).filter((c) => c.id !== String(chat));
  idx.push({ id: String(chat), lang });
  await kv(env).put("tgchats", JSON.stringify(idx));
}
async function tgBroadcast(env, make, except) {
  if (!env.TG_TOKEN) return;
  for (const c of await tgChats(env)) {
    if (except && String(except) === c.id) continue;
    await tgCall(env, "sendMessage", { chat_id: c.id, text: make(TG_TEXT[c.lang] || TG_TEXT.uk), disable_web_page_preview: true });
  }
}
async function threatAlert(env, th, st) {
  // Akute Luftlage: Meldung bei jeder neuen, höheren Phase (Bomber → Starts → Norden)
  await airAlert(env, th.air);
  // Ausblick „Großangriff wahrscheinlich“: höchstens einmal pro Tag
  if (th.forecast && th.forecast.level === 3) {
    const f = (await kv(env).get("threatForecast", "json")) || { at: 0 };
    if (Date.now() - f.at > DAY) {
      await kv(env).put("threatForecast", JSON.stringify({ at: Date.now() }));
      await kv(env).put("event", JSON.stringify({ kind: "forecast", at: new Date().toISOString() }));
      await pushAll(env);
      await tgBroadcast(env, (T) => [T.fc, T.fcBody, `${T.app}: ${SITE}#news`].join("\n"));
    }
  }
  if (QUIET) { // nur Großangriffe: außer Ausblick/Luftlage (oben) auch ein Angriff auf die Stadt mit mehreren Treffern oder Verletzten
    const h6 = th.h6 || {};
    if (!(th.levelBase >= 5 && ((h6.cityHit || 0) + (h6.cityHurt || 0) >= 2 || h6.cityHurt >= 1))) return;
    const pc = (await kv(env).get("cityAttack", "json")) || { at: 0 };
    await kv(env).put("cityAttack", JSON.stringify({ at: Date.now(), sent: pc.sent && Date.now() - pc.sent < 12 * 3600e3 ? pc.sent : Date.now() }));
    if (pc.sent && Date.now() - pc.sent < 12 * 3600e3) return; // höchstens alle 12 Std.
    await kv(env).put("event", JSON.stringify({ kind: "threat", at: new Date().toISOString(), level: 5, why: th.why }));
    await pushAll(env);
    await tgBroadcast(env, (T) => [T.rise(5, T.lvl[5]), ...th.why.map((w) => T.why[w]).filter(Boolean), T.advice, `${T.app}: ${SITE}#news`].join("\n"));
    return;
  }
  const prev = (await kv(env).get("threatAlert", "json")) || { level: 0, at: 0 };
  // Stufe aus den Ereignissen (die akute Luftlage meldet airAlert selbst)
  const L = th.levelBase;
  if (L <= 2 && prev.level) return kv(env).put("threatAlert", JSON.stringify({ level: 0, at: prev.at }));
  if (L < 4 || (L <= prev.level && Date.now() - prev.at < 12 * 3600e3)) return;
  await kv(env).put("threatAlert", JSON.stringify({ level: L, at: Date.now() }));
  await kv(env).put("event", JSON.stringify({ kind: "threat", at: new Date().toISOString(), level: L, why: th.why }));
  await pushAll(env);
  await tgBroadcast(env, (T) => [T.rise(L, T.lvl[L]), ...th.why.map((w) => T.why[w]).filter(Boolean), T.advice, `${T.app}: ${SITE}#news`].join("\n"));
}
// Belege der letzten 6 Std. im Wortlaut, damit ein Fehlalarm sofort auffällt
function evidence(st, th) {
  const now = Date.now(), lines = [];
  const C = ((st && st.city) || []).filter((c) => c.t > now - 6 * 3600e3 && ["impact", "boom", "toward"].includes(c.k)).slice(-4);
  for (const c of C) lines.push(`• ${kyivTime(new Date(c.t).toISOString())} ${c.src} (${c.k}): «${c.x.slice(0, 180)}»`);
  const f = th && th.outlook && th.outlook.attackItems && th.outlook.attackItems[0];
  if (f && th.outlook.attack >= 2) lines.push(`• Ausblick ${th.outlook.attack}/3, Beobachter ${kyivTime(f.at)}: «${(f.k || f.x).slice(0, 180)}»`);
  if (th && th.why) lines.push(`• Gründe (intern): ${th.why.join(", ")}`);
  return lines.join("\n") || "• keine Textbelege gespeichert";
}
// Nachrichten nur an Mirko (Chats mit Sprache Deutsch)
async function adminSend(env, text) {
  if (!env.TG_TOKEN) return;
  for (const c of await tgChats(env)) if (c.lang === "de") await tgCall(env, "sendMessage", { chat_id: c.id, text, disable_web_page_preview: true });
}
// Selbstkontrolle: meldet Mirko, wenn eine Quelle länger als 30 Min. ausfällt, und wenn sie wieder läuft.
// Schreibt in KV nur bei einer Änderung (Schreib-Kontingent schonen).
async function watchdog(env, st, alertsOk) {
  const now = Date.now(), lim = 30 * 60e3;
  const w = (await kv(env).get("watch", "json")) || { bad: {}, failSince: null };
  const failSince = alertsOk ? null : w.failSince || now;
  const issues = {};
  if (failSince && now - failSince > lim) issues.alerts = "Alarm-Quelle (siren.pp.ua/ubilling) nicht erreichbar";
  const ok = (st && st.okAt) || {};
  if (st && ok.af && now - ok.af > lim) issues.af = "Telegram: Luftwaffe (kpszsu) wird nicht mehr gelesen";
  if (st && ok.mon && now - ok.mon > lim) issues.mon = "Telegram: єРадар (Beobachter) wird nicht mehr gelesen";
  if (!st) for (const k of ["af", "mon"]) if (w.bad[k]) issues[k] = w.bad[k]; // ohne Lagebild keine Aussage zu Telegram
  const neu = Object.keys(issues).filter((k) => !w.bad[k]), back = Object.keys(w.bad).filter((k) => !issues[k]);
  if (!neu.length && !back.length && failSince === (w.failSince || null)) return; // nichts geändert: kein KV-Schreiben
  if (neu.length) await adminSend(env, `⚙️ Selbstkontrolle: ${neu.map((k) => issues[k]).join("; ")} (seit über 30 Min.). Die App zeigt dann evtl. veraltete Daten. Bitte Claude Bescheid geben.`);
  if (back.length) await adminSend(env, `✅ Selbstkontrolle: wieder in Ordnung – ${back.map((k) => w.bad[k]).join("; ")}.`);
  await kv(env).put("watch", JSON.stringify({ bad: issues, failSince }));
}
// Abend- (20 Uhr) und Morgen-Lage (8 Uhr Kyjiw) per Telegram: Stufe, Ausblick mit Beleg, Alarm-Erfahrung, Risiko
async function tgBriefing(env, th, hist, kind, st) {
  if (!env.TG_TOKEN) throw new Error("TG_TOKEN fehlt"); // nicht als erledigt verbuchen
  const o = th.outlook || {}, now = Date.now(), from = now - 12 * 3600e3;
  const al = alarmChance(hist, kind === "eve" ? 12 : 6);
  const prev = (await kv(env).get("brief_last", "json").catch(() => null)) || null;
  // Was ist seit der letzten Meldung passiert? (Stadt, Oblast, landesweit)
  let alarm = null;
  if (hist) { const sp = hist.done.concat(hist.open !== null ? [[hist.open, now]] : []); const [h, c] = alarmHours(sp, from, now); alarm = [Math.round(h * 10) / 10, c]; }
  const C = ((st && st.city) || []).filter((c) => c.t > from);
  const toward = C.filter((c) => c.k === "toward"), impact = C.filter((c) => c.k === "impact" || c.k === "boom");
  const w = st && st.ev ? windowCounts(st.ev, from, now) : null;
  const obl = w ? w.hit + w.hurt + w.killed : 0, oblHurt = w ? w.hurt + w.killed : 0;
  const night = kind === "morn" && st && st.nights ? st.nights[kyivDay(now)] : null;
  // Beobachter: nur zitieren, was seit der letzten Meldung neu ist
  const items = o.attackItems || [], newItems = items.filter((x) => !prev || Date.parse(x.at) > prev.at);
  const dt = (iso) => kyivDay(Date.parse(iso)).slice(8, 10) + "." + kyivDay(Date.parse(iso)).slice(5, 7) + " " + kyivTime(iso);
  let pow = null;
  try { const n = await kv(env).get("news_uk", "json"); pow = n && n.power; } catch (e) {}
  let wxP = null; // Glätte: Tschernihiw, während der Reise der schlimmste Ort der Strecke
  try {
    const wx = await kv(env).get("wx", "json");
    if (wx && now - wx.at < 3 * 3600e3) {
      const tp = await kv(env).get("trip_pos", "json").catch(() => null);
      const E = Object.entries(wx.places).filter(([k]) => tripOn(now, tp) || k === "chernihiv_city").sort((a, b) => b[1].lvl - a[1].lvl);
      if (E.length && E[0][1].lvl >= 1) wxP = E[0];
    }
  } catch (e) {}
  await tgBroadcast(env, (T) => {
    const B = T.brief, W = T.wx || WX_TEXT.uk;
    const wxL = wxP ? W.brief(W.lvl[wxP[1].lvl], W.kind[wxP[1].kind], kyivTime(new Date(wxP[1].from).toISOString()), kyivTime(new Date(wxP[1].to + 3600e3).toISOString())).replace(/^🧊 ([^:]+):/, (m, a) => wxP[0] === "chernihiv_city" ? m : `🧊 ${a}, ${wxPlaceName(W.l, wxP[0], wxP[1])}:`) : "";
    const lv = B.lvl(th.level, T.lvl[th.level]) + (prev && prev.level !== th.level ? " " + B.prev(prev.level) : "");
    const fc = o.attack !== null && o.attack !== undefined ? B.attack[o.attack] : "";
    const fcSrc = o.attack >= 1 ? (newItems.length ? `${B.fcNew}, ${dt(newItems[0].at)}: «${(newItems[0].k || newItems[0].x).slice(0, 220)}»` : items.length ? B.fcOld(dt(items[0].at)) : "") : "";
    const powL = kind === "eve" ? (pow && pow.tomorrow ? B.powT(pow.tomorrow.url) : B.powN) : (pow && pow.today && pow.today.changes && pow.today.changes.length ? B.powCh(pow.today.changes.length) : "");
    return [B[kind], lv, "",
      B.since(kyivTime(new Date(from).toISOString())),
      alarm ? (alarm[1] ? B.alarms(alarm[0], alarm[1]) : B.noAlarm) : "",
      toward.length ? B.toward(toward.length, kyivTime(new Date(toward[toward.length - 1].t).toISOString())) : B.noToward,
      impact.length ? B.impact(impact.length, impact[impact.length - 1].x.slice(0, 160)) : B.noImpact,
      obl ? B.obl(obl, oblHurt) : "",
      night && (night[0] || night[1]) ? B.nat(night[0], night[1]) : "", "",
      fc, fcSrc,
      al ? B.alarm(kind === "eve" ? 12 : 6, al.pct, al.days) : "",
      o.hitRisk ? B.hit[o.hitRisk.k] : "", powL, wxL,
      th.level >= 3 ? B.advice : "", `${T.app}: ${SITE}`].filter((x, i, a) => x || (x === "" && a[i - 1])).join("\n").replace(/\n{3,}/g, "\n\n");
  });
  await kv(env).put("brief_last", JSON.stringify({ at: now, level: th.level, attack: o.attack })).catch(() => {});
}
// Lagestufe 1–5 aus Meldungen, Alarmdauer und landesweiter Lage
const LEVEL_NAMES = ["", "calm", "normal", "raised", "high", "critical"];
function windowCounts(ev, from, to) {
  const c = Object.fromEntries(Object.keys(W).map((k) => [k, 0]));
  let score = 0;
  for (const [t, k] of ev) if (t > from && t <= to) { c[k]++; score += W[k]; }
  c.score = Math.round(score * 10) / 10;
  return c;
}
function dayLevel(c, base, night) {
  const massive = night && (night[0] >= 300 || night[1] >= 20);
  if (c.cityHurt) return 4; // Verletzte/Tote in der Stadt: 24 Std. mind. Stufe 4, die ersten 6 Std. Stufe 5 (siehe assessThreat)
  if (c.heavyCity && (c.boom || c.cityHit || massive)) return 5;
  if (c.cityHit || c.boom || c.killed || c.heavyCity || massive || (base && c.score >= 2 * base)) return 4;
  if (c.city >= 3 || c.heavy || c.hurt || (base && c.score >= 1.3 * base)) return 3;
  if (base && c.score <= 0.6 * base && !c.city) return 1;
  return 2;
}
// Wahrscheinlichkeit eines Alarms in der Stadt in den nächsten `h` Stunden: Anteil der letzten Tage (lückenlos erfasst),
// an denen es im selben Uhrzeit-Fenster Alarm gab.
function alarmChance(hist, h) {
  if (!hist) return null;
  const now = Date.now(), spans = hist.done.concat(hist.open !== null ? [[hist.open, now]] : []);
  const cover = hist.cover || hist.start;
  let n = 0, hit = 0;
  for (let k = 1; k <= 14; k++) {
    const a = now - k * DAY, b = a + h * 3600e3;
    if (a < cover) break;
    n++;
    if (spans.some(([x, y]) => y > a && x < b)) hit++;
  }
  return n >= 3 ? { pct: Math.round((100 * hit) / n), days: n } : null;
}
function assessThreat(st, last24h, nation, hist) {
  if (!st || !st.ev) return null;
  const now = Date.now();
  const ready = TG_CHANNELS.every(([, k]) => st.done[k]);
  const days = [];
  for (let k = 0; k < BASE_DAYS; k++) days.push(windowCounts(st.ev, now - (k + 1) * DAY, now - k * DAY));
  const nightOf = (k) => st.nights[kyivDay(now - k * DAY)] || null;
  const prev = days.slice(1).map((d) => d.score).sort((a, b) => a - b);
  const base = ready && prev.length ? Math.max(3, prev[Math.floor(prev.length / 2)]) : null; // Median der Vortage
  // heute: ein vergangener Großangriff hebt die aktuelle Stufe nicht (läuft er noch, zählt die akute Phase)
  const levels = days.map((d, k) => dayLevel(d, base, k === 0 ? null : nightOf(k)));
  const c = days[0], h6 = windowCounts(st.ev, now - 6 * 3600e3, now);
  let level = levels[0];
  const why = [];
  if (c.cityHurt) why.push("cityHurt");
  else if (c.cityHit) why.push("cityHit24");
  if (h6.cityHurt) level = Math.max(level, 5);
  if (h6.heavyCity) { level = Math.max(level, 4); why.push("heavyCity6"); }
  if (h6.boom || h6.cityHit) why.push("hit6");
  else if (c.boom && !c.cityHit) why.push("boom24"); // Tagesstufe ohne Begründung vermeiden
  if (c.heavyCity && !h6.heavyCity) why.push("heavyCity24");
  if (nation && nation.level === "major") { level = Math.max(level, 4); why.push("nationMajor"); }
  if (nation && nation.level === "high") { level = Math.max(level, 3); why.push("nationHigh"); }
  if (last24h && last24h.rel === "higher") { level = Math.max(level, 3); why.push("alarmHigher"); }
  if (h6.cityHit) level = 5; // bestätigter Treffer in der Stadt: 6 Std. Stufe 5, danach 24 Std. mind. Stufe 4
  if (h6.boom && nation && nation.level !== "normal") level = 5;
  const n0 = nightOf(0);
  if (n0 && (n0[0] >= 300 || n0[1] >= 20)) why.push("massive");
  // Entwicklung: letzte 3 Tage gegen die 4 Tage davor
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const recent = avg(days.slice(0, 3).map((d) => d.score)), before = avg(days.slice(3).map((d) => d.score));
  const trend = !ready ? null : recent >= before * 1.3 && recent - before >= 2 ? "up" : recent <= before * 0.75 && before - recent >= 2 ? "down" : "flat";
  const lastOf = (k) => { for (let i = st.ev.length - 1; i >= 0; i--) if (k.includes(st.ev[i][1])) return new Date(st.ev[i][0]).toISOString(); return null; };
  // Vorwarnung: Raketenstart in den letzten 3 Stunden
  const strat = st.ev.filter(([t, k]) => k === "strat" && t > now - 3 * 3600e3).map(([t]) => t);
  let air = assessAir(st);
  // Angriff vorbei: landesweit wieder übliche Alarmlage und seit 60 Min. keine neue Raketenmeldung → akute Phase endet
  if (air && (air.phase === "launched" || air.phase === "launchedFar") && nation && nation.level === "normal") {
    const lastRel = Math.max(0, ...((st.air || []).filter((a) => AIR_RANK[a.ph] >= 2 || a.ph === "ballistic").map((a) => a.t)));
    if (Date.now() - lastRel > 60 * 60e3) air = null;
  }
  const warn = air ? air.since : strat.length ? new Date(strat[0]).toISOString() : null;
  const levelBase = level;
  if (air) { level = Math.max(level, air.level); why.unshift("air_" + air.phase); }
  // Großangriffe der letzten 14 Tage (Morgenbilanz der Luftwaffe)
  const massive = Object.entries(st.nights).filter(([, v]) => v[0] >= 300 || v[1] >= 20).map(([d, v]) => ({ day: d, d: v[0], m: v[1] })).sort((a, b) => (a.day < b.day ? -1 : 1));
  // Ausblick Großangriff (1–3 Tage): Hinweise der Beobachter in den letzten 72 Std. + Abstand zum letzten Großangriff
  // nur Hinweise seit dem letzten Großangriff (Morgenbilanz gegen 12 Uhr Kyjiw)
  const cut = massive.length ? Date.parse(massive[massive.length - 1].day + "T10:00:00Z") : 0;
  const m72 = windowCounts(st.ev, Math.max(now - 3 * DAY, cut), now);
  // Mit gespeicherten Originaltexten neu bewerten (Korrekturen der Erkennung wirken so auch rückwirkend)
  if (st.fcxInit === 2) {
    const from = Math.max(now - 3 * DAY, cut);
    const F = (st.fcx || []).filter((f) => f.t > from && f.t <= now).map((f) => classifyMonitor(f.x)).filter(Boolean);
    m72.prep = F.filter((c) => c === "prep").length; m72.prepStrong = F.filter((c) => c === "prepStrong").length; m72.bombers = F.filter((c) => c === "bombers").length;
  }
  const sinceMassive = massive.length ? Math.floor((now - Date.parse(massive[massive.length - 1].day + "T12:00:00Z")) / DAY) : null;
  let fscore = m72.prep + 3 * m72.prepStrong + m72.bombers + (sinceMassive === null || sinceMassive >= 7 ? 1 : 0);
  const forecast = {
    level: !st.done.monitor ? null : m72.prepStrong >= 2 || fscore >= 5 ? 3 : fscore >= 3 ? 2 : fscore >= 1 ? 1 : 0, // 0 niedrig … 3 hoch
    prep: m72.prep, strong: m72.prepStrong, bombers: m72.bombers, sinceMassive, score: fscore,
  };
  // ---------- Prognose für Tschernihiw in drei Zeiträumen ----------
  // Erfahrungswerte aus 3 Wochen Meldungen (Nov. 2026): Explosion/Einschlag in der Stadt in einem 3-Std.-Fenster ≈ 5 %,
  // nach einer Meldung „Drohne/Rakete auf/an Tschernihiw“ ≈ 12 %. Großangriffe: Ankündigungen der Beobachter
  // gingen beiden Großangriffen im Nov. voraus (Ausblick „wahrscheinlich“ jeweils am Vortag).
  const C = assessCity(st);
  const towardRecent = (st.city || []).filter((x) => x.k === "toward" && x.t > now - 60 * 60e3);
  let hitRisk = { k: "low", pct: 5 };
  if (towardRecent.length) hitRisk = { k: "raised", pct: 12 };
  if (air && (air.phase === "launched" || air.phase === "bombers")) hitRisk = { k: towardRecent.length ? "high" : "raised", pct: null };
  if (air && (air.phase === "missilesNorth" || air.phase === "ballisticNorth")) hitRisk = { k: "high", pct: null };
  const alarm6 = alarmChance(hist, 6);
  const fcItems = (st.fcx || []).filter((f) => f.t > Math.max(now - 3 * DAY, cut) && classifyMonitor(f.x))
    .sort((a, b) => (a.c === "prepStrong") - (b.c === "prepStrong") || a.t - b.t).slice(-3).reverse().map((f) => ({ at: new Date(f.t).toISOString(), c: f.c, x: f.x, k: keySentence(f.x) }));
  const outlook = {
    now: air ? air.phase : towardRecent.length ? "toward" : null,
    hitRisk, alarm6, towardRecent: towardRecent.length,
    attack: forecast.level, // 0 wenig wahrscheinlich … 3 wahrscheinlich
    attackItems: fcItems,
  };
  // Gefahrenstufe = höchster Wert aus Jetzt, nächsten Stunden und nächsten Tagen
  if (towardRecent.length) { level = Math.max(level, 4); why.unshift("towardCity"); }
  if (forecast.level === 3) { level = Math.max(level, 4); why.push("attackLikely"); }
  else if (forecast.level === 2) { level = Math.max(level, 3); why.push("attackRaised"); }
  return {
    level, levelBase, name: LEVEL_NAMES[level], why, trend, base, ready, counts: c, h6, warn, air, forecast, outlook, dest: assessDest(st), city: C, at: st.at ? new Date(st.at).toISOString() : null, warnAt: strat.length ? new Date(strat[strat.length - 1]).toISOString() : null, massive,
    days: days.map((d, k) => ({ ...d, level: levels[k], night: nightOf(k) })),
    lastCity: lastOf(["city", "heavyCity"]), lastHit: lastOf(["boom", "cityHit", "cityHurt"]),
  };
}

// ---------- Dashboard „Zahlen“ (/stats) ----------
const ARRIVAL = Date.parse("2026-11-23T14:00:00Z"); // Ankunft in Tschernihiw (23.11., ca. 16 Uhr Kyjiw)
function kyivOffset(t) { // ms, Kyjiw gegenüber UTC
  const s = new Date(t).toLocaleString("sv-SE", { timeZone: "Europe/Kyiv" }).replace(" ", "T") + "Z";
  return Math.round((Date.parse(s) - t) / 900000) * 900000;
}
function kyivMidnight(t) { const off = kyivOffset(t); return Math.floor((t + off) / DAY) * DAY - off; }
async function buildStats(env) {
  const now = Date.now(), hist = await readHist(env), st = (await kv(env).get("threat3", "json")) || {};
  const spans = hist ? hist.done.concat(hist.open !== null ? [[hist.open, now]] : []) : [];
  const cover = hist ? hist.cover || hist.start : now;
  const mid = kyivMidnight(now);
  // Kalendertage (Kyjiw), heute zuerst: Alarmstunden, Anzahl, längster Alarm, Stundenraster (Minuten je Stunde)
  const days = [];
  for (let k = 0; k < 14; k++) {
    const a = mid - k * DAY, b = Math.min(a + DAY, now);
    if (a + DAY <= cover) break;
    const [h, c] = alarmHours(spans, Math.max(a, cover), b);
    let longest = 0;
    for (const [x, y] of spans) if (y > a && x < b) longest = Math.max(longest, Math.min(y, b) - Math.max(x, a));
    const hours = [];
    for (let i = 0; i < 24; i++) {
      const ha = a + i * 3600e3, hb = ha + 3600e3;
      hours.push(ha >= now || hb <= cover ? null : Math.round(alarmHours(spans, ha, Math.min(hb, now))[0] * 60));
    }
    const ev = windowCounts(st.ev || [], a, b);
    days.push({ day: kyivDay(a + 3600e3), alarmH: Math.round(h * 10) / 10, alarms: c, longestMin: Math.round(longest / 60000), hours, partial: a < cover,
      ev: { city: ev.city + ev.heavyCity, boom: ev.boom, cityHit: ev.cityHit + ev.cityHurt, cityHurt: ev.cityHurt, hit: ev.hit, hurt: ev.hurt, killed: ev.killed, oblast: ev.oblast, transit: ev.transit, heavy: ev.heavy } });
  }
  // seit Ankunft
  const [sh, sc] = alarmHours(spans, Math.max(ARRIVAL, cover), now);
  const sinceDays = (now - ARRIVAL) / DAY;
  // landesweit: Drohnen und Raketen je Nacht/Tag (Bilanz der Luftwaffe)
  const nights = Object.entries(st.nights || {}).sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(-14).map(([d, v]) => ({ day: d, d: v[0], m: v[1], massive: v[0] >= 300 || v[1] >= 20 }));
  return {
    at: new Date(now).toISOString(),
    since: { from: new Date(ARRIVAL).toISOString(), alarms: sc, alarmH: Math.round(sh), days: Math.floor(sinceDays), complete: cover <= ARRIVAL },
    days, nights, snaps: (await kv(env).get("snaps", "json")) || [],
  };
}
// stündliche Momentaufnahme von Stufe und Prognose (für Verlauf und spätere Trefferquote)
async function snapshot(env, th, nation, cityAlert) {
  const hour = Math.floor(Date.now() / 3600e3);
  const s = (await kv(env).get("snaps", "json")) || [];
  if (s.length && s[s.length - 1].h === hour) return;
  s.push({ h: hour, l: th.level, b: th.levelBase, f: th.forecast ? th.forecast.level : null, a: th.air ? AIR_RANK[th.air.phase] || 0 : 0, n: nation ? nation.active : null, c: cityAlert ? 1 : 0 });
  await kv(env).put("snaps", JSON.stringify(s.filter((x) => x.h > hour - 14 * 24)));
}

// ---------- Zugang: Code einmal pro Gerät, danach Geräte-Schlüssel ----------
const PIN_FAIL_MAX = 20; // Fehlversuche insgesamt je Stunde (begrenzt auch die KV-Schreibvorgänge)
async function checkPin(env, p) {
  if (typeof p !== "string" || !/^[0-9A-Za-z]{4,32}$/.test(p)) return "bad";
  const fails = Number((await kv(env).get("pinfail")) || 0);
  if (fails >= PIN_FAIL_MAX) return "locked";
  const stored = await kv(env).get("alivePin");
  if (stored && stored === (await subId("pin:" + p))) return "ok";
  await kv(env).put("pinfail", String(fails + 1), { expirationTtl: 3600 });
  return "wrong";
}
async function newDeviceToken(env) {
  const tok = b64u(crypto.getRandomValues(new Uint8Array(24)));
  await kv(env).put("tok:" + (await subId("tok:" + tok)), JSON.stringify({ t: Date.now() }));
  return tok;
}
async function tokenOk(env, request) {
  const tok = request.headers.get("x-token") || "";
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(tok)) return false;
  return !!(await kv(env).get("tok:" + (await subId("tok:" + tok))));
}
// nur echte Push-Dienste der Browser (Chrome/Android, Firefox, Safari/iOS, Edge)
const PUSH_HOST = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/;

// ---------- Handler ----------
async function liveData(env) {
    let areas, source;
    try {
      [areas, source] = await getAreas();
    } catch (e) {
      return { error: "Quellen nicht erreichbar" };
    }
    let hist = null, spans = null, threat = null, hRaw = null;
    try { const h = await readHist(env); hRaw = h; hist = last24(h); spans = alarms24(h); } catch (e) {}
    const nation = areas._nation || null, map = areas._map || null;
    delete areas._nation; delete areas._map;
    try { if (kv(env)) threat = assessThreat(await kv(env).get("threat3", "json"), hist, nation, hRaw); } catch (e) {}
    const updated = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const tp = kv(env) ? await kv(env).get("trip_pos", "json").catch(() => null) : null;
    delete areas._states;
    const wx = kv(env) ? await kv(env).get("wx", "json").catch(() => null) : null;
    return ({ updated, source, areas, nation, map, last24h: hist, alarms24: spans, threat, trip: tripOn(Date.now(), tp), wx });
}
// Tschernihiw-Reiter und Zahlen: einmal täglich (08:00 Kyjiw) eingefrorene Zusammenfassung
async function dailySnap(env, force) {
  const [kd, kt] = new Date().toLocaleString("sv-SE", { timeZone: "Europe/Kyiv" }).split(" ");
  const daily = kt >= "08:00" && (await kv(env).get("dsnap_day")) !== kd;
  // Großangriff (angekündigt oder läuft): Zusammenfassung alle 2 Min. neu, wie früher die News
  const aa = await kv(env).get("airAlert", "json").catch(() => null), tf = await kv(env).get("threatForecast", "json").catch(() => null);
  const ca = await kv(env).get("cityAttack", "json").catch(() => null);
  const attack = !!((aa && aa.rank > 0 && Date.now() - aa.at < 12 * 3600e3) || (tf && Date.now() - tf.at < 6 * 3600e3) || (ca && Date.now() - ca.at < 6 * 3600e3));
  const old = !daily && !force ? await kv(env).get("dsnap", "json").catch(() => null) : null;
  if (!force && !daily && !(attack && (!old || Date.now() - Date.parse(old.at) >= 2 * 60e3))) return null;
  const live = await liveData(env);
  if (live.error) return null;
  delete live.trip; delete live.wx;
  const news = { uk: await getNews("uk", env, null), de: await getNews("de", env, null) };
  const stats = daily || force || !old ? await buildStats(env) : old.stats; // Statistik nur einmal täglich
  const snap = { at: new Date().toISOString(), live, news, stats, attack };
  await kv(env).put("dsnap", JSON.stringify(snap));
  if (daily) await kv(env).put("dsnap_day", kd);
  return snap;
}
export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: HEADERS });
    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";

    if (path === "/stats") {
      if (!kv(env)) return json({ error: "Kein KV-Speicher verbunden" }, 503);
      const sn = await kv(env).get("dsnap", "json"); // nur einmal am Tag neu
      return json(sn && sn.stats ? sn.stats : await buildStats(env), 200, { "cache-control": "public, max-age=300" });
    }
    if (path === "/daily") {
      if (!kv(env)) return json({ error: "Kein KV-Speicher verbunden" }, 503);
      const lang = new URL(request.url).searchParams.get("lang") === "de" ? "de" : "uk";
      const sn = (await kv(env).get("dsnap", "json")) || (await dailySnap(env, true));
      if (!sn) return json({ error: "Noch keine Zusammenfassung" }, 503);
      return json({ at: sn.at, live: sn.live, news: sn.news[lang], attack: !!sn.attack }, 200, { "cache-control": `public, max-age=${sn.attack ? 60 : 300}` });
    }
    if (path === "/news") {
      const lang = new URL(request.url).searchParams.get("lang");
      return json(await getNews(lang, env, ctx), 200, { "cache-control": "public, max-age=60" });
    }
    if (path === "/vapid") {
      if (!kv(env)) return json({ error: "Kein KV-Speicher verbunden" }, 503);
      return json({ key: (await getVapid(env)).pub }, 200, { "cache-control": "no-store" });
    }
    if (path === "/tg/setup") {
      if (!env.TG_TOKEN || !kv(env)) return json({ error: "TG_TOKEN oder KV fehlt" }, 503);
      const url = new URL(request.url);
      const info = await tgCall(env, "getWebhookInfo", {});
      if (info.result && info.result.url === url.origin + "/tg") return json({ ok: true, telegram: "Webhook is already set" }, 200, { "cache-control": "no-store" });
      const r = await tgCall(env, "setWebhook", { url: url.origin + "/tg", secret_token: await tgSecret(env), allowed_updates: ["message"], drop_pending_updates: true });
      await tgCall(env, "setMyCommands", { commands: [{ command: "status", description: "Статус / Status" }, { command: "ok", description: "✓ Все гаразд / Alles gut" }] });
      return json({ ok: !!r.ok, telegram: r.description || "" }, 200, { "cache-control": "no-store" });
    }
    if (path === "/tg" && request.method === "POST") {
      if (!env.TG_TOKEN || !kv(env)) return new Response("no", { status: 503 });
      if (request.headers.get("x-telegram-bot-api-secret-token") !== (await tgSecret(env))) return new Response("forbidden", { status: 403 });
      let upd;
      try { upd = await request.json(); } catch (e) { return new Response("ok"); }
      try { await tgHandle(env, upd); } catch (e) {}
      return new Response("ok");
    }
    if (path === "/auth" && request.method === "POST") {
      if (!kv(env)) return json({ error: "Kein KV-Speicher verbunden" }, 503);
      const nostore = { "cache-control": "no-store" };
      let p = null;
      try { p = (await request.json()).p; } catch (e) {}
      const r = await checkPin(env, p);
      if (r === "ok") return json({ token: await newDeviceToken(env) }, 200, nostore);
      if (r === "locked") return json({ error: "Zu viele Versuche, bitte in einer Stunde wieder" }, 429, nostore);
      return json({ error: "Code falsch" }, r === "bad" ? 400 : 403, nostore);
    }
    if (path === "/alive/pin" && request.method === "POST") {
      if (!kv(env)) return json({ error: "Kein KV-Speicher verbunden" }, 503);
      const nostore = { "cache-control": "no-store" };
      if (await kv(env).get("alivePin")) return json({ error: "Code ist schon festgelegt" }, 409, nostore);
      let p = null;
      try { p = (await request.json()).p; } catch (e) {}
      if (typeof p !== "string" || !/^[0-9A-Za-z]{4,32}$/.test(p)) return json({ error: "Code fehlt" }, 400, nostore);
      await kv(env).put("alivePin", await subId("pin:" + p));
      return json({ ok: true }, 200, nostore);
    }
    if (path === "/trip") { // Reise: letzte Etappe/Ort lesen (GET) oder melden (POST), nur mit Geräte-Schlüssel
      if (!kv(env)) return json({ error: "Kein KV-Speicher verbunden" }, 503);
      const nostore = { "cache-control": "no-store" };
      if (!(await tokenOk(env, request))) return json({ error: "Gerät nicht freigeschaltet" }, 401, nostore);
      if (request.method === "POST") {
        let b = null; try { b = await request.json(); } catch (e) {}
        const r = await tripReport(env, b);
        return r ? json(r, 200, nostore) : json({ error: "Angabe fehlt" }, 400, nostore);
      }
      const pos = (await kv(env).get("trip_pos", "json")) || {};
      if (pos.stateId) try { const [ar] = await getAreas(); const x = ar._states && ar._states[pos.stateId]; if (x) pos.stateStatus = x.status; } catch (e) {}
      return json(pos, 200, nostore);
    }
    if (path === "/alive") {
      if (!kv(env)) return json({ error: "Kein KV-Speicher verbunden" }, 503);
      const nostore = { "cache-control": "no-store" };
      if (!(await tokenOk(env, request))) return json({ error: "Gerät nicht freigeschaltet" }, 401, nostore);
      // { at: letzte Bestätigung, list: alle Bestätigungen der letzten 24 Stunden }
      if (request.method === "POST") {
        let kind = "ok";
        try { const b = await request.json(); if (b && b.kind === "shelter") kind = "shelter"; } catch (e) {}
        const prev = await kv(env).get("alive:main", "json");
        const r = await confirmAlive(env, kind);
        // per Telegram melden (nicht doppelt innerhalb von 2 Min.)
        if (!(prev && (prev.kind || "ok") === kind && Date.now() - Date.parse(prev.at) < 120e3))
          await tgBroadcast(env, (T) => (kind === "shelter" ? T.shelterApp : T.okApp)(kyivTime(r.at)));
        return json(r, 200, nostore);
      }
      const last = await kv(env).get("alive:main", "json");
      if (last && last.list) last.list = last.list.filter((x) => Date.now() - Date.parse(x) < DAY);
      if (last && last.note && Date.now() - Date.parse(last.note.at) > DAY) last.note = null;
      return json(last || {}, 200, nostore);
    }
    if (path === "/event") {
      if (!kv(env)) return json({}, 200, { "cache-control": "no-store" });
      const list = [await kv(env).get("event", "json"), await kv(env).get("daily", "json")];
      const newest = list.filter(Boolean).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
      return json(newest || {}, 200, { "cache-control": "no-store" });
    }
    if (request.method === "POST" && ["/subscribe", "/unsubscribe", "/test"].includes(path)) {
      if (!kv(env)) return json({ error: "Kein KV-Speicher verbunden" }, 503);
      if (!(await tokenOk(env, request))) return json({ error: "Gerät nicht freigeschaltet" }, 401);
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: "Ungültige Anfrage" }, 400); }
      const endpoint = (body.subscription && body.subscription.endpoint) || body.endpoint;
      let host = "";
      try { host = new URL(endpoint).hostname; } catch (e) {}
      if (!/^https:\/\//.test(endpoint || "") || !PUSH_HOST.test(host)) return json({ error: "Ungültiges Abo" }, 400);
      const id = "sub:" + (await subId(endpoint));
      if (path === "/subscribe") {
        const old = (await kv(env).get(id, "json")) || {};
        await kv(env).put(id, JSON.stringify({ ...old, endpoint, lang: ["de", "ru"].includes(body.lang) ? body.lang : "uk", t: Date.now() }));
        return json({ ok: true });
      }
      if (path === "/unsubscribe") {
        await kv(env).delete(id);
        return json({ ok: true });
      }
      // /test: nur an bereits gespeicherte Abos
      const s = await kv(env).get(id, "json");
      if (!s) return json({ error: "Abo nicht gefunden" }, 404);
      const status = await sendPush(s.endpoint, await getVapid(env));
      return json({ ok: status >= 200 && status < 300, status });
    }

    const d = await liveData(env);
    return d.error ? json(d, 502) : json(d);
  },

  async scheduled(event, env, ctx) {
    let areas;
    try { [areas] = await getAreas(); } catch (e) { if (kv(env)) await watchdog(env, null, false).catch(() => {}); return; }
    const transition = await record(env, areas.chernihiv_city);
    if (!kv(env)) return;
    // Reise: ist Tetiana aus Tschernihiw weg, keine Tschernihiw-Warnungen (nur noch ihre Region, siehe tripTick)
    const tRegion = tripRegion(await kv(env).get("trip_pos", "json").catch(() => null)), away = !!(tRegion && !tRegion.home);
    if (transition && !away && !QUIET) {
      await kv(env).put("event", JSON.stringify({ kind: transition, at: new Date().toISOString(), scope: areas.chernihiv_city.scope || null }));
      await pushAll(env);
    }
    // Lagebild aktualisieren; bei Anstieg auf Stufe 4 oder 5 per Telegram warnen
    try {
      const st = await updateThreat(env);
      const hh = await readHist(env);
      const th = assessThreat(st, last24(hh), areas._nation || null, hh);
      // Jeder Schritt einzeln abgesichert: ein Fehler darf die Lage-Meldungen nicht verhindern
      if (th && th.ready && !away) await threatAlert(env, th, st).catch(() => {});
      await watchdog(env, st, true).catch(() => {});
      if (!(await kv(env).get("tripReset1"))) { // Tests vom 6.12. zurücksetzen (einmalig)
        await kv(env).delete("trip_pos"); await kv(env).delete("trip_st"); await kv(env).put("tripReset1", "1");
      }
      await tripTick(env, areas, st).catch(() => {});
      const wx = await refreshWx(env).catch(() => null); // Straßenglätte
      await tripUpdate(env).catch(() => {});
      ctx.waitUntil(dailySnap(env).catch(() => {}));
      await wxAlert(env, wx).catch(() => {});
      if (th && !away && !QUIET) await airDigest(env, st, th.air).catch(() => {});
      // News vorbereiten: jede Minute eine Sprache, also jede Sprache alle 2 Min. frisch
      ctx.waitUntil(refreshNews(env, new Date().getUTCMinutes() % 2 ? "de" : "uk").catch(() => {}));
      if (th && th.ready && new Date().getUTCMinutes() < 5) await snapshot(env, th, areas._nation || null, areas.chernihiv_city.status === "alert");
      // Abend- und Morgen-Lage (je einmal am Tag)
      const [kd, kt] = new Date().toLocaleString("sv-SE", { timeZone: "Europe/Kyiv" }).split(" ");
      // Fenster 2 Std.: fällt eine Minute aus, versucht es die nächste. Erst nach Erfolg als erledigt markieren.
      for (const [kind, from, to] of [["eve", "20:00", "22:00"], ["morn", "08:00", "10:00"]]) {
        if (!QUIET && th && th.ready && kt >= from && kt < to && (await kv(env).get("brief_" + kind)) !== kd) {
          try { await tgBriefing(env, th, hh, kind, st); await kv(env).put("brief_" + kind, kd); }
          catch (e) { // höchstens 3 Versuche, damit niemand doppelte Nachrichten bekommt
            const fk = "brief_err_" + kind, f = String((await kv(env).get(fk)) || "");
            const n = f.startsWith(kd + ":") ? +f.split(":")[1] + 1 : 1;
            await kv(env).put(fk, kd + ":" + n);
            if (n >= 3) await kv(env).put("brief_" + kind, kd);
            if (n === 1 || n >= 3) await adminSend(env, `⚙️ Selbstkontrolle: ${kind === "eve" ? "Abend" : "Morgen"}-Lage ${n >= 3 ? "endgültig nicht" : "noch nicht"} verschickt (${String((e && e.message) || e).slice(0, 200)}).${n >= 3 ? " Bitte Claude Bescheid geben." : " Neuer Versuch in einer Minute."}`).catch(() => {});
          }
        }
      }
    } catch (e) {}
    // Tageszusammenfassung um 8:00 Uhr Kyjiwer Zeit (einmal pro Tag)
    const kyiv = new Date().toLocaleString("sv-SE", { timeZone: "Europe/Kyiv" }); // "2026-11-24 08:00:12"
    const [day, time] = kyiv.split(" ");
    if (time >= "08:00" && time < "08:10" && (await kv(env).get("dailySent")) !== day) {
      await kv(env).put("dailySent", day);
      const sum = last24(await readHist(env));
      await kv(env).put("daily", JSON.stringify({ kind: "daily", at: new Date().toISOString(), ...(sum || {}) }));
      if (!QUIET) await pushAll(env, (s) => s.daily);
    }
  },
};
