// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Alessandro Pomponi. This program is free software under the GNU Affero General Public License v3 or later; see LICENSE.
//
// Orbis Viaris Charge Report - Cloudflare Worker (API + pages + scheduled download from the charger + OCPP server)
// Everything about the installation (charger address, title, time zone, currency, email, legal texts, card fee)
// is entered from the web page: nothing in the code is specific to one installation.
import { HTML, LOGIN, INVITO, SETUP } from "./ui.js";
import { STILE } from "./stile.js";
import { ICONE } from "./icone.js";
import { ARCHIVIO_HTML } from "./archivio.js";
import { LINGUE, LOCALE, linguaRichiesta, conLingua, lingueMessaggio, tm } from "./lingue.js";
// version shown next to the title, read from package.json (semver: fix -> patch, new feature -> minor)
import pkg from "../package.json";
const VERSIONE = "v" + pkg.version;
// every page gets the global stylesheet (stile.js) at the end of <head> and the version next to the title
const conStile = (h) => h.replace("</head>", "<style>\n" + STILE + "\n</style>\n</head>").replace(/__VERSION__/g, VERSIONE);
// prepared at the first page request, not at start-up: the cron and the APIs do not use them and must not pay for them
const PAGINE = {};
const base = (k) => PAGINE[k] || (PAGINE[k] = conStile({ HTML, LOGIN, INVITO, SETUP }[k]));
const escHtml = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
// site title from Settings, language of the request (dictionary of the page included)
const pagina = (h, req) => conLingua(h.replaceAll("__TITLE__", () => escHtml(TITOLO)), linguaRichiesta(req));
// anti-bot check (Cloudflare Turnstile) on registration, optional: TURNSTILE_SITE_KEY in wrangler.toml and the TURNSTILE_SECRET secret.
// The page only holds the container: widget and script load when "Registrati" is opened (mostra() in ui.js), so every
// solved check really reaches siteverify when the registration is sent.
const turnstileAttivo = (env) => !!(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET);
const paginaLogin = (env) => turnstileAttivo(env)
  ? base("LOGIN").replace("__TURNSTILE__", `<div id="ts" data-sitekey="${escHtml(env.TURNSTILE_SITE_KEY)}" data-theme="auto" data-appearance="interaction-only"></div>`)
  : base("LOGIN").replace("__TURNSTILE__", "");
async function verificaTurnstile(env, token, ip) {
  if (!turnstileAttivo(env)) return true;
  if (!token) return false;
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: env.TURNSTILE_SECRET, response: String(token).slice(0, 4000), remoteip: ip }) });
    return !!(await r.json()).success;
  } catch (_) { return false; }
}
// key for the attempt limits: an IPv6 user owns a whole /64, so the limit counts the prefix
// (else changing the last bits dodges it); IPv4 addresses are used as they are
function ipLimite(req) {
  const ip = (req.headers.get("cf-connecting-ip") || "?").toLowerCase();
  if (!ip.includes(":")) return ip;
  if (ip.includes(".")) return ip.split(":").pop();   // ::ffff:1.2.3.4
  const [a, b] = ip.split("::"), testa = a ? a.split(":") : [], coda = b ? b.split(":") : [];
  const tutti = b === undefined ? testa : [...testa, ...Array(Math.max(0, 8 - testa.length - coda.length)).fill("0"), ...coda];
  return tutti.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}
// attempt limit per IP address (besides the one per user name): max errors in 10 minutes; returns true when blocked
async function ipBloccato(env, req, cosa, max) {
  const ip = ipLimite(req), ora = Math.floor(Date.now() / 1000);
  await env.DB.prepare("DELETE FROM tentativi WHERE ts < ?").bind(ora - 600).run();
  return (await env.DB.prepare("SELECT COUNT(*) n FROM tentativi WHERE nome=?").bind(cosa + ":" + ip).first()).n >= max;
}
async function ipErrore(env, req, cosa) {
  await env.DB.prepare("INSERT INTO tentativi VALUES (?, ?)").bind(cosa + ":" + ipLimite(req), Math.floor(Date.now() / 1000)).run();
}

let TITOLO = "EV Charger";            // site title (from Settings, set by leggiConfig on every request)
let TZ = "Europe/Rome";                // time zone for months, reports and dates (from Settings)
let VALUTA = "€";                 // currency symbol (from Settings)
const MESI_EN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];   // English part of emails and messages
const MESI = ["Gennaio", "Febbraio", "Marzo", "Aprile", "Maggio", "Giugno", "Luglio",
  "Agosto", "Settembre", "Ottobre", "Novembre", "Dicembre"];

// ------------------------------------------------------------ local time (any IANA time zone)
const tzFmt = new Map();
function offsetTz(epoch) {             // offset of TZ from UTC at that instant, in seconds
  let f = tzFmt.get(TZ);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "numeric",
      day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    tzFmt.set(TZ, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(epoch * 1000)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) / 1000 - Math.floor(epoch);
}
function epochDaLocale(y, mo, d, h = 0, mi = 0) {   // local wall-clock time -> epoch seconds
  const ts = Date.UTC(y, mo - 1, d, h, mi) / 1000;
  let e = ts - offsetTz(ts);
  e = ts - offsetTz(e);
  return e;
}
function intervalloMese(anno, mese) {
  const [a, m] = mese === 12 ? [anno + 1, 1] : [anno, mese + 1];
  return [epochDaLocale(anno, mese, 1), epochDaLocale(a, m, 1)];
}
const p2 = (n) => String(n).padStart(2, "0");
const isoLocale = (e) => { const d = new Date((e + offsetTz(e)) * 1000); return `${p2(d.getUTCDate())}-${p2(d.getUTCMonth() + 1)}-${d.getUTCFullYear()}`; };
function fmtLocale(epoch) {
  const d = new Date((epoch + offsetTz(epoch)) * 1000);
  return `${p2(d.getUTCDate())}/${p2(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
}

// -------------------------------------------------------------- price lock
// A month's price can be entered whenever you want (even late, when the bill arrives);
// as soon as it is saved the month is locked and can no longer be changed.

// -------------------------------------------------------------- amounts
const r2 = (x) => Math.round(x * 100 + 1e-7) / 100;
const euro = (kwh, prezzo) => (prezzo == null ? null : r2(kwh * prezzo));
const iva = (imp, pct) => (imp == null ? null : r2((imp * pct) / 100));

// Splits a total in cents among items, in proportion to the weights (largest-remainder method):
// the sum of the single sessions always equals the card total.
function ripartisci(totCent, pesi) {
  if (!pesi.length) return [];
  const S = pesi.reduce((a, b) => a + b, 0);
  if (S <= 0) {
    const q = Math.floor(totCent / pesi.length), out = pesi.map(() => q);
    out[0] += totCent - q * pesi.length;
    return out;
  }
  const quote = pesi.map((p) => (totCent * p) / S);
  const out = quote.map(Math.floor);
  const resto = totCent - out.reduce((a, b) => a + b, 0);
  const ord = quote.map((q, i) => [q - Math.floor(q), i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; k < resto; k++) out[ord[k % ord.length][1]]++;
  return out;
}
// Net amount, VAT and total of every single session of a group (same card and same month).
// perSessione=true for app sessions, which are rounded one by one.
function costiGruppo(whList, prezzo, pct, perSessione) {
  if (prezzo == null) return whList.map(() => ({ imp: null, iva: null, tot: null }));
  const impC = perSessione
    ? whList.map((wh) => Math.round(euro(wh / 1000, prezzo) * 100))
    : ripartisci(Math.round(euro(whList.reduce((a, b) => a + b, 0) / 1000, prezzo) * 100), whList);
  const impTot = impC.reduce((a, b) => a + b, 0);
  const ivaC = ripartisci(Math.round(iva(impTot / 100, pct) * 100), impC);
  return impC.map((c, i) => ({ imp: c / 100, iva: ivaC[i] / 100, tot: (c + ivaC[i]) / 100 }));
}
const annoMeseLocale = (epoch) => {
  const d = new Date((epoch + offsetTz(epoch)) * 1000);
  return d.getUTCFullYear() * 100 + d.getUTCMonth() + 1;
};

// -------------------------------------------------------------- card holder history
// A returned card can be reassigned: every session belongs to whoever held the card at that time.
// Each row = one period (tag, nome, dal, al); empty al = card still assigned. Dates can be corrected from the Settings tab.
let nomiTabellaOk = false;
const dataLocale = (s) => {                               // accepts dd-mm-yyyy (also with / or no separators) and yyyy-mm-dd
  const t = String(s || "").trim();
  let m = /^(\d{1,2})[\/.-]?(\d{1,2})[\/.-]?(\d{4})$/.exec(t);
  if (m) return epochDaLocale(+m[3], +m[2], +m[1]);
  m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(t);
  return m ? epochDaLocale(+m[1], +m[2], +m[3]) : null;
};
// consecutive periods of the same card, not retired, where one name contains the other: merged into one, with the latest name
function unisciPeriodi(righe) {
  const via = [], nomi = [];
  let p = null, nomeP = null;
  const chiudi = () => { if (p && nomeP !== p.nome) nomi.push({ tag: p.tag, dal: p.dal, nome: nomeP }); };
  for (const r of righe) {
    if (p && r.tag === p.tag && p.al == null && r.al == null && (norm(r.nome).includes(norm(nomeP)) || norm(nomeP).includes(norm(r.nome)))) {
      via.push({ tag: r.tag, dal: r.dal }); nomeP = r.nome;
      continue;
    }
    chiudi(); p = r; nomeP = r.nome;
  }
  chiudi();
  return { via, nomi };
}
async function syncNomi(env) {
  if (!nomiTabellaOk) {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS tessere_nomi (tag TEXT NOT NULL, nome TEXT NOT NULL, dal INTEGER NOT NULL, al INTEGER, man INTEGER DEFAULT 0, PRIMARY KEY (tag, dal))").run();
    const col = (await env.DB.prepare("PRAGMA table_info(tessere_nomi)").all()).results.map((c) => c.name);
    if (!col.includes("al")) await env.DB.prepare("ALTER TABLE tessere_nomi ADD COLUMN al INTEGER").run();
    if (!col.includes("man")) await env.DB.prepare("ALTER TABLE tessere_nomi ADD COLUMN man INTEGER DEFAULT 0").run();
    const colT = (await env.DB.prepare("PRAGMA table_info(tessere)").all()).results.map((c) => c.name);
    if (colT.length && !colT.includes("attiva")) await env.DB.prepare("ALTER TABLE tessere ADD COLUMN attiva INTEGER NOT NULL DEFAULT 1").run();
    // initial periods (dal 0): start the day before the card's first session
    await env.DB.prepare("UPDATE tessere_nomi SET dal = (SELECT MIN(inizio_utc) - 86400 FROM sessioni WHERE sessioni.tag = tessere_nomi.tag) " +
      "WHERE dal = 0 AND EXISTS (SELECT 1 FROM sessioni WHERE sessioni.tag = tessere_nomi.tag)").run();
    // periods with no sessions still at 1970: start now
    await env.DB.prepare("UPDATE tessere_nomi SET dal = ? WHERE dal = 0").bind(Math.floor(Date.now() / 1000)).run();
    // duplicate periods created when the charger sent back a shorter name (SMITH / A 12 SMITH): merge them
    const u = unisciPeriodi((await env.DB.prepare("SELECT tag, nome, dal, al FROM tessere_nomi ORDER BY tag, dal").all()).results);
    const ops = [...u.via.map((x) => env.DB.prepare("DELETE FROM tessere_nomi WHERE tag=? AND dal=?").bind(x.tag, x.dal)),
      ...u.nomi.map((x) => env.DB.prepare("UPDATE tessere_nomi SET nome=? WHERE tag=? AND dal=?").bind(x.nome, x.tag, x.dal))];
    if (ops.length) await env.DB.batch(ops);
    nomiTabellaOk = true;
  }
  const cor = (await env.DB.prepare("SELECT tag, nome FROM tessere").all()).results;
  const rs = await env.DB.prepare("SELECT valore FROM meta WHERE chiave='rfid_stato'").first();
  let presenti = null;                                       // cards now on the charger (removed ones stay in 'tessere' for the history)
  if (rs) { try { presenti = new Set(JSON.parse(rs.valore).map((x) => x.id)); } catch (_) { presenti = null; } }
  const pm = await env.DB.prepare("SELECT valore FROM meta WHERE chiave='nomi_presenti'").first();
  let prev = null;                                           // cards present at the last check: needed to recognise a card coming back
  if (pm) { try { prev = new Set(JSON.parse(pm.valore)); } catch (_) { prev = null; } }
  const ult = new Map((await env.DB.prepare(
    "SELECT tag, nome, dal, al FROM tessere_nomi n WHERE dal = (SELECT MAX(dal) FROM tessere_nomi WHERE tag = n.tag)").all()).results.map((r) => [r.tag, r]));
  const prima = new Map((await env.DB.prepare("SELECT tag, MIN(inizio_utc) p FROM sessioni GROUP BY tag").all()).results.map((r) => [r.tag, r.p]));
  const ora = Math.floor(Date.now() / 1000), st = [];
  for (const c of cor) {
    if (!c.nome || (presenti && !presenti.has(c.tag))) continue;
    const u = ult.get(c.tag);
    if (!u) {                                                // first time seen: valid from the day before its first use
      const p = prima.get(c.tag);
      st.push(env.DB.prepare("INSERT OR REPLACE INTO tessere_nomi (tag, nome, dal) VALUES (?,?,?)").bind(c.tag, c.nome, p && p < ora ? p - 86400 : ora));
    } else if (u.al != null) {                               // deactivated and now on the charger again (it was not there before): new assignment
      if (prev && !prev.has(c.tag)) st.push(env.DB.prepare("INSERT OR REPLACE INTO tessere_nomi (tag, nome, dal) VALUES (?,?,?)").bind(c.tag, c.nome, ora));
    } else if (u.nome !== c.nome) {
      if (norm(c.nome).includes(norm(u.nome)))              // same name completed (e.g. SMITH -> A 12 SMITH): not a new assignment
        st.push(env.DB.prepare("UPDATE tessere_nomi SET nome=? WHERE tag=? AND dal=?").bind(c.nome, c.tag, u.dal));
      else if (!norm(u.nome).includes(norm(c.nome)))
        st.push(env.DB.prepare("INSERT OR REPLACE INTO tessere_nomi (tag, nome, dal) VALUES (?,?,?)").bind(c.tag, c.nome, ora));
    }
  }
  if (presenti) st.push(env.DB.prepare("INSERT OR REPLACE INTO meta VALUES ('nomi_presenti', ?)").bind(JSON.stringify([...presenti])));
  if (st.length) await env.DB.batch(st);
}
// tag -> [{dal, al, nome}] in date order
async function nomiStorici(env) {
  await syncNomi(env);
  const m = new Map();
  for (const r of (await env.DB.prepare("SELECT tag, nome, dal, al FROM tessere_nomi ORDER BY tag, dal").all()).results) {
    if (!m.has(r.tag)) m.set(r.tag, []);
    m.get(r.tag).push(r);
  }
  return m;
}
function nomeAl(storia, tag, t) {
  const a = storia.get(tag);
  if (!a) return undefined;
  let r = a[0];
  for (const x of a) if (x.dal <= t) r = x;
  return r.al != null && t >= r.al ? undefined : r.nome;     // after deactivation the card belongs to nobody
}

// -------------------------------------------------------------- data access
// Card holders and all prices, loaded once for the reports of a whole year: calling reportMese 12 times without them
// costs about 10 queries per month, over the 50 queries per request allowed by D1 on the free plan.
async function datiAnno(env) {
  const prezzi = (await env.DB.prepare("SELECT anno, mese, eur_kwh, iva FROM prezzi ORDER BY anno, mese").all()).results;
  return { storia: await nomiStorici(env), prezzi };
}

async function reportMese(env, anno, mese, riservato = false, pre = null) {
  const [ini, fin] = intervalloMese(anno, mese);
  const storia = pre ? pre.storia : await nomiStorici(env);
  const pr = pre ? pre.prezzi.find((p) => p.anno === anno && p.mese === mese) || null
    : await env.DB.prepare("SELECT eur_kwh, iva FROM prezzi WHERE anno=? AND mese=?").bind(anno, mese).first();
  const prezzo = pr ? pr.eur_kwh : null;
  const ivaPct = pr ? pr.iva : null;
  const righe = (await env.DB.prepare(
    "SELECT inizio_utc, fine_utc, tag, tag_tipo, energia_wh FROM sessioni " +
    "WHERE inizio_utc >= ? AND inizio_utc < ? ORDER BY inizio_utc").bind(ini, fin).all()).results;

  const perTag = {};
  const app = [];
  for (const s of righe) {
    if (s.tag === "" || s.tag_tipo === "app") {
      if (riservato) app.push({ inizio: fmtLocale(s.inizio_utc), fine: fmtLocale(s.fine_utc), kwh: s.energia_wh / 1000,
        imp: euro(s.energia_wh / 1000, prezzo) });
    } else {
      const nome = nomeAl(storia, s.tag, s.inizio_utc) || "(tessera non in elenco)";
      const d = (perTag[s.tag + "|" + nome] ||= { tag: s.tag, nome, n: 0, wh: 0, sess: [] });
      d.sess.push({ inizio: fmtLocale(s.inizio_utc), fine: fmtLocale(s.fine_utc), kwh: s.energia_wh / 1000 });
      d.n += 1;
      d.wh += s.energia_wh;
    }
  }
  const ivaUsata = ivaPct ?? 0;
  const prec = pr ? null : pre ? pre.prezzi.filter((p) => p.anno * 12 + p.mese < anno * 12 + mese).pop() || null
    : await env.DB.prepare(
      "SELECT iva FROM prezzi WHERE (anno*12+mese) < ? ORDER BY anno DESC, mese DESC LIMIT 1").bind(anno * 12 + mese).first();
  const tessere = Object.values(perTag)
    .sort((a, b) => a.nome.toUpperCase().localeCompare(b.nome.toUpperCase()))
    .map((d) => {
      const kwh = d.wh / 1000;
      const imp = euro(kwh, prezzo);
      const iv = iva(imp, ivaUsata);
      return { tag: d.tag, nome: d.nome, n: d.n, sess: d.sess, kwh, imp, iva: iv, tot: imp == null ? null : r2(imp + iv) };
    });
  for (const d of Object.values(perTag)) {
    const c = costiGruppo(d.sess.map((x) => Math.round(x.kwh * 1000)), prezzo, ivaUsata, false);
    d.sess.forEach((x, i) => Object.assign(x, c[i]));
  }
  if (app.length) {
    const c = costiGruppo(app.map((x) => Math.round(x.kwh * 1000)), prezzo, ivaUsata, true);
    app.forEach((x, i) => Object.assign(x, c[i]));
  }
  const ok = prezzo != null;
  const somma = (arr, k) => arr.reduce((s, x) => s + (x[k] || 0), 0);
  const kT = somma(tessere, "kwh"), kA = somma(app, "kwh");
  const impT = ok ? r2(somma(tessere, "imp")) : null;
  const ivaT = ok ? r2(somma(tessere, "iva")) : null;
  const impA = ok ? r2(somma(app, "imp")) : null;
  const ivaA = iva(impA, ivaUsata);
  return {
    bloccato: prezzo != null,
    riservato, anno, mese, titolo: `${MESI[mese - 1]} ${anno}`, titolo_en: `${MESI_EN[mese - 1]} ${anno}`, prezzo, iva_pct: ivaPct, iva_prec: prec ? prec.iva : 0, tessere, app,
    kwh_tessere: kT, kwh_app: kA, kwh_tot: kT + kA,
    imp_tessere: impT, iva_tessere: ivaT, tot_tessere: ok ? r2(impT + ivaT) : null,
    imp_app: impA, iva_app: ivaA, tot_app: ok ? r2(impA + ivaA) : null,
    imp_tot: ok ? r2(impT + impA) : null, iva_tot: ok ? r2(ivaT + ivaA) : null,
    eur_tot: ok ? r2(impT + impA + ivaT + ivaA) : null,
    sessioni: tessere.reduce((s, t) => s + t.n, 0) + app.length,
  };
}

async function storicoAnno(env, anno, riservato = false) {
  const out = [], pre = await datiAnno(env);
  for (let m = 1; m <= 12; m++) out.push(await reportMese(env, anno, m, riservato, pre));
  return out.map((r) => ({ riservato, mese: r.mese, nome: MESI[r.mese - 1], sessioni: r.sessioni, kwh_tessere: r.kwh_tessere,
    kwh_app: r.kwh_app, kwh_tot: r.kwh_tot, prezzo: r.prezzo, iva_pct: r.iva_pct, imp_tot: r.imp_tot,
    iva_tot: r.iva_tot, eur_tot: r.eur_tot }));
}

async function statoArchivio(env) {
  const r = await env.DB.prepare("SELECT COUNT(*) n, MIN(inizio_utc) a, MAX(fine_utc) b FROM sessioni").first();
  const u = await env.DB.prepare("SELECT valore FROM meta WHERE chiave='ultimo_scarico'").first();
  const e = await env.DB.prepare("SELECT valore FROM meta WHERE chiave='ultimo_errore'").first();
  return { sessioni: r.n, dal: r.a ? fmtLocale(r.a) : null, al: r.b ? fmtLocale(r.b) : null,
    ultimo_scarico: u ? u.valore : null, ultimo_errore: e ? e.valore : null };
}

// -------------------------------------------------------------- installation settings (Settings tab / first run)
// Saved in meta 'config'. The wrangler.toml variables (CHARGER_URL, SITE_TITLE, TIMEZONE, CURRENCY, MAIL_FROM, RESEND_API_KEY)
// are the initial values; what is saved from the page wins.
const CFG_DEFAULTS = {
  title: "EV Charger", url: "", user: "", password: "", header_name: "", header_value: "",
  history_path: "/modules/modulator/historic?from=0&to=-1", tags_path: "/modules/tags?level=file", status_path: "/modules/evsm/elements",
  timeout: 20, auto: true,
  // history response: JSON object whose text field holds the CSV lines (Orbis); empty field = the response itself is CSV
  hist_json_field: "body", hist_sep: ",", hist_skip: 0,
  c_start: 0, c_tag: 7, c_type: 8, c_cont_ini: 9, c_end: 10, c_cont_fin: 13,
  tz: "Europe/Rome", currency: "€", tax_label: "",
  resend_key: "", mail_from: "",          // email via Resend (optional)
  card_fee: 0,                             // card fee shown to whoever requests a card (0 = not shown)
  contact: "",                             // contact of whoever runs the site (Information tab and footer)
  charger_id: "CHARGER",                   // charger identifier in the OCPP address
};
const CFG_NUM = ["timeout", "hist_skip", "c_start", "c_tag", "c_type", "c_cont_ini", "c_end", "c_cont_fin"];
const CFG_STR = ["title", "url", "user", "password", "header_name", "header_value", "history_path", "tags_path", "status_path",
  "hist_json_field", "hist_sep", "tz", "currency", "tax_label", "resend_key", "mail_from", "contact", "charger_id"];

// home-screen icons and web manifest (strumenti/icone.mjs); the app name is the site title from Settings
function icona(url) {
  const png = (b) => new Response(Uint8Array.from(atob(b), (c) => c.charCodeAt(0)), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
  switch (url.pathname) {
    case "/favicon.svg": return new Response(ICONE.svg, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" } });
    case "/apple-touch-icon.png": return png(ICONE.p180);
    case "/icona-192.png": return png(ICONE.p192);
    case "/icona-512.png": return png(ICONE.p512);
    case "/icona-maskable.png": return png(ICONE.p512m);
    case "/manifest.webmanifest":
      return new Response(JSON.stringify({ name: TITOLO, short_name: TITOLO.length > 12 ? TITOLO.slice(0, 12).trim() : TITOLO, start_url: "/", scope: "/", display: "standalone",
        theme_color: "#14213d", background_color: "#14213d",
        icons: [{ src: "/icona-192.png", sizes: "192x192", type: "image/png", purpose: "any" }, { src: "/icona-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/icona-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" }] }),
        { headers: { "content-type": "application/manifest+json", "cache-control": "no-cache" } });
  }
  return null;
}
async function leggiConfig(env, pre) {                   // pre: meta row already read by the 6-hour cron (null if missing)
  const c = { ...CFG_DEFAULTS };
  const E = { url: env.CHARGER_URL, user: env.CHARGER_USER, password: env.CHARGER_PASSWORD, title: env.SITE_TITLE,
    tz: env.TIMEZONE, currency: env.CURRENCY, resend_key: env.RESEND_API_KEY, mail_from: env.MAIL_FROM };
  for (const [k, v] of Object.entries(E)) if (v) c[k] = v;
  const r = pre !== undefined ? pre : await env.DB.prepare("SELECT valore FROM meta WHERE chiave='config'").first();
  if (r) { try { Object.assign(c, JSON.parse(r.valore)); } catch (_) { /* damaged value: ignored */ } }
  TITOLO = c.title || CFG_DEFAULTS.title;
  VALUTA = c.currency || CFG_DEFAULTS.currency;
  for (const k of Object.keys(c)) if (!(k in CFG_DEFAULTS)) delete c[k];   // only known settings: anything else found in the saved value is ignored
  try { new Intl.DateTimeFormat("en-US", { timeZone: c.tz }); TZ = c.tz; } catch (_) { TZ = CFG_DEFAULTS.tz; }
  return c;
}
// what the browser may see: never the charger password or the Resend key
const configPubblica = (c) => { const { password, resend_key, ...x } = c; return { ...x, password_set: !!password, resend_set: !!resend_key }; };

function pulisciConfig(inp, base) {                      // validates what the admin sends and merges it over `base`
  const out = { ...base };
  for (const k of CFG_STR) {
    if (inp[k] === undefined) continue;
    if (["password", "resend_key"].includes(k) && inp[k] === null) continue;   // null = keep the saved secret
    out[k] = String(inp[k]).trim().slice(0, 500);
  }
  for (const k of CFG_NUM) {
    if (inp[k] === undefined || inp[k] === "") continue;
    const n = Math.trunc(+inp[k]);
    if (!Number.isFinite(n) || n < 0 || n > 1000) throw Object.assign(new Error("Numero non valido: " + k), { codice: "bad_config" });
    out[k] = n;
  }
  if (inp.card_fee !== undefined && inp.card_fee !== "") {
    const f = Math.round(+String(inp.card_fee).replace(",", ".") * 100) / 100;
    if (!Number.isFinite(f) || f < 0 || f > 10000) throw Object.assign(new Error("Costo tessera non valido"), { codice: "bad_config" });
    out.card_fee = f;
  }
  if (inp.auto !== undefined) out.auto = !!inp.auto;
  if (out.url && !/^https?:\/\/[^\s]+$/i.test(out.url)) throw Object.assign(new Error("L'indirizzo della colonnina deve iniziare con http:// o https://"), { codice: "bad_url" });
  try { new Intl.DateTimeFormat("en-US", { timeZone: out.tz }); }
  catch (_) { throw Object.assign(new Error("Fuso orario sconosciuto"), { codice: "bad_tz" }); }
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(out.charger_id)) out.charger_id = CFG_DEFAULTS.charger_id;
  if (!out.timeout) out.timeout = CFG_DEFAULTS.timeout;
  if (!out.hist_sep) out.hist_sep = ",";
  if (!out.currency) out.currency = CFG_DEFAULTS.currency;
  return out;
}
const costoTessera = (c) => (c.card_fee > 0 ? `${String(c.card_fee).replace(".", ",")} ${c.currency}` : "");   // "" = no fee to show

// -------------------------------------------------------------- download from the charger
function parseStorico(testo, c) {
  let body = testo;
  if (c.hist_json_field) {
    let j; try { j = JSON.parse(testo); } catch (_) { throw new Error("La risposta dello storico non è JSON (controlla il campo JSON nelle Impostazioni)"); }
    body = j[c.hist_json_field];
    if (typeof body !== "string") throw new Error(`La risposta dello storico non ha il campo di testo "${c.hist_json_field}"`);
  }
  const out = [];
  for (const riga of body.split(/\r?\n/).slice(c.hist_skip)) {
    if (!riga.trim()) continue;
    const x = riga.split(c.hist_sep);
    const ini = parseInt(x[c.c_cont_ini], 10), fin = parseInt(x[c.c_cont_fin], 10);
    const a = parseInt(x[c.c_start], 10), b = parseInt(x[c.c_end], 10);
    if (![ini, fin, a, b].every(Number.isFinite) || x[c.c_tag] === undefined) continue;
    out.push([a, b, x[c.c_tag].trim().toUpperCase(), (x[c.c_type] || "").trim(), ini, fin, fin - ini]);
  }
  return out;
}
function parseTessere(testo) {
  const out = [];
  for (const riga of testo.split(/\r?\n/).slice(1)) {   // first line = list version
    const p = riga.split(";");
    if (p.length >= 3 && p[0].trim()) out.push([p[0].trim().toUpperCase(), p[2].trim()]);
  }
  return out;
}

async function inserisciSessioni(env, sess) {
  let nuove = 0;
  const stmt = env.DB.prepare("INSERT OR IGNORE INTO sessioni VALUES (?,?,?,?,?,?,?)");
  for (let i = 0; i < sess.length; i += 50) {
    const res = await env.DB.batch(sess.slice(i, i + 50).map((s) => stmt.bind(...s)));
    nuove += res.reduce((n, r) => n + (r.meta.changes || 0), 0);
  }
  return nuove;
}

// app sessions imported from Viaris must be marked 'viaris' like the others (fix for an earlier version),
// then the Viaris copies of charges the site already has from OCPP are removed
const sqlDoppioni = (env) => [env.DB.prepare("UPDATE sessioni SET tag_tipo='viaris' WHERE cont_ini_wh=-1 AND tag_tipo='app'"),
  env.DB.prepare("DELETE FROM sessioni WHERE tag_tipo='viaris' AND EXISTS (" +
    " SELECT 1 FROM sessioni c WHERE c.tag_tipo<>'viaris' AND c.tag=sessioni.tag" +
    " AND ABS(c.inizio_utc - sessioni.inizio_utc) <= 180)")];
async function rimuoviDoppioni(env) {
  const r = await env.DB.batch(sqlDoppioni(env));
  return r[1].meta.changes || 0;
}

// attiva = 1 only for cards still on the charger and in state accepted (the others stay in the db for the history)
const stmtTessereAttive = (env, tags) =>
  env.DB.prepare("UPDATE tessere SET attiva = CASE WHEN tag IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END").bind(JSON.stringify(tags));

// cx: context of the 6-hour cron (see scarica), with names and number of charges already read
async function salvaScarico(env, c, testoStorico, testoTessere, cx) {
  const sess = parseStorico(testoStorico, c);
  // from the cron: if the site already has every charge of the charger, only those of the last 2 days of the history are
  // inserted (the others are already there); if any is missing the whole history is inserted again, as before
  let daInserire = sess;
  if (cx && cx.nSess != null && cx.nSess >= sess.length && sess.length) {
    const ultima = Math.max(...sess.map((x) => x[0] || 0));
    daInserire = sess.filter((x) => !(x[0] < ultima - 2 * 86400));
  }
  const nuove = await inserisciSessioni(env, daInserire);
  const avvisi = [];
  if (testoTessere) {
    const st = env.DB.prepare("INSERT INTO tessere (tag, nome) VALUES (?,?) ON CONFLICT(tag) DO UPDATE SET nome = CASE WHEN excluded.nome <> '' THEN excluded.nome ELSE tessere.nome END");
    // the charger truncates long names or sometimes sends back an earlier, shorter name (SMITH for A 12 SMITH):
    // if the db name contains the one read, keep it
    const vecchi = await nomiDb(env, cx);
    const t = parseTessere(testoTessere).filter(([tag, nome]) => !vecchi.has(tag) || !norm(vecchi.get(tag)).includes(norm(nome)));
    const attive = rfidLeggi(testoTessere).filter((x) => x.id && x.stato === "0").map((x) => x.id);
    await env.DB.batch([...t.map((x) => st.bind(...x)), stmtTessereAttive(env, attive)]);
    for (const [tag, nome] of t) if (nome || !vecchi.has(tag)) vecchi.set(tag, nome || vecchi.get(tag) || "");   // names as now in the db, for ripristinaNomi
    if (t.length) await syncNomi(env);
  }
  // a single batch: duplicates, time of the download, error cleared (and from the cron the charger's IP)
  await env.DB.batch([...sqlDoppioni(env), env.DB.prepare("INSERT OR REPLACE INTO meta VALUES ('ultimo_scarico', ?)").bind(new Date().toISOString()),
    env.DB.prepare("DELETE FROM meta WHERE chiave='ultimo_errore'"), ...((cx && cx.scritture) || [])]);
  return { lette: sess.length, nuove, avvisi };
}

// requests to the charger: optional authentication and header from Settings, configurable timeout
function intestazioni(c) {
  const h = { accept: "*/*" };
  if (c.user) h.authorization = "Basic " + btoa(unescape(encodeURIComponent(c.user + ":" + c.password)));
  if (c.header_name && c.header_value) h[c.header_name] = c.header_value;
  return h;
}
const urlCompleto = (c, path) => c.url.replace(/\/$/, "") + (path.startsWith("/") ? "" : "/") + path;
async function oneRequest(url, c, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: intestazioni(c) });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.text();
  } catch (e) {
    if (e.name === "AbortError") throw new Error(`nessuna risposta entro ${Math.round(ms / 1000)} s`);
    throw e;
  } finally {
    clearTimeout(t);
  }
}
// sometimes the charger (or its router) drops every other connection: if the first try gets no answer within
// 8 seconds (or the network refuses it) try once more with the full time; an HTTP error is not repeated
async function conTimeout(url, c, ms) {
  const full = ms || c.timeout * 1000;
  try { return await oneRequest(url, c, Math.min(full, 8000)); }
  catch (e) {
    if (/^HTTP /.test(e.message)) throw e;
    return await oneRequest(url, c, full);
  }
}
// card list paths: read and save (null = card management is not available for this charger)
function rfidPercorsi(c) {
  if (!c.url || !/level=file/.test(c.tags_path || "")) return null;
  return { file: urlCompleto(c, c.tags_path), salva: urlCompleto(c, c.tags_path.replace("level=file", "level=save")) };
}
async function colonninaConfig(env, cx) {           // configuration with the charger address, or a clear error (cx: 6-hour cron, already read)
  const c = cx && cx.c ? cx.c : await leggiConfig(env);
  if (!c.url) throw new Error("Indirizzo della colonnina non impostato (scheda Impostazioni)");
  return c;
}

// public IP the charger's name (DDNS) resolves to, read over DNS-over-HTTPS
async function ipDi(host) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host;
  const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
    { headers: { accept: "application/dns-json" } });
  const a = ((await r.json()).Answer || []).filter((x) => x.type === 1);
  return a.length ? a[a.length - 1].data : null;
}

// The 6-hour cron passes a context cx (see scheduled) with settings, card names and number of charges read in one
// DB.batch; scarica adds the card file just read, so ripristinaNomi does not read it again from the charger
async function scarica(env, cx) {
  try {
    const c = await colonninaConfig(env, cx);
    const storico = await conTimeout(urlCompleto(c, c.history_path), c);
    let tessere = null;
    const per = rfidPercorsi(c);
    if (per) {
      try { tessere = await conTimeout(per.file, c); } catch (_) { /* optional */ }
      if (tessere) { try { await rfidCache(env, rfidLeggi(tessere)); await rfidCopia(env, riempiNomi(rfidLeggi(tessere), await nomiDb(env, cx))); } catch (_) { /* optional */ } }
    }
    let ipSql = null;
    try {                                                   // optional: if DNS does not answer the download is still valid
      const ip = await ipDi(new URL(c.url).hostname);
      if (ip) ipSql = env.DB.prepare("INSERT OR REPLACE INTO meta VALUES ('ultimo_ip', ?)").bind(JSON.stringify({ ip, quando: new Date().toISOString() }));
    } catch (_) { /* ignore */ }
    if (cx) { cx.tessere = tessere; cx.scritture = ipSql ? [ipSql] : []; }
    const esito = await salvaScarico(env, c, storico, tessere, cx);
    if (ipSql && !cx) await ipSql.run();
    return esito;
  } catch (e) {
    const msg = `${new Date().toISOString()} ${e.message || e}`;
    await env.DB.prepare("INSERT OR REPLACE INTO meta VALUES ('ultimo_errore', ?)").bind(msg).run();
    throw e;
  }
}

// connection test from Settings: nothing is saved
async function provaColonnina(c) {
  const out = {};
  async function una(nome, path, parse) {
    const t0 = Date.now();
    try {
      const txt = await conTimeout(urlCompleto(c, path), c);
      let analisi = null, errore = null;
      try { analisi = parse(txt); } catch (e) { errore = msgErrore(e); }
      out[nome] = { ok: !errore, ms: Date.now() - t0, bytes: txt.length, sample: txt.slice(0, 500), ...analisi, errore };
    } catch (e) { out[nome] = { ok: false, ms: Date.now() - t0, errore: msgErrore(e) }; }
  }
  if (!c.url) return { errore: "Indirizzo della colonnina non impostato" };
  await una("history", c.history_path, (t) => { const r = parseStorico(t, c); return { righe: r.length,
    primo: r[0] ? { inizio: fmtLocale(r[0][0]), fine: fmtLocale(r[0][1]), tag: r[0][2], tipo: r[0][3], wh: r[0][6] } : null }; });
  if (c.tags_path) await una("tags", c.tags_path, (t) => ({ righe: parseTessere(t).length }));
  return out;
}

// -------------------------------------------------------------- RFID cards on the charger
// charger file: 1st line = version, then "ID;expiry;name;state" (state 0 = active)
function rfidLeggi(testo) {
  const out = [];
  for (const riga of testo.split(/\r?\n/).slice(1)) {
    const p = riga.split(";");
    if (p.length >= 4 && (p[0].trim() || p[2].trim())) out.push({ id: p[0].trim().toUpperCase(), scad: p[1].trim(), nome: p[2].trim(), stato: p[3].trim() });
  }
  return out;
}
const rfidTesto = (L) => "1\r\n" + L.map((t) => `${t.id};${t.scad};${t.nome};${t.stato}\r\n`).join("");   // like the Orbis panel
const rfidId = (x) => String(x || "").trim().toUpperCase();
const rfidNome = (x) => String(x || "").replace(/[;\r\n\t]/g, " ").replace(/\s+/g, " ").trim();
const RFID_NOME_MAX = 25;                       // beyond that the Orbis panel truncates the name (and may lose the code)
const RFID_SCAD_OK = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d)?$/;   // e.g. 2026-10-31T08:24:00+01:00, empty = none
const RFID_ID_OK = /^[0-9A-F]{4,20}$/;
// states as in OCPP: 0 Accepted, 1 Blocked, 2 Expired, 3 Invalid (the names are those of the Viaris CSV)
const RFID_STATI = ["accepted", "blocked", "expired", "invalid"];
const rfidStato = (x) => { const v = String(x ?? "").trim(); if (/^[0-3]$/.test(v)) return v; const i = RFID_STATI.indexOf(v.toLowerCase()); return i >= 0 ? String(i) : null; };

// import: charger file (ID;expiry;name;state) or CSV exported by Viaris (Card,Expiry date,Group,Status)
function rfidDaFile(testo) {
  const righe = testo.replace(/^﻿/, "").split(/\r?\n/).filter((r) => r.trim());
  if (!righe.length) return [];
  if (/^card\s*,/i.test(righe[0])) {
    return righe.slice(1).map((r) => r.split(",")).filter((c) => c[0] && c[0].trim())
      .map((c) => ({ id: rfidId(c[0]), scad: (c[1] || "").trim(), nome: rfidNome(c[2]).slice(0, RFID_NOME_MAX), stato: rfidStato(c[3]) ?? "0" }));
  }
  return rfidLeggi(/;/.test(righe[0]) ? "x\n" + righe.join("\n") : righe.join("\n"));
}

// is the offline card list sent via OCPP (SendLocalList) switched on? (OCPP tab; off by default)
async function listaOcppOn(env) {
  try { return !!(await (await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/?dopo=" + Date.now())).json()).lista_on; } catch (_) { return false; }
}
// card list of the site (meta 'rfid_stato'): the reference for the OCPP server (offline list and card check), updated at every
// read of the charger file. With the OCPP list on, a card missing on the charger (e.g. a list send cut in half, every send
// replaces the charger's whole list) is NOT dropped: only the site removes cards (rimosse), and the list is sent again.
// With the OCPP list off the charger file is the reference, as before.
async function rfidCache(env, lista, rimosse = []) {
  const letta = lista.filter((x) => x.id).map((x) => ({ id: x.id, scad: x.scad || "", stato: x.stato }));
  const v = await env.DB.prepare("SELECT valore FROM meta WHERE chiave='rfid_stato'").first();
  let prec = [];
  try { prec = v ? JSON.parse(v.valore) : []; } catch (_) { prec = []; }
  const via = new Set(rimosse);
  const tenute = (await listaOcppOn(env)) ? prec.filter((x) => x.id && !via.has(x.id) && !letta.some((y) => y.id === x.id)) : [];
  const nuovo = JSON.stringify([...letta, ...tenute].sort((a, b) => (a.id < b.id ? -1 : 1)));
  const sync = async () => { try { await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/sync-differita", { method: "POST" }); } catch (_) { /* not connected: it is aligned at its next start */ } };
  if (!v || v.valore !== nuovo) { await env.DB.prepare("INSERT OR REPLACE INTO meta VALUES ('rfid_stato', ?)").bind(nuovo).run(); await sync(); return; }
  // same list, but active cards missing on the charger: send the list again (at most every 30 minutes)
  if (tenute.some((x) => x.stato === "0")) {
    const u = await leggiMeta(env, "rinvio_mancanti", 0);
    if (Date.now() - u > 1800e3) { await salvaMeta(env, "rinvio_mancanti", Date.now()); await sync(); }
  }
}
// active cards of the site missing from the list read from the charger (Users/Card tab; only with the OCPP list on)
async function rfidMancanti(env, lista) {
  if (!(await listaOcppOn(env))) return [];
  const c = (await leggiMeta(env, "rfid_stato", [])) || [], nomi = await nomiDb(env), reg = await leggiMeta(env, "tessere_bloccate", []);
  return c.filter((x) => x.stato === "0" && !lista.some((y) => y.id === x.id) && !reg.some((r) => r.tag === x.id))
    .map((x) => ({ id: x.id, scad: x.scad || "", nome: rfidNome(nomi.get(x.id) || "").slice(0, RFID_NOME_MAX), stato: "0", mancante: true }));
}

// copies of the card list from the last 7 days (meta 'rfid_copie', newest first): one before and one after every write from the
// site, and one at every download if the list has changed. A copy equal to the newest one is not added; the newest one is always
// kept. Replaces the single copy 'rfid_backup' (which becomes the first copy of the list).
const COPIE_GIORNI = 7, COPIE_MAX = 60;
const rfidFirma = (L) => L.map((x) => [x.id, x.nome, x.scad, x.stato].join(";")).sort().join("|");
async function rfidCopie(env) {
  const c = await leggiMeta(env, "rfid_copie", null);
  if (Array.isArray(c)) return c;
  const v = await leggiMeta(env, "rfid_backup", null);
  return v && Array.isArray(v.lista) ? [v] : [];
}
async function rfidCopia(env, lista) {
  const c = await rfidCopie(env);
  if (c.length && rfidFirma(c[0].lista) === rfidFirma(lista)) return;
  const limite = Date.now() - COPIE_GIORNI * 86400e3;
  await salvaMeta(env, "rfid_copie", [{ quando: new Date().toISOString(), lista }, ...c].filter((x, i) => i === 0 || Date.parse(x.quando) >= limite).slice(0, COPIE_MAX));
}

async function rfidDallaColonnina(env) {
  const c = await colonninaConfig(env), per = rfidPercorsi(c);
  if (!per) throw new Error("Per gestire le tessere serve un percorso elenco tessere che contenga level=file (scheda Impostazioni)");
  return rfidLeggi(await conTimeout(per.file, c, 15000));
}

// "Connection check" (OCPP Heartbeat): default 5 minutes, changeable from Settings (stored in the Durable Object)
const HEARTBEAT_S = 300;
// Other OCPP settings changeable from Settings (key: [min, max, charger default]); LocalAuthorizeOffline is a true/false switch
const PARAMETRI = {
  ConnectionTimeOut: [10, 300, 60], WebSocketPingInterval: [5, 300, 10], TransactionMessageRetryInterval: [5, 600, 30],
  TransactionMessageAttempts: [1, 10, 3], MeterValueSampleInterval: [10, 3600, 60], ClockAlignedDataInterval: [0, 3600, 900],
};

// When the charger receives the offline list over OCPP (SendLocalList) it rewrites its own card list WITHOUT names.
// The names are put back from the site's database (max 25 characters, as the panel accepts).
async function nomiDb(env, cx) {                            // cx: 6-hour cron, names already read
  if (cx && cx.nomi) return cx.nomi;
  return new Map((await env.DB.prepare("SELECT tag, nome FROM tessere").all()).results.map((r) => [r.tag, r.nome]));
}
function riempiNomi(lista, nomi) {
  return lista.map((x) => {
    const n = x.id && nomi.get(x.id) ? rfidNome(nomi.get(x.id)).slice(0, RFID_NOME_MAX) : "";
    // empty name (removed by the OCPP list send) or a shorter/earlier version of the same name: put back the site's one
    return n && (!x.nome || (x.nome !== n && norm(n).includes(norm(x.nome)))) ? { ...x, nome: n } : x;
  });
}
// returns: number of names put back, 0 if none was needed, -1 if postponed because the charger is busy
async function ripristinaNomi(env, cx) {                    // cx: from the 6-hour cron, with settings, names and card file just read
  const c = await colonninaConfig(env, cx);
  if (!rfidPercorsi(c)) return 0;
  if (c.status_path) {
    try {
      const ev = JSON.parse(await conTimeout(urlCompleto(c, c.status_path), c, 15000));
      if (ev[0] && ev[0].stat && ev[0].stat.state !== 1) return -1;          // write only when the charger is free
    } catch (_) { return -1; }
  }
  const prima = cx && cx.tessere ? rfidLeggi(cx.tessere) : await rfidDallaColonnina(env);
  const dopo = riempiNomi(prima, await nomiDb(env, cx));
  const n = dopo.filter((x, i) => x.nome !== prima[i].nome).length;
  if (!n) return 0;
  await rfidScrivi(env, prima, dopo, false);
  return n;
}

async function rfidScrivi(env, prima, dopo, copia = true) {
  // safety copy of the list as it was (not when only putting names back), then write and save as the panel does
  if (copia) await rfidCopia(env, prima);
  const c = await colonninaConfig(env), per = rfidPercorsi(c);
  if (!per) throw new Error("Per gestire le tessere serve un percorso elenco tessere che contenga level=file (scheda Impostazioni)");
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(per.file, { method: "POST", headers: { ...intestazioni(c), "content-type": "text/plain" }, body: rfidTesto(dopo), signal: ctl.signal });
    if (!r.ok) throw new Error("scrittura: HTTP " + r.status);
  } finally { clearTimeout(t); }
  await conTimeout(per.salva, c, 20000);
  const letta = await rfidDallaColonnina(env);                 // check: read again and compare
  await rfidCache(env, letta, prima.filter((x) => x.id && !dopo.some((y) => y.id === x.id)).map((x) => x.id));   // removed by the site: they leave the list
  const ok = letta.length === dopo.length && dopo.every((x) => letta.some((y) => y.id === x.id && y.nome === x.nome && y.scad === x.scad));
  // the site's db keeps the full name: update it only for cards that are new or really renamed
  const st = env.DB.prepare("INSERT INTO tessere (tag, nome) VALUES (?,?) ON CONFLICT(tag) DO UPDATE SET nome=excluded.nome");
  const vecchi = new Map((await env.DB.prepare("SELECT tag, nome FROM tessere").all()).results.map((r) => [r.tag, r.nome]));
  const da = dopo.filter((x) => {
    if (!x.id) return false;
    if (!vecchi.has(x.id)) return true;
    const p = prima.find((y) => y.id === x.id);
    if (p && p.nome === x.nome) return false;                  // name not touched by this write (read from the charger): the site's one wins
    return !norm(vecchi.get(x.id)).startsWith(norm(x.nome));
  });
  if (da.length) { await env.DB.batch(da.map((x) => st.bind(x.id, x.nome))); await syncNomi(env); }   // removed cards stay in the db for the history
  if (copia) await rfidCopia(env, riempiNomi(letta, await nomiDb(env)));   // the list as it is after the write
  return { ok, lista: letta };
}

// -------------------------------------------------------------- Viaris export import
const norm = (s) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

async function importaCsv(env, nomeFile, testo) {
  const righe = testo.replace(/^﻿/, "").split(/\r?\n/).filter((r) => r.trim());
  if (!righe.length) throw new Error("file vuoto");
  const intest = righe[0].split(";").map(norm);
  const cIni = intest.indexOf("DATAEORAINIZIO"), cFin = intest.indexOf("DATAEORAFINE"), cKwh = intest.indexOf("ENERGIAKWH");
  if (cIni < 0 || cFin < 0 || cKwh < 0) throw new Error("non sembra un export per tessera di Viaris");

  const nome = norm(nomeFile.replace(/\.csv$/i, "").split(" ")[0]);
  let tag, tipo;
  if (nome === "U") { tag = ""; tipo = "viaris"; }
  else {
    const t = (await env.DB.prepare("SELECT tag, nome FROM tessere").all()).results.filter((r) => norm(r.nome) === nome);
    if (t.length !== 1) throw new Error(`non riconosco la tessera dal nome del file (${nomeFile.split(" ")[0]}): scarica prima dalla colonnina`);
    tag = t[0].tag; tipo = "viaris";
  }
  const sess = [];
  for (const r of righe.slice(1)) {
    const c = r.split(";");
    const m1 = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(c[cIni] || "");
    const m2 = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(c[cFin] || "");
    if (!m1 || !m2) continue;
    // dates in the Viaris exports are local time (the 'Z' is just a label)
    const ini = epochDaLocale(+m1[1], +m1[2], +m1[3], +m1[4], +m1[5]);
    const fin = epochDaLocale(+m2[1], +m2[2], +m2[3], +m2[4], +m2[5]);
    const k = c[cKwh];
    const wh = Math.round((k.includes(",") ? parseFloat(k.replace(/\./g, "").replace(",", ".")) : parseFloat(k)) * 1000);
    sess.push([ini, fin, tag, tipo, -1, -1 + wh, wh]);
  }
  const nuove = await inserisciSessioni(env, sess);
  const tolte = await rimuoviDoppioni(env);
  return { file: nomeFile, tessera: tag || "(app)", lette: sess.length, nuove, doppioni_tolti: tolte };
}

// -------------------------------------------------------------- HTTP
const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
// error text shown to the administrator: only the message, never the whole error object (no stack trace to the browser)
const msgErrore = (e) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

// -------------------------------------------------------------- users and sessions
const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// permissions that can be given to users (the admin always has everything)
const PERMESSI = ["report", "storico", "sessioni", "prezzo", "stampa", "scarica", "app", "live", "prepagate"];   // "prepagate": prepaid cards tab, read only (off by default)
const PERMESSI_DEFAULT = { report: 1, storico: 1, sessioni: 1, stampa: 1 };
const DURATA_INVITO = 72 * 3600;           // invitation and "Choose your password" link of the activation email (as in Monitoring)
const DURATA_CONFERMA = 24 * 3600;        // email confirmation link after self-registration
function permessiDi(u) {
  if (u.tessera) return Object.fromEntries(PERMESSI.map((k) => [k, false]));   // charger user: sees only their own sessions
  if (u.ruolo === "admin") return Object.fromEntries(PERMESSI.map((k) => [k, true]));
  let p = PERMESSI_DEFAULT;
  if (u.permessi) { try { p = JSON.parse(u.permessi); } catch (_) { /* default */ } }
  return Object.fromEntries(PERMESSI.map((k) => [k, !!p[k]]));
}
const ITER = 5000;                       // PBKDF2: kept low to stay inside the free plan's CPU limit
const DURATA_SESSIONE = 10 * 60;           // seconds of inactivity: the cookie is renewed on every request and expires when the site is not in use
const RINNOVI = new WeakMap();             // requests whose session cookie is to be renewed in the response
const enc = (t) => new TextEncoder().encode(t);
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (h) => Uint8Array.from(h.match(/../g) || [], (x) => parseInt(x, 16));
function uguali(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function hashPw(pw, saltHex) {
  const k = await crypto.subtle.importKey("raw", enc(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unhex(saltHex), iterations: ITER }, k, 256));
}
async function nuovaCredenziale(pw) {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await hashPw(pw, salt) };
}

let tabelleOk = false, chiaveCache = null;
async function preparaTabelle(env) {
  if (tabelleOk) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS utenti (nome TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL, ruolo TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS tentativi (nome TEXT NOT NULL, ts INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS revocati (sig TEXT PRIMARY KEY, exp INTEGER NOT NULL)"),   // sessions closed with "Log out"
    env.DB.prepare("CREATE TABLE IF NOT EXISTS ticket (id INTEGER PRIMARY KEY AUTOINCREMENT, utente TEXT, tipo TEXT, testo TEXT, extra TEXT, stato TEXT, creato TEXT, gestito TEXT, nota TEXT)"),   // requests from the reserved area
    env.DB.prepare("CREATE TABLE IF NOT EXISTS prepagate (tag TEXT PRIMARY KEY, prezzo_cent INTEGER NOT NULL, credito_cent INTEGER NOT NULL DEFAULT 0, dal INTEGER NOT NULL, soglia_cent INTEGER NOT NULL DEFAULT 500, storico TEXT, avvisata INTEGER DEFAULT 0, bloccata INTEGER DEFAULT 0, residuo_wh INTEGER, residuo_cent INTEGER, calcolato INTEGER, aperta TEXT)"),   // prepaid cards: credit deducted with a per-card price
  ]);
  const col = (await env.DB.prepare("PRAGMA table_info(utenti)").all()).results.map((c) => c.name);
  for (const [nome, tipo] of [["permessi", "TEXT"], ["invito_hash", "TEXT"], ["invito_exp", "INTEGER"], ["tessera", "TEXT"], ["cognome", "TEXT"], ["nome_proprio", "TEXT"], ["tel1", "TEXT"], ["tel2", "TEXT"], ["verifica_hash", "TEXT"], ["verifica_exp", "INTEGER"], ["consensi", "TEXT"], ["registrato_il", "TEXT"], ["profilo_il", "TEXT"], ["tessere_altre", "TEXT"], ["lingua", "TEXT"], ["pw_scegliere", "INTEGER"]])
    if (!col.includes(nome)) await env.DB.prepare(`ALTER TABLE utenti ADD COLUMN ${nome} ${tipo}`).run();
  const colT = (await env.DB.prepare("PRAGMA table_info(ticket)").all()).results.map((c) => c.name);
  if (!colT.includes("integrazioni")) await env.DB.prepare("ALTER TABLE ticket ADD COLUMN integrazioni TEXT").run();   // user additions to the ticket (encrypted JSON)
  if (!colT.includes("risposte")) await env.DB.prepare("ALTER TABLE ticket ADD COLUMN risposte TEXT").run();   // admin replies to the user (encrypted JSON)
  if (!colT.includes("aggiornato")) await env.DB.prepare("ALTER TABLE ticket ADD COLUMN aggiornato TEXT").run();   // last change (reply, taken in charge, outcome, reopening, addition)
  tabelleOk = true;
}
async function chiaveSessioni(env) {
  if (chiaveCache) return chiaveCache;
  let r = await env.DB.prepare("SELECT valore FROM meta WHERE chiave='chiave_sessioni'").first();
  if (!r) {
    await env.DB.prepare("INSERT OR IGNORE INTO meta VALUES ('chiave_sessioni', ?)")
      .bind(hex(crypto.getRandomValues(new Uint8Array(32)))).run();
    r = await env.DB.prepare("SELECT valore FROM meta WHERE chiave='chiave_sessioni'").first();
  }
  chiaveCache = r.valore;
  return chiaveCache;
}
async function firma(env, testo) {
  const k = await crypto.subtle.importKey("raw", enc(await chiaveSessioni(env)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, enc(testo)));
}
// the token is bound to the password hash: changing the password or deleting the user closes their sessions
async function creaToken(env, u) {
  const exp = Math.floor(Date.now() / 1000) + DURATA_SESSIONE;
  const nonce = hex(crypto.getRandomValues(new Uint8Array(8)));          // every sign-in gets a different token
  return `${u.nome}~${exp}~${nonce}~${await firma(env, `${u.nome}|${exp}|${nonce}|${u.hash.slice(0, 16)}`)}`;
}
const cookie = (v, età) => `sess=${encodeURIComponent(v)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${età}`;

// a user may have several cards: the main one (column tessera) and the others (JSON in tessere_altre)
function tessereDi(u) {
  const l = u && u.tessera ? [u.tessera] : [];
  try { for (const t of JSON.parse((u && u.tessere_altre) || "[]")) if (t && !l.includes(t)) l.push(t); } catch (_) { /* empty */ }
  return l;
}
async function utenteCorrente(req, env) {
  await preparaTabelle(env);
  const ck = /(?:^|;\s*)sess=([^;]+)/.exec(req.headers.get("cookie") || "");
  if (ck) {
    let val = "";
    try { val = decodeURIComponent(ck[1]); } catch (_) { /* malformed cookie */ }
    const p = (/^(.+)~(\d+)~([0-9a-f]{16})~([0-9a-f]{64})$/.exec(val) || []).slice(1);
    const adesso = Date.now() / 1000;
    if (p.length === 4 && +p[1] > adesso && +p[1] <= adesso + DURATA_SESSIONE + 60) {   // old 30-day cookies are no longer valid
      const u = await env.DB.prepare("SELECT nome, hash, ruolo, permessi, tessera, tessere_altre, verifica_hash, lingua FROM utenti WHERE nome=?").bind(p[0]).first();
      if (u && u.hash && !u.verifica_hash && uguali(p[3], await firma(env, `${u.nome}|${p[1]}|${p[2]}|${u.hash.slice(0, 16)}`))) {
        const rev = await env.DB.prepare("SELECT 1 FROM revocati WHERE sig=?").bind(p[3]).first();
        if (!rev) {
          if (+p[1] - adesso < DURATA_SESSIONE - 120) RINNOVI.set(req, { nome: u.nome, hash: u.hash });   // cookie older than 2 minutes: renew it
          const l = linguaRichiesta(req);                // language the user sees the site in: emails follow it
          if (l !== u.lingua) await env.DB.prepare("UPDATE utenti SET lingua=? WHERE nome=?").bind(l, u.nome).run();
          return { nome: u.nome, ruolo: u.ruolo, perm: permessiDi(u), tessera: u.tessera || null, tessere: tessereDi(u) };
        }
      }
    }
  }
  // Basic auth: only for scripts that push data (e.g. --invia), never for the pages
  const h = req.headers.get("authorization") || "";
  if (h.startsWith("Basic ") && new URL(req.url).pathname === "/api/ingest") {
    try {
      const [n, ...r] = atob(h.slice(6)).split(":");
      const u = await loginLimitato(env, n.trim().toLowerCase(), r.join(":"), ipLimite(req));
      if (u && !u.limite && !u.nonVerificato && !u.inAttesa) return u;
    } catch (_) { /* ignore */ }
  }
  return null;
}

// checks name and password; the first time (no users) admin = APP_PASSWORD
async function verificaLogin(env, nome, pw) {
  await preparaTabelle(env);
  const n = (await env.DB.prepare("SELECT COUNT(*) n FROM utenti WHERE ruolo='admin'").first()).n;
  if (n === 0) {
    if (nome === "admin" && env.APP_PASSWORD && uguali(pw, env.APP_PASSWORD)) {
      const c = await nuovaCredenziale(pw);
      await env.DB.prepare("INSERT OR IGNORE INTO utenti (nome, salt, hash, ruolo) VALUES ('admin', ?, ?, 'admin')").bind(c.salt, c.hash).run();
    } else return null;
  }
  const u = await env.DB.prepare("SELECT nome, salt, hash, ruolo, permessi, tessera, verifica_hash, registrato_il FROM utenti WHERE nome=?").bind(nome).first();
  if (!u || !u.hash) { await hashPw(pw, "00".repeat(16)); return null; }   // similar timing even if the user does not exist or has not chosen a password yet
  return uguali(await hashPw(pw, u.salt), u.hash) ? { nome: u.nome, ruolo: u.ruolo, hash: u.hash, perm: permessiDi(u), tessera: u.tessera || null, nonVerificato: !!u.verifica_hash, inAttesa: !!u.registrato_il && !u.tessera } : null;
}

// verificaLogin with the attempt limit, used by /api/login, by Basic auth on /api/ingest and by the password change.
// Errors are counted per user name and IP address ("name|ip"): max 5 in 10 minutes, so wrong passwords sent from
// elsewhere cannot lock the real user out. A second limit of 50 errors for the user name from all addresses together
// still caps guessing spread over many IPs. Returns the user, null, or { limite: true }.
async function loginLimitato(env, nome, pw, ip) {
  await preparaTabelle(env);
  const ora = Math.floor(Date.now() / 1000), chiave = nome + "|" + (ip || "?");
  await env.DB.prepare("DELETE FROM tentativi WHERE ts < ?").bind(ora - 600).run();
  const t = await env.DB.prepare("SELECT SUM(nome=?) mio, COUNT(*) tutti FROM tentativi WHERE substr(nome, 1, ?) = ?")
    .bind(chiave, nome.length + 1, nome + "|").first();
  if ((t.mio || 0) >= 5 || (t.tutti || 0) >= 50) return { limite: true };
  const u = await verificaLogin(env, nome, pw);
  if (!u) await env.DB.prepare("INSERT INTO tentativi VALUES (?, ?)").bind(chiave, ora).run();
  else await env.DB.prepare("DELETE FROM tentativi WHERE nome=?").bind(chiave).run();
  return u;
}

async function login(req, env) {
  const b = await req.json();
  const nome = String(b.nome || "").trim().toLowerCase(), pw = String(b.password || "");
  if (await ipBloccato(env, req, "ip", 20)) return json({ errore: "Troppi tentativi da questo indirizzo: riprova tra 10 minuti" }, 429);
  const u = await loginLimitato(env, nome, pw, ipLimite(req));
  if (u && u.limite) return json({ errore: "Troppi tentativi: riprova tra 10 minuti" }, 429);
  if (!u) { await ipErrore(env, req, "ip"); return json({ errore: "Nome o password errati" }, 401); }
  if (u.nonVerificato) return json({ errore: "Devi prima confermare l'indirizzo email: controlla la tua posta" }, 403);
  const r = json({ ok: true, nome: u.nome, ruolo: u.ruolo });
  r.headers.append("set-cookie", cookie(await creaToken(env, u), DURATA_SESSIONE));
  return r;
}

const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const sha256 = async (t) => hex(await crypto.subtle.digest("SHA-256", enc(t)));

async function inviaMail(env, a, oggetto, html, cc, allegati) {
  const c = await leggiConfig(env);
  if (!c.resend_key || !c.mail_from) return "non configurata";
  try {
    const corpo = { from: c.mail_from, to: [].concat(a), subject: oggetto, html };
    if (cc && cc.length) corpo.cc = cc;
    if (allegati && allegati.length) corpo.attachments = allegati;
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: "Bearer " + c.resend_key, "content-type": "application/json" },
      body: JSON.stringify(corpo),
    });
    conta("mail", r.ok);
    return r.ok ? "inviata" : "errore " + r.status + ": " + (await r.text()).slice(0, 200);
  } catch (e) { return "errore: " + msgErrore(e); }
}

// footer of the emails, in the languages of the email
const noreply = (lingue) => `<p style="margin-top:20px"><b>${lingue.map((l) => tm(l, "Per contattarci usa la sezione Assistenza nell'area riservata del sito.")).join("<br>")}</b></p>` +
  `<p style="margin-top:16px"><b>${lingue.map((l) => tm(l, "Questa casella non riceve email in ingresso: si prega di non rispondere a questo messaggio.")).join("<br>")}</b></p>`;
const NOREPLY = noreply(["it", "en"]);

// ---------------------------------------------------- what consumes: calls, D1 queries and outbound calls per page/API (meta "consumo_chi")
// The D1 binding is wrapped in a proxy that counts the queries of the request; outbound calls are counted by wrapping fetch.
// Accumulated in memory and saved at most once a minute (2 queries), 7 days; requests above the threshold go to "pesanti".
let CHI = {}, CHI_PESANTI = [], CHI_ULTIMO = 0, CHI_F = null;
const SOGLIA_PESANTE = 35;
function contaDb(DB, c) {
  const orig = new WeakMap();
  const wrapS = (s) => { const p = new Proxy(s, { get(t, k) { const v = t[k];
    if (k === "bind") return (...a) => wrapS(v.apply(t, a));
    if (k === "first" || k === "all" || k === "run" || k === "raw") return (...a) => { c.q++; return v.apply(t, a); };
    return typeof v === "function" ? v.bind(t) : v; } }); orig.set(p, s); return p; };
  return new Proxy(DB, { get(t, k) { const v = t[k];
    if (k === "prepare") return (...a) => wrapS(v.apply(t, a));
    if (k === "batch") return (l) => { c.q++; return v.call(t, l.map((s) => orig.get(s) || s)); };
    return typeof v === "function" ? v.bind(t) : v; } });
}
const fetch0 = globalThis.fetch;
globalThis.fetch = (...a) => { if (CHI_F) CHI_F.f++; return fetch0(...a); };   // approximate when several requests run together in the same isolate
function chiaveChi(url) {
  const p = url.pathname;
  if (p === "/") return "/ (page)";
  if (p.startsWith("/ocpp/")) return "/ocpp/* (charger)";
  return p;
}
function registraChi(chiave, c) {
  const d = (CHI[chiave] ||= { n: 0, q: 0, f: 0 }); d.n++; d.q += c.q; d.f += c.f;
  if (c.q >= SOGLIA_PESANTE || c.f >= SOGLIA_PESANTE) CHI_PESANTI = CHI_PESANTI.concat([{ ts: Date.now(), chiave, q: c.q, f: c.f }]).slice(-20);
}
// merges the counts in memory into the saved ones (tutti = value read from consumo_chi) and resets them
function chiUnisci(tutti) {
  const chi = CHI, pes = CHI_PESANTI; CHI = {}; CHI_PESANTI = []; CHI_ULTIMO = Date.now();
  if (!tutti || typeof tutti !== "object" || !tutti.giorni) tutti = { giorni: {}, pesanti: [] };
  const oggi = new Date().toISOString().slice(0, 10), g = (tutti.giorni[oggi] ||= {});
  for (const [k, v] of Object.entries(chi)) { const d = (g[k] ||= { n: 0, q: 0, f: 0 }); d.n += v.n; d.q += v.q; d.f += v.f; }
  for (const k of Object.keys(tutti.giorni).sort().slice(0, -7)) delete tutti.giorni[k];   // 7 days
  tutti.pesanti = (tutti.pesanti || []).concat(pes).filter((p) => p.ts > Date.now() - 7 * 864e5 && (p.q >= SOGLIA_PESANTE || p.f >= SOGLIA_PESANTE)).slice(-20);
  return tutti;
}
async function salvaChi(env, forza) {
  if (!Object.keys(CHI).length && !CHI_PESANTI.length) return;
  if (!forza && Date.now() - CHI_ULTIMO < 60000) return;
  try { await salvaMeta(env, "consumo_chi", chiUnisci(await leggiMeta(env, "consumo_chi", null))); } catch (_) { /* accessory */ }
}
// ---------------------------------------------------- monthly counters of emails and messages (meta "contatori")
// accumulated in memory during the request or the cron run and saved once at the end (2 queries): a send costs no query
let CONTA = {};
function conta(canale, ok) { const k = canale + (ok ? "" : "_err"); CONTA[k] = (CONTA[k] || 0) + 1; }
async function salvaContatori(env) {
  if (!Object.keys(CONTA).length) return;
  const nuovi = CONTA; CONTA = {};
  try {
    const tutti = await leggiMeta(env, "contatori", {}), mese = new Date().toISOString().slice(0, 7);
    const m = (tutti[mese] ||= {});
    for (const [k, v] of Object.entries(nuovi)) m[k] = (m[k] || 0) + v;
    for (const k of Object.keys(tutti).sort().slice(0, -13)) delete tutti[k];   // keeps 13 months
    await salvaMeta(env, "contatori", tutti);
  } catch (_) { /* accessory */ }
}
// ---------------------------------------------------- price report by email
const DEST_DEFAULT = { a: [], cc: [] };          // empty until the admin enters them: no email goes out
async function leggiDestinatari(env) {
  const r = await env.DB.prepare("SELECT valore FROM meta WHERE chiave='destinatari_report'").first();
  if (r) { try { const d = JSON.parse(r.valore); if (Array.isArray(d.a) && Array.isArray(d.cc)) return d; } catch (e) { /* use the defaults */ } }
  return DEST_DEFAULT;
}
const listaEmail = (t) => [...new Set(String(t || "").split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
const NUM = {};   // number formatters created once per locale and number of decimals
const fmtNum = (loc, d) => NUM[loc + "|" + d] || (NUM[loc + "|" + d] = new Intl.NumberFormat(loc, { minimumFractionDigits: d, maximumFractionDigits: d }));
const num = (x, d = 2) => x === null || x === undefined ? "-" : fmtNum("it-IT", d).format(x);


// ------------------------------------------------ monitoring: check every 5 minutes, email to the recipients and episode history
// type "durata": fires when the condition lasts longer than the threshold (um = minutes per displayed unit); "valore": fires when the measure reaches the threshold;
// "evento": single alert, no threshold. The check runs from the cron "*/5 * * * *": thresholds under 5 minutes mean the next run.
const MALF = {
  connessione: { g: "Connessione", label: "Colonnina non collegata al server", tipo: "durata", def: 10, min: 5, max: 1440, um: 1, unita: "minuti" },
  battito: { g: "Connessione", label: "Colonnina collegata ma senza messaggi (nemmeno la Conferma collegamento)", tipo: "durata", def: 15, min: 5, max: 1440, um: 1, unita: "minuti" },
  riconnessioni: { g: "Connessione", label: "Riconnessioni troppo frequenti", tipo: "valore", def: 5, min: 2, max: 50, um: 1, unita: "cadute in un'ora" },
  riavvio: { g: "Connessione", label: "Riavvio imprevisto della colonnina", tipo: "evento" },
  orologio: { g: "Connessione", label: "Orologio della colonnina sfasato", tipo: "valore", def: 5, min: 1, max: 120, um: 1, unita: "minuti di differenza" },
  ip: { g: "Connessione", label: "Indirizzo IP pubblico cambiato", tipo: "evento" },
  presa: { g: "Presa e ricariche", label: "Presa in errore", tipo: "durata", def: 5, min: 0, max: 1440, um: 1, unita: "minuti" },
  presa_nd: { g: "Presa e ricariche", label: "Presa non disponibile (Unavailable)", tipo: "durata", def: 10, min: 0, max: 1440, um: 1, unita: "minuti" },
  presa_ferma: { g: "Presa e ricariche", label: "Cavo collegato ma nessuna ricarica", tipo: "durata", def: 360, min: 60, max: 2880, um: 60, unita: "ore" },
  energia: { g: "Presa e ricariche", label: "Ricarica in corso ma energia ferma", tipo: "durata", def: 15, min: 5, max: 240, um: 1, unita: "minuti" },
  lunga: { g: "Presa e ricariche", label: "Ricarica troppo lunga", tipo: "durata", def: 720, min: 60, max: 4320, um: 60, unita: "ore" },
  kwh: { g: "Presa e ricariche", label: "Troppi kWh in una sola ricarica", tipo: "valore", def: 100, min: 10, max: 500, um: 1, unita: "kWh" },
  aperta: { g: "Presa e ricariche", label: "Ricarica rimasta aperta dopo lo scollegamento", tipo: "durata", def: 15, min: 5, max: 240, um: 1, unita: "minuti" },
  rifiutata: { g: "Tessere", label: "Stessa tessera rifiutata più volte", tipo: "valore", def: 3, min: 2, max: 20, um: 1, unita: "rifiuti in un'ora" },
  tessere: { g: "Tessere", label: "Tessere sulla colonnina diverse da quelle del sito", tipo: "durata", def: 720, min: 360, max: 2880, um: 60, unita: "ore" },
  nomi: { g: "Tessere", label: "Nomi delle tessere non ripristinati", tipo: "durata", def: 30, min: 10, max: 1440, um: 1, unita: "minuti" },
  lista: { g: "Tessere", label: "Invio lista tessere alla colonnina non riuscito", tipo: "durata", def: 10, min: 0, max: 1440, um: 1, unita: "minuti" },
  parametri: { g: "Impostazioni", label: "Impostazione della colonnina diversa da quella voluta", tipo: "durata", def: 60, min: 60, max: 1440, um: 1, unita: "minuti" },
  firmware: { g: "Impostazioni", label: "Versione del firmware cambiata", tipo: "evento" },
  scarico: { g: "Sito e sicurezza", label: "Dati non scaricati dalla colonnina", tipo: "durata", def: 720, min: 360, max: 10080, um: 60, unita: "ore" },
  backup: { g: "Sito e sicurezza", label: "Backup del database non fatto da molto", tipo: "durata", def: 10080, min: 1440, max: 86400, um: 1440, unita: "giorni" },
  login: { g: "Sito e sicurezza", label: "Troppi tentativi di accesso falliti", tipo: "durata", def: 0, min: 0, max: 60, um: 1, unita: "minuti" },
  limiti_cf: { g: "Sito e sicurezza", label: "Consumi Cloudflare vicini al limite giornaliero gratuito", tipo: "valore", def: 80, min: 10, max: 100, um: 1, unita: "% del limite" },   // on by default with notification only
  token: { g: "Sito e sicurezza", label: "Collegamenti OCPP con codice segreto sbagliato", tipo: "valore", def: 3, min: 1, max: 50, um: 1, unita: "tentativi in un'ora" },
};
const ERRORI_OCPP = { ConnectorLockFailure: "blocco del connettore", EVCommunicationError: "comunicazione con l'auto", GroundFailure: "dispersione a terra",
  HighTemperature: "temperatura elevata", InternalError: "errore interno", LocalListConflict: "conflitto lista locale", OtherError: "altro errore",
  OverCurrentFailure: "sovracorrente", PowerMeterFailure: "guasto al contatore", PowerSwitchFailure: "guasto all'interruttore di potenza",
  ReaderFailure: "guasto al lettore tessere", ResetFailure: "riavvio non riuscito", UnderVoltage: "tensione bassa", OverVoltage: "tensione alta", WeakSignal: "segnale debole" };
async function leggiMalf(env, riga) {
  const r = riga !== undefined ? riga : await env.DB.prepare("SELECT valore FROM meta WHERE chiave='malfunzionamenti'").first();
  let c = {}; try { c = r ? JSON.parse(r.valore) : {}; } catch (_) { /* defaults */ }
  const regole = {};
  for (const [id, d] of Object.entries(MALF)) { const x = (c.regole || {})[id] || {}; const mail = x.mail !== undefined ? x.mail === true : x.on === true && !("not" in x), not = x.not !== undefined ? x.not === true : id === "limiti_cf";   // mail and notification: everything off until switched on (except Cloudflare usage: notification on)
    regole[id] = { on: mail || not, mail, not, min: Number.isFinite(x.min) ? x.min : d.def }; }
  return { a: Array.isArray(c.a) ? c.a : [], cc: Array.isArray(c.cc) ? c.cc : [], regole };
}
async function leggiMeta(env, chiave, vuoto) {
  const r = await env.DB.prepare("SELECT valore FROM meta WHERE chiave=?").bind(chiave).first();
  try { return r ? JSON.parse(r.valore) : vuoto; } catch (_) { return vuoto; }
}
const salvaMeta = (env, chiave, v) => env.DB.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").bind(chiave, JSON.stringify(v)).run();
// date formatters created once per locale and time zone: creating one at every call is the most expensive part of the 5-minute check
const FMT = {};
const fmtData = (loc) => FMT[loc + "|" + TZ] || (FMT[loc + "|" + TZ] = new Intl.DateTimeFormat(loc, { timeZone: TZ, dateStyle: "short", timeStyle: "short" }));
const dataIt = (ms) => fmtData("it-IT").format(new Date(ms));
const durataIt = (ms) => { const m = Math.max(0, Math.round(ms / 60000)); return m >= 2880 ? Math.round(m / 1440) + " giorni" : m >= 120 ? Math.round(m / 60) + " ore" : m + " minuti"; };
function mailMalf(titolo, righe) {
  return `<div style="font-family:Arial,sans-serif;max-width:520px"><h2 style="margin:0 0 16px">${esc(TITOLO)}</h2><p><b>${esc(titolo)}</b></p><p>${righe.map(esc).join("<br>")}</p>${NOREPLY}</div>`;
}
// ---- emails and messages to users in their language (lingue.js): their language, or Italian, then English
const HR = `<hr style="border:0;border-top:1px solid #ddd;margin:20px 0">`;
// corpo(l) returns the HTML of one language; extra goes after all the languages, before the footer
const mailHtml = (lingue, corpo, extra = "") => `<div style="font-family:Arial,sans-serif;max-width:520px"><h2 style="margin:0 0 16px">${esc(TITOLO)}</h2>` +
  lingue.map((l, i) => (i ? HR : "") + corpo(l)).join("") + extra + noreply(lingue) + `</div>`;
const testata = (l, tit) => `<p style="color:#555;margin:0 0 8px"><b>${LINGUE[l]}</b>${tit ? " - " + esc(tit) : ""}</p>`;
// standard format: per language a title and some lines. parti = [{ l, tit, righe }]
const mailRighe = (parti) => mailHtml(parti.map((x) => x.l), (l) => { const x = parti.find((y) => y.l === l); return testata(l, x.tit) + `<p>${x.righe.map(esc).join("<br>")}</p>`; });
const mailBil = (titIt, righeIt, titEn, righeEn) => mailRighe([{ l: "it", tit: titIt, righe: righeIt }, { l: "en", tit: titEn, righe: righeEn }]);
// the parts of a message for a user: fn(l) returns { tit, righe } in language l
const parti = (lingua, fn) => lingueMessaggio(lingua).map((l) => ({ l, ...fn(l) }));
const oggetto = (p) => `${p.map((x) => x.tit).join(" / ")} - ${TITOLO}`;
const numL = (l, x, d = 2) => x === null || x === undefined ? "-" : fmtNum(LOCALE[l] || "it-IT", d).format(x);
const soldiL = (l, x) => l === "en" ? VALUTA + numL(l, x) : numL(l, x) + " " + VALUTA;   // amount in currency units
const meseAnno = (l, anno, mese) => new Date(Date.UTC(anno, mese - 1, 15)).toLocaleString(LOCALE[l], { month: "long", year: "numeric", timeZone: "UTC" });   // "octubre de 2026", "octobre 2026", "Oktober 2026"
const linguaDi = async (env, nome) => { const r = await env.DB.prepare("SELECT lingua FROM utenti WHERE nome=?").bind(nome).first(); return r ? r.lingua : null; };
// in-site notifications for the admin: alerts that do not go out by email (no recipient, failed email, "notification only" checks)
// kept like the OCPP log: EVENTI_ORE (48 hours); lower row cap because they all live in one meta entry
const NOTIFICHE_MAX = 1000, NOTIFICHE_PAGINA = 100;
const notificheRecenti = (l, ora = Date.now()) => l.filter((x) => x.ts >= ora - EVENTI_ORE * 3600e3).slice(0, NOTIFICHE_MAX);
async function notifica(env, titolo, dett, ts = Date.now()) {
  const l = await leggiMeta(env, "notifiche", []);
  l.unshift({ ts, titolo, dett: await cifra(env, dett, "notifica|dett"), letta: false });   // the detail may contain personal data
  await salvaMeta(env, "notifiche", notificheRecenti(l));
}
const potenzaKw = (m) => { const x = m && m.dati && m.dati["Power.Active.Import"]; if (!x) return null; const v = parseFloat(x.v); return isNaN(v) ? null : /^k/i.test(x.u) ? v : v / 1000; };
const energiaKwh = (m) => { const x = m && m.dati && m.dati["Energy.Active.Import.Register"]; if (!x) return null; const v = parseFloat(x.v); return isNaN(v) ? null : /^k/i.test(x.u) ? v : v / 1000; };
// ------------------------------------------------ notices to users: summary at the end of the charge, then reminders while the car stays plugged in
const AVVISI_DEF = { on: true, attesa: 10, sollecito: 60 };      // minutes after the end of the charge for the reminders (0 = none)
async function leggiAvvisi(env, pre) { return { ...AVVISI_DEF, ...(pre !== undefined ? pre : await leggiMeta(env, "avvisi_utenti_cfg", {})) }; }   // pre: value already read by the cron
// ------------------------------------------------ automatic restart from the panel when the charger stays disconnected from the OCPP server
// With an unstable connection the charger's OCPP client sometimes stops retrying until it restarts; without a connection the site
// cannot send the OCPP Reset, but the charger's web panel often still answers: the simple restart is sent from there
// (same as the panel button, type "hard"). Never the factory resets (factoryresetsoft / factoryresethard). Orbis panel only.
const RIAVVIO_DEF = { on: false, min: 15, max: 3, ticket: false };   // off by default; minutes disconnected; at most this many restarts in 24 hours; automatic ticket check (off)
async function leggiRiavvio(env, pre) { return { ...RIAVVIO_DEF, ...(pre !== undefined ? pre : await leggiMeta(env, "riavvio_auto_cfg", {})) }; }   // pre: value already read by the cron
// pre (from the cron): { cfg, st } already read, plus the writes to queue for the run's final save
async function riavvioAuto(env, live, ultimoIn, ora, pre = {}) {
  const cfg = await leggiRiavvio(env, pre.cfg), st = pre.st !== undefined ? pre.st : await leggiMeta(env, "riavvio_auto_stato", { tentativi: [] });
  const prima = JSON.stringify(st);
  st.tentativi = (st.tentativi || []).filter((t) => t > ora - 86400e3);
  if (live.connessa) { st.giu_da = null; st.avvisato = false; }
  else st.giu_da = st.giu_da || ultimoIn || ora;              // disconnected since (last message received, if known)
  const da = live.connessa ? null : Math.min(st.giu_da, ultimoIn || st.giu_da);
  // without a restart the state goes with the run's final save; after a restart it is saved at once, so the attempt stays counted
  const salva = async (subito) => { if (JSON.stringify(st) === prima) return;
    if (pre.scritture && !subito) pre.scritture.push(env.DB.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").bind("riavvio_auto_stato", JSON.stringify(st)));
    else await salvaMeta(env, "riavvio_auto_stato", st); };
  if (!cfg.on || da == null || ora - da < cfg.min * 60000 || live.transazione_aperta) return salva();
  if (st.tentativi.length && ora - st.tentativi[st.tentativi.length - 1] < 3600e3) return salva();   // at most one an hour
  if (st.tentativi.length >= cfg.max) {
    if (!st.avvisato) { st.avvisato = true; await notifica(env, "Riavvio automatico della colonnina", "Colonnina ancora scollegata dal server da " + durataIt(ora - da) + ": raggiunto il massimo di " + cfg.max + " riavvii in 24 ore, nessun altro tentativo", ora); }
    return salva();
  }
  st.tentativi.push(ora);                                      // a failed attempt counts too
  let esito;
  try {
    const c = await colonninaConfig(env);
    if (c.status_path) {
      const ev = JSON.parse(await conTimeout(urlCompleto(c, c.status_path), c, 15000));
      if (ev[0] && ev[0].stat && ev[0].stat.state !== 1) esito = "non fatto, presa occupata";   // like the names: only when the charger is free
    }
    if (!esito) {
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
      try {
        const r = await fetch(urlCompleto(c, "/reset/sys"), { method: "POST", headers: { ...intestazioni(c), "content-type": "application/json" }, body: JSON.stringify({ timeout: 1000, type: "hard" }), signal: ctl.signal });
        esito = r.ok ? "riavvio inviato dal pannello" : "il pannello ha risposto HTTP " + r.status;
      } finally { clearTimeout(t); }
    }
  } catch (e) { esito = "pannello non raggiungibile (" + msgErrore(e) + ")"; }
  st.ultimo = { ts: ora, esito };
  await salva(true);
  const dett = "Colonnina scollegata dal server da " + durataIt(ora - da) + ": " + esito + " (tentativo " + st.tentativi.length + " di " + cfg.max + " in 24 ore)";
  await notifica(env, "Riavvio automatico della colonnina", dett, ora);
  try { await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/log", { method: "POST", body: JSON.stringify({ testo: "Riavvio automatico: " + dett }) }); } catch (_) { /* optional */ }
}
const durataBreve = (ms) => { const m = Math.max(0, Math.round(ms / 60000)), h = Math.floor(m / 60); return h ? h + " h " + (m % 60) + " min" : m + " min"; };
const dataOra = (ms, l = "it") => fmtData(LOCALE[l] || "it-IT").format(new Date(ms));
// pre (from the cron): { cfg, rec, raw } already read, prep = prepaid cards just recomputed, scritture to queue for the final save
async function avvisiUtenti(env, live, ora, pre = {}) {
  const cfg = await leggiAvvisi(env, pre.cfg), pr = live.prese && live.prese["1"], tx = live.ultima_tx, st = pr ? pr.status : "";
  if (!cfg.on || !tx) return;
  let rec = pre.rec !== undefined ? pre.rec : await leggiMeta(env, "avvisi_utenti", null);
  let mandata = false;                                      // after an email the record is saved at once, so it does not go out again at the next run
  const salva = async () => { const v = JSON.stringify(rec); if (pre.raw !== undefined && v === pre.raw) return;
    if (pre.scritture && !mandata) pre.scritture.push(env.DB.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").bind("avvisi_utenti", v));
    else await env.DB.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").bind("avvisi_utenti", v).run(); };
  if (!rec || rec.chiave !== tx.id) rec = { chiave: tx.id };
  if (rec.m1 && !rec.m0) rec.m0 = rec.m1;                   // record from before v2.19.0: the first notice counts as the summary
  const vista = live.connessa && pr, aperta = tx.fine == null;
  const sospesa = vista && aperta && /^(Finishing|SuspendedEV|SuspendedEVSE)$/.test(st);
  // Orbis 7.2.53 keeps the socket in Charging until the cable is unplugged: a full car shows as a new meter sample
  // with the same counter and no power. That counts as "charging finished" too, from the first stalled sample.
  const kwhLive = vista && aperta && st === "Charging" ? energiaKwh(live.meter) : null;
  if (kwhLive !== null) {
    const mts = live.meter.ts || null, kw = potenzaKw(live.meter);
    if ("ets" in rec && rec.ets !== mts) rec.eda = kwhLive === rec.e && !(kw > 0.1) ? (rec.eda || ora) : null;   // new sample: same counter and no power = stalled
    rec.e = kwhLive; rec.ets = mts;
  }
  // since when the charge appears finished: closed by the charger, socket suspended or counter stalled
  let fine = null;
  if (!aperta) fine = tx.fine;
  else if (sospesa) { const t = Date.parse(pr.ts); fine = rec.da || (t && t <= ora + 120000 && ora - t < 6 * 3600e3 ? t : ora); }   // from the socket's timestamp if plausible, otherwise from when it was first seen
  else if (kwhLive !== null && rec.eda) fine = rec.eda;
  rec.da = fine;                                            // charging resuming resets the reminder countdown
  const collegata = vista && /^(Charging|Finishing|SuspendedEV|SuspendedEVSE|Preparing)$/.test(st);   // car still plugged in
  // the card's user is needed only while an email is still due (summary or reminder): afterwards, no extra read
  const serve = !rec.m0 || (collegata && ((!rec.m1 && cfg.attesa > 0) || (rec.m1 && !rec.m2 && cfg.sollecito > 0)));
  const u = fine && serve ? await utenteDiTessera(env, tx.tag) : null;
  if (!u || !EMAIL_OK.test(u.nome)) { await salva(); return; }
  const eLive = live.meter && live.meter.tx === tx.id ? energiaKwh(live.meter) : rec.e;   // open transaction: energy from the last meter sample of this charge
  const wh = tx.meter_ini == null ? null : tx.meter_fin != null ? tx.meter_fin - tx.meter_ini : (eLive != null ? Math.round(eLive * 1000) - tx.meter_ini : null);
  const kwh = wh === null ? null : Math.max(0, wh) / 1000;
  const stacca = "L'auto risulta ancora collegata alla colonnina: scollega il cavo e sposta l'auto, per lasciare il posto agli altri utenti.";
  const invia = async (p) => {                              // email
    const m = await inviaMail(env, u.nome, oggetto(p), mailRighe(p));
    if (m === "inviata") mandata = true;
    return m === "inviata";
  };
  if (!rec.m0) {                                            // summary, once per charge
    if (aperta && ora - fine < 5 * 60000) { await salva(); return; }   // suspended or stalled counter: must last at least 5 minutes (short pauses of the car do not count)
    if ((kwh !== null && kwh < 0.05) || ora - fine > 3600e3) rec.m0 = ora;   // empty charge, or finished more than an hour ago (e.g. after a deploy): no summary
    else {
      const pp = pre.prep ? pre.prep.find((x) => x.tag === tx.tag) || null : await env.DB.prepare("SELECT prezzo_cent, residuo_cent FROM prepagate WHERE tag=?").bind(tx.tag).first();
      const msg = parti(u.lingua, (l) => {
        const r = [tm(l, "La ricarica con la tessera {tag} è terminata.", { tag: tx.tag }),
          tm(l, "Inizio: {inizio} - Fine: {fine} - Durata: {durata}.", { inizio: dataOra(tx.inizio, l), fine: dataOra(fine, l), durata: durataBreve(fine - tx.inizio) })];
        if (kwh !== null) r.push(tm(l, "Energia caricata: {kwh} kWh.", { kwh: numL(l, kwh, 1) }));
        if (pp && kwh !== null)                             // prepaid card: cost of this charge and remaining credit (recomputed just before by controlloPrepagate)
          r.push(tm(l, "Costo: {costo} ({prezzo}/kWh). Credito residuo: {residuo}.",
            { costo: soldiL(l, Math.round(kwh * pp.prezzo_cent) / 100), prezzo: soldiL(l, pp.prezzo_cent / 100), residuo: soldiL(l, Math.max(0, pp.residuo_cent) / 100) }));
        r.push(tm(l, collegata ? stacca : "Grazie per aver liberato la colonnina."));
        return { tit: tm(l, "Ricarica terminata"), righe: r };
      });
      if (await invia(msg)) rec.m0 = ora;
    }
  } else if (collegata) {                                   // reminders while the car stays plugged in
    const prom = () => invia(parti(u.lingua, (l) => ({ tit: tm(l, "Promemoria: ricarica terminata, auto ancora collegata"),
      righe: [tm(l, kwh !== null ? "La ricarica con la tessera {tag} è terminata alle {ora} ({kwh} kWh)." : "La ricarica con la tessera {tag} è terminata alle {ora}.",
        { tag: tx.tag, ora: new Date(fine).toLocaleTimeString(LOCALE[l], { timeZone: TZ, timeStyle: "short" }), kwh: numL(l, kwh, 1) }), tm(l, stacca)] })));
    if (!rec.m1 && cfg.attesa > 0 && ora - fine >= cfg.attesa * 60000) { if (await prom()) rec.m1 = ora; }
    else if (rec.m1 && !rec.m2 && cfg.sollecito > 0 && ora - fine >= cfg.sollecito * 60000) { if (await prom()) rec.m2 = ora; }
  }
  await salva();
}

// The cron runs every 5 minutes and does every check at every run. On Cloudflare each call to the database or to the OCPP server
// costs about 1 ms of CPU and the free plan allows 10 per invocation: the run reads everything it needs with a single DB.batch,
// asks the OCPP server for state, events and prepaid charges with a single call and saves everything with a single final
// DB.batch. Only the real actions (emails, blocks, restarts, notifications), which are rare, stay outside this scheme.
const CRON_META = ["malfunzionamenti", "malfunzionamenti_stato", "malfunzionamenti_storico", "blocchi_pendenti", "avvisi_utenti_cfg", "avvisi_utenti",
  "riavvio_auto_cfg", "riavvio_auto_stato", "ultimo_scarico", "ultimo_errore", "rfid_stato", "ultimo_backup", "ocpp_rifiuti", "ultimo_ip",
  "consumo_chi", "cifratura_controllata"];
async function verificaMalfunzionamenti(env, ora = Date.now(), opz = {}) {
  const A = true, B = true;   // every check at every run (the two alternating runs were dropped: they did not bring the cron under the CPU limit)
  // reads: meta and number of cards always; prepaid cards, tickets and failed sign-ins live in tables the site creates by itself,
  // so if one is missing the batch fails and is repeated without them (only on a database just created)
  const base = [env.DB.prepare(`SELECT chiave, valore FROM meta WHERE chiave IN (${CRON_META.map(() => "?").join(",")})`).bind(...CRON_META),
    env.DB.prepare("SELECT COUNT(*) n FROM tessere")];
  const extra = [env.DB.prepare("SELECT * FROM prepagate"),
    env.DB.prepare("SELECT s.tag, s.inizio_utc, s.cont_ini_wh AS ini, s.energia_wh AS wh FROM sessioni s JOIN prepagate p ON p.tag = s.tag WHERE s.inizio_utc >= p.dal / 1000"),
    env.DB.prepare(SQL_TICKET_AUTO),
    env.DB.prepare("SELECT nome, COUNT(*) n FROM tentativi WHERE ts > ? GROUP BY nome HAVING n >= 5").bind(Math.floor(ora / 1000) - 600)];
  let rs;
  try { rs = await env.DB.batch([...base, ...extra]); }
  catch (_) { rs = [...await env.DB.batch(base), ...extra.map(() => null)]; }
  const raw = Object.fromEntries(rs[0].results.map((r) => [r.chiave, r.valore]));
  const M = (k, vuoto) => { try { return raw[k] !== undefined ? JSON.parse(raw[k]) : vuoto; } catch (_) { return vuoto; } };
  const nTessere = rs[1].results[0].n, prepLista = rs[2] ? rs[2].results : [], prepSess = rs[3] ? rs[3].results : null;
  const ticketRighe = rs[4] ? rs[4].results : null, tentativi = rs[5] ? rs[5].results : null;
  const ins = env.DB.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)"), scritture = [];
  if (B) {
    // encryption of old data: at most once an hour (it used to be once an hour per isolate, but the cron almost always starts
    // in a new isolate and redid it at nearly every run)
    if (ora - M("cifratura_controllata", 0) > 3600e3) {
      scritture.push(ins.bind("cifratura_controllata", JSON.stringify(ora)));
      try { await migraCifratura(env); } catch (_) { /* optional */ }
    }
    try { await applicaBlocchiPendenti(env, M("blocchi_pendenti", [])); } catch (_) { /* retry at the next run */ }
  }
  // a single call to the OCPP server: light state, events (unexpected restart) and, with prepaid cards, the charges seen over OCPP
  const DO = env.COLONNINA.get(env.COLONNINA.idFromName("colonnina"));
  const dal = prepLista.length ? Math.min(...prepLista.map((p) => p.dal)) : null;
  const live = await DO.fetch("https://do/cron" + (dal !== null ? "?tx=" + dal : ""), { method: "POST" }).then((r) => r.json()).catch(() => null);
  if (!live) return;
  const cfg = await leggiMalf(env, raw.malfunzionamenti !== undefined ? { valore: raw.malfunzionamenti } : null), stato = M("malfunzionamenti_stato", {}), storico = M("malfunzionamenti_storico", []);
  const ext = stato._ext || (stato._ext = {});
  const cfgRiavvio = M("riavvio_auto_cfg", {});
  let prep = null;
  if (A) {
    try { prep = await controlloPrepagate(env, ora, { lista: prepLista, sess: prepSess, st: live, scritture }); } catch (_) { /* optional */ }
    try { await avvisiUtenti(env, live, ora, { cfg: M("avvisi_utenti_cfg", {}), rec: M("avvisi_utenti", null), raw: raw.avvisi_utenti, prep, scritture }); } catch (_) { /* optional */ }   // after the prepaid check: the summary carries the updated remaining credit
  }
  try { await ticketAutoTutti(env, live, { cfg: cfgRiavvio, righe: ticketRighe || undefined }); } catch (_) { /* retry at the next round */ }   // tickets "my card does not work" / "the charge does not start"
  const eventiDO = A ? live.malf_eventi || [] : [];
  const on = (id) => cfg.regole[id].on, v = (id) => cfg.regole[id].min;
  const pr = live.prese && live.prese["1"], tx = live.transazione_aperta, ultimoIn = live.ultimo_in || live.ultimo_msg || null;
  const hbMin = Math.ceil(((live.heartbeat && live.heartbeat.voluto) || 300) / 60);
  const prima = (id) => (stato[id] && stato[id].da) || ora;
  const stP = pr ? pr.status : "", kwhTot = energiaKwh(live.meter), cod = pr && pr.errore && pr.errore !== "NoError" ? pr.errore : "";
  const guasto = pr && (stP === "Faulted" || cod);
  const cond = {};
  if (A) Object.assign(cond, {
    connessione: { da: live.connessa ? null : (ultimoIn || prima("connessione")), dett: () => ultimoIn ? "Ultimo messaggio ricevuto: " + dataIt(ultimoIn) : "Nessun messaggio ricevuto dopo l'ultimo avvio del server" },
    battito: { da: live.connessa && ultimoIn ? ultimoIn : null, dett: () => "Ultimo messaggio ricevuto: " + (ultimoIn ? dataIt(ultimoIn) : "-"), minimo: 2 * hbMin },
    presa: { da: guasto ? prima("presa") : null, dett: guasto ? "Stato della presa: " + stP + (cod ? " - " + cod + (ERRORI_OCPP[cod] ? " (" + ERRORI_OCPP[cod] + ")" : "") : "") : "" },
    presa_nd: { da: stP === "Unavailable" ? prima("presa_nd") : null, dett: "La presa risulta non disponibile (Unavailable)" },
    presa_ferma: { da: /^(Preparing|SuspendedEV|SuspendedEVSE|Finishing)$/.test(stP) ? prima("presa_ferma") : null, dett: "Stato della presa: " + stP + " (cavo collegato, nessuna ricarica in corso)" },
    lunga: { da: tx ? tx.inizio : null, dett: () => tx ? "Ricarica della tessera " + tx.tag + " iniziata il " + dataIt(tx.inizio) : "" },
    aperta: { da: tx && stP === "Available" ? prima("aperta") : null, dett: "Risulta una ricarica aperta ma la presa è libera" },
    nomi: { da: live.nomi_pendenti && !tx && !/^(Charging|Preparing|SuspendedEV|SuspendedEVSE|Finishing)$/.test(stP) ? prima("nomi") : null, dett: "I nomi delle tessere non sono stati rimessi sulla colonnina dopo l'invio della lista" },
    lista: { da: live.lista && live.lista.ok === false && !live.sync_pendente ? prima("lista") : null, dett: "L'ultimo invio della lista tessere alla colonnina non è andato a buon fine" },
  });
  if (B) {
    const sc = raw.ultimo_scarico, er = raw.ultimo_errore;
    cond.scarico = { da: sc !== undefined ? Date.parse(sc) : null, dett: () => "Ultimo scarico riuscito: " + (sc !== undefined ? dataIt(Date.parse(sc)) : "-") + (er !== undefined ? ". Ultimo errore: " + er.slice(0, 200) : "") };
  }
  const ora1h = ora - 3600e3;
  if (A) {
  // energy not increasing: the meter does not rise while the socket is charging
  if (tx && stP === "Charging" && kwhTot !== null) {
    const st = stato.energia || {}, mts = (live.meter && live.meter.ts) || null;
    const nuova = st.ts !== mts;                             // a new meter sample arrived since the last check
    const ferma = nuova && st.e === kwhTot;                   // new sample, same meter reading: stuck (an old reading proves nothing)
    cond.energia = { da: ferma ? (st.da || ora) : (nuova ? null : (st.da || null)), extra: { e: kwhTot, ts: mts }, dett: "Contatore fermo a " + kwhTot.toFixed(2) + " kWh durante la ricarica della tessera " + tx.tag };
  } else cond.energia = { da: null };
  // measure thresholds (fire at once)
  try { await riavvioAuto(env, live, ultimoIn, ora, { cfg: cfgRiavvio, st: M("riavvio_auto_stato", { tentativi: [] }), scritture }); } catch (_) { /* retry at the next run */ }
  const cadute = (live.cadute || []).filter((t) => t > ora1h).length;
  cond.riconnessioni = { da: cadute >= v("riconnessioni") ? prima("riconnessioni") : null, dett: cadute + " cadute della connessione nell'ultima ora" };
  const sf = live.sfasa && ora - live.sfasa.ts < 86400e3 ? live.sfasa.ms : null;
  cond.orologio = { da: sf !== null && Math.abs(sf) >= v("orologio") * 60000 ? prima("orologio") : null, dett: sf !== null ? "L'orologio della colonnina differisce di " + Math.round(sf / 60000) + " minuti da quello del server" : "" };
  const kwhRic = tx && kwhTot !== null && tx.meter_ini != null ? kwhTot - tx.meter_ini / (live.meter && live.meter.dati["Energy.Active.Import.Register"] && /^k/i.test(live.meter.dati["Energy.Active.Import.Register"].u) ? 1 : 1000) : null;
  cond.kwh = { da: kwhRic !== null && kwhRic >= v("kwh") ? prima("kwh") : null, dett: kwhRic !== null ? "Ricarica della tessera " + tx.tag + ": " + kwhRic.toFixed(1) + " kWh finora" : "" };
  const conta = {}; for (const x of live.rifiuti || []) if (x.ts > ora1h) conta[x.tag] = (conta[x.tag] || 0) + 1;
  const [tagMax, nMax] = Object.entries(conta).sort((a, b) => b[1] - a[1])[0] || ["", 0];
  cond.rifiutata = { da: nMax >= v("rifiutata") ? prima("rifiutata") : null, dett: "Tessera " + tagMax + " rifiutata " + nMax + " volte nell'ultima ora" };
  }
  if (B) {
  // from the site: cards, backup, sign-ins, connections with a wrong token
  if (on("tessere")) {
    const nCol = (M("rfid_stato", []) || []).length, nDb = nTessere;
    cond.tessere = { da: nCol !== nDb ? prima("tessere") : null, dett: "Tessere sulla colonnina: " + nCol + ", sul sito: " + nDb };
  }
  const bk = raw.ultimo_backup;
  cond.backup = { da: bk !== undefined ? Date.parse(bk) : null, dett: () => "Ultimo backup scaricato: " + (bk !== undefined ? dataIt(Date.parse(bk)) : "-") };
  if (on("login") && tentativi) cond.login = { da: tentativi.length ? prima("login") : null, dett: "Troppi accessi falliti per: " + tentativi.map((x) => x.nome).join(", ") };   // no table yet: no check
  if (on("limiti_cf") && env.CF_API_TOKEN && env.CF_ACCOUNT_ID) {          // today's usage (UTC) against the free-plan limits
    const cf = await consumiCloudflare(env), g = cf.giorni && cf.giorni[0];
    if (g) {
      const voci = [["richieste del sito", g.req, cf.limiti.req], ["righe lette D1", g.d1r, cf.limiti.d1r], ["righe scritte D1", g.d1w, cf.limiti.d1w],
        ["richieste OCPP", g.dor, cf.limiti.dor], ["durata OCPP (GB-s)", Math.round(g.dogbs), cf.limiti.dogbs], ["righe lette OCPP", g.dorr, cf.limiti.dorr], ["righe scritte OCPP", g.dorw, cf.limiti.dorw]];
      if (cf.spazio) { if (cf.spazio.d1) voci.push(["archivio D1 (byte)", cf.spazio.d1, cf.limiti.spazio]); if (cf.spazio.ocpp) voci.push(["archivio OCPP (byte)", cf.spazio.ocpp, cf.limiti.spazio]); }
      const sopra = voci.filter(([, x, l]) => x / l * 100 >= v("limiti_cf"));
      cond.limiti_cf = { da: sopra.length ? prima("limiti_cf") : null, dett: "Oggi (UTC): " + sopra.map(([n, x, l]) => `${n} ${x.toLocaleString("it-IT")} su ${l.toLocaleString("it-IT")} (${Math.round(x / l * 100)}%)`).join("; ") };
    }
  }
  const rt = (M("ocpp_rifiuti", []) || []).filter((t) => t > ora1h).length;
  cond.token = { da: rt >= v("token") ? prima("token") : null, dett: rt + " tentativi di collegamento OCPP con codice segreto sbagliato nell'ultima ora" };
  // settings read from the charger (at most once an hour)
  if (on("parametri") && live.connessa) {
    const e = ext.parametri || (ext.parametri = {});
    if (!e.ultimo || ora - e.ultimo > 3600e3) {
      try {
        const r0 = await (await DO.fetch("https://do/comando", { method: "POST", body: JSON.stringify({ azione: "GetConfiguration", payload: {} }) })).json();
        const r = r0 && r0.risposta ? r0.risposta : r0;   // the command reply comes as { ok, risposta }
        e.ultimo = ora;                                   // one read per hour even if the charger does not answer
        if (r && r.configurationKey) {
          const letti = Object.fromEntries(r.configurationKey.map((k) => [k.key, String(k.value)]));
          const voluti = { ...(live.lista_on ? { LocalAuthListEnabled: "true" } : {}), HeartbeatInterval: String((live.heartbeat && live.heartbeat.voluto) || 300),
            ...Object.fromEntries(Object.entries((live.parametri && live.parametri.voluti) || {}).map(([k, x]) => [k, String(x)])) };
          e.diff = Object.keys(voluti).filter((k) => letti[k] !== undefined && letti[k] !== voluti[k]).map((k) => `${k}: voluto ${voluti[k]}, letto ${letti[k]}`);
          e.ultimo = ora;
        }
      } catch (_) { /* retry at the next run */ }
    }
    cond.parametri = { da: e.diff && e.diff.length ? prima("parametri") : null, dett: (e.diff || []).join("; ") };
  }
  }
  for (const [id, c] of Object.entries(cond)) {
    const dett = () => typeof c.dett === "function" ? (c.dett = c.dett()) : c.dett;   // descriptions with dates: built only when a notice goes out
    const r = cfg.regole[id], d = MALF[id], st = stato[id] || {};
    const soglia = d.tipo === "durata" ? Math.max(r.min, c.minimo || 0) * 60000 : 0;
    const attivo = r.on && c.da != null && ora - c.da >= soglia;
    const sogliaTxt = d.tipo === "durata" ? durataIt(soglia) : r.min + " " + d.unita;
    if (attivo) {
      let n = { ...st, da: c.da, ...(c.extra || {}) };
      if (!n.reg) { n.reg = true; storico.unshift({ id, dal: c.da, al: null }); }
      if (r.not && !n.nSent) { await notifica(env, d.label, dett() + " - soglia " + sogliaTxt, ora); n.nSent = true; }
      if (!n.notificato) {
        if (!r.mail) { if (n.nSent) { n.notificato = ora; n.esito = "notifica"; } }
        else if (cfg.a.length) {
          const m = await inviaMail(env, cfg.a, `Malfunzionamento: ${d.label} - ${TITOLO}`,
            mailMalf("Malfunzionamento: " + d.label, [dett(), "Dura da: " + dataIt(c.da) + " (" + durataIt(ora - c.da) + ")", "Soglia impostata: " + sogliaTxt, "Malfunction: " + d.label]), cfg.cc);
          n.esito = m; if (m === "inviata") n.notificato = ora;
          else if (!n.nSent && !n.notif) { n.notif = true; await notifica(env, d.label, dett() + " (email non inviata)", ora); }
        } else if (!n.nSent && !n.notif) { n.notif = true; await notifica(env, d.label, dett() + " (nessun destinatario email)", ora); }
      }
      stato[id] = n;
    } else if (st.reg) {
      const aperto = storico.find((x) => x.id === id && x.al === null); if (aperto) aperto.al = ora;
      if (st.notificato && st.esito === "inviata" && r.mail) {
        const m = await inviaMail(env, cfg.a, `Ripristinato: ${d.label} - ${TITOLO}`,
          mailMalf("Ripristinato: " + d.label, ["Il problema è rientrato.", "Segnalato il: " + dataIt(st.notificato), "Durata: " + durataIt(ora - (st.da || st.notificato)), "Resolved: " + d.label]), cfg.cc);
        if (m !== "inviata") { stato[id] = { ...st, esito: m, risolto: true }; continue; }
      }
      delete stato[id];
    } else if (c.da != null && r.on) stato[id] = { da: c.da, notificato: null, ...(c.extra || {}) };
    else if (c.extra && r.on) stato[id] = { ...c.extra };   // no episode, but the last sample is needed by the next check
    else delete stato[id];
  }
  // single events: unexpected restart (from the charger), public IP change, firmware change
  const eventi = eventiDO.filter((x) => x.id === "riavvio");
  if (B) {
    const ip = M("ultimo_ip", null);
    if (ip && ip.ip) { if (ext.ip && ext.ip !== ip.ip) eventi.push({ id: "ip", ts: ora, dett: "L'indirizzo IP pubblico è passato da " + ext.ip + " a " + ip.ip }); ext.ip = ip.ip; }
  }
  const fw = A && live.boot && live.boot.firmwareVersion;
  if (fw) { if (ext.fw && ext.fw !== fw) eventi.push({ id: "firmware", ts: ora, dett: "La versione del firmware è passata da " + ext.fw + " a " + fw }); ext.fw = fw; }
  for (const x of eventi) {
    if (!on(x.id)) continue;
    const d = MALF[x.id];
    const rx = cfg.regole[x.id];
    let m = "non richiesta";
    if (rx.mail) { m = "nessun destinatario"; if (cfg.a.length) m = await inviaMail(env, cfg.a, `Avviso: ${d.label} - ${TITOLO}`, mailMalf("Avviso: " + d.label, [x.dett, "Il: " + dataIt(x.ts), "Notice: " + d.label]), cfg.cc); }
    if (rx.not || (rx.mail && m !== "inviata")) await notifica(env, d.label, x.dett + (rx.mail && m !== "inviata" ? " (email non inviata)" : ""), x.ts);
    storico.unshift({ id: x.id, dal: x.ts, al: x.ts, evento: true, inviata: m === "inviata" });
  }
  storico.length = Math.min(storico.length, 100);
  // a single DB.batch with everything the run queued; state and history are rewritten only if they changed
  scritture.push(ins.bind("monitor_ultimo", JSON.stringify(ora)));
  const nuovoStato = JSON.stringify(stato), nuovoStorico = JSON.stringify(storico);
  if (nuovoStato !== raw.malfunzionamenti_stato) scritture.push(ins.bind("malfunzionamenti_stato", nuovoStato));
  if (nuovoStorico !== raw.malfunzionamenti_storico) scritture.push(ins.bind("malfunzionamenti_storico", nuovoStorico));
  if (opz.chi) {                                            // "What it costs": the run's counts (this batch included) go in the same write
    registraChi(opz.chi.chiave, { q: opz.chi.c.q + 1, f: opz.chi.c.f });
    scritture.push(ins.bind("consumo_chi", JSON.stringify(chiUnisci(M("consumo_chi", null)))));
    opz.chi.fatto = true;
  }
  try { await env.DB.batch(scritture); }
  catch (e) { if (opz.chi) opz.chi.fatto = false; throw e; }
}

// ------------------------------------------------ minimal PDF (text only, no libraries)
function creaPdf() {
  const pagine = [];
  let cur = null, y = 0;
  const nuova = () => { cur = []; pagine.push(cur); y = 800; };
  nuova();
  const W = (t, sz) => [...String(t)].reduce((s, c) => s + (c === "," || c === "." || c === " " ? 278 : c === "-" ? 333 : 556), 0) * sz / 1000;
  const enc = (t) => String(t).replace(/€/g, "\x80").replace(/[^\x20-\x7e\xa0-\xff\x80]/g, "?").replace(/([()\\])/g, "\\$1");
  const testo = (x, t, sz = 9, bold = false, destra = false) => {
    const xx = destra ? x - W(t, sz) : x;
    cur.push(`BT /F${bold ? 2 : 1} ${sz} Tf ${xx.toFixed(1)} ${y.toFixed(1)} Td (${enc(t)}) Tj ET`);
  };
  const filetto = (x1, x2, sp = 0.5) => cur.push(`${sp} w ${x1} ${(y - 3).toFixed(1)} m ${x2} ${(y - 3).toFixed(1)} l S`);
  const giu = (n = 1, h = 13) => { y -= n * h; };
  const serve = (righe) => { if (y - righe * 13 < 50) nuova(); };
  const build = () => {
    pagine.forEach((c, i) => { y = 25; cur = c; testo(555, `Pagina ${i + 1} di ${pagine.length}`, 8, false, true); });
    let out = "%PDF-1.4\n";
    const off = [];
    const add = (n, body) => { off[n] = out.length; out += `${n} 0 obj\n${body}\nendobj\n`; };
    const np = pagine.length;
    add(1, "<< /Type /Catalog /Pages 2 0 R >>");
    add(2, `<< /Type /Pages /Count ${np} /Kids [${pagine.map((_, i) => `${5 + i * 2} 0 R`).join(" ")}] >>`);
    add(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    add(4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    pagine.forEach((c, i) => {
      const flusso = c.join("\n");
      add(5 + i * 2, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`);
      add(6 + i * 2, `<< /Length ${flusso.length} >>\nstream\n${flusso}\nendstream`);
    });
    const n = 4 + np * 2, x0 = out.length;
    out += `xref\n0 ${n + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= n; i++) out += String(off[i]).padStart(10, "0") + " 00000 n \n";
    out += `trailer\n<< /Size ${n + 1} /Root 1 0 R >>\nstartxref\n${x0}\n%%EOF\n`;
    return out;                                   // "binary" string (every character = 1 byte)
  };
  return { testo, filetto, giu, serve, build, y: () => y };
}

function pdfReportPrezzo(r) {
  const P = creaPdf(), N = (x, d = 2) => num(x, d);
  P.testo(40, TITOLO, 13, true); P.giu(1.4);
  P.testo(40, `Ripartizione costi di ricarica - ${r.titolo}`, 11, true); P.giu(1.3);
  P.testo(40, `Prezzo ${N(r.prezzo, 4)} €/kWh   IVA ${N(r.iva_pct, 1)}%   Importi in euro`, 9); P.giu(2);
  // summary per card
  const intest = () => {
    P.testo(40, "Tessera", 9, true); P.testo(110, "Utente", 9, true);
    P.testo(330, "Sess.", 9, true, true); P.testo(385, "kWh", 9, true, true); P.testo(450, "Imponibile", 9, true, true);
    P.testo(505, "IVA", 9, true, true); P.testo(555, "Totale", 9, true, true); P.filetto(40, 555, 0.8); P.giu();
  };
  P.testo(40, "Riepilogo per tessera", 10, true); P.giu(1.3); intest();
  for (const t of r.tessere) {
    P.serve(2);
    P.testo(40, t.tag); P.testo(110, t.nome.slice(0, 40));
    P.testo(330, String(t.n), 9, false, true); P.testo(385, N(t.kwh), 9, false, true); P.testo(450, N(t.imp), 9, false, true);
    P.testo(505, N(t.iva), 9, false, true); P.testo(555, N(t.tot), 9, false, true); P.giu();
  }
  P.filetto(40, 555); P.giu(1.1);
  P.testo(110, "Totale", 9, true);
  P.testo(330, String(r.tessere.reduce((x, t) => x + t.n, 0)), 9, true, true); P.testo(385, N(r.kwh_tessere), 9, true, true);
  P.testo(450, N(r.imp_tessere), 9, true, true); P.testo(505, N(r.iva_tessere), 9, true, true); P.testo(555, N(r.tot_tessere), 9, true, true);
  P.giu(2.5);
  // session details
  P.serve(4); P.testo(40, "Dettaglio delle sessioni", 10, true); P.giu(1.6);
  for (const t of r.tessere) {
    P.serve(Math.min(t.sess.length, 3) + 3);
    P.testo(40, `${t.tag} - ${t.nome}`.slice(0, 60), 10, true);
    P.testo(330, `${t.n} sess.`, 9, true, true); P.testo(385, N(t.kwh), 9, true, true); P.testo(450, N(t.imp), 9, true, true);
    P.testo(505, N(t.iva), 9, true, true); P.testo(555, N(t.tot), 9, true, true); P.filetto(40, 555, 0.8); P.giu();
    for (const x of t.sess) {
      P.serve(2);
      P.testo(55, x.inizio); P.testo(150, x.fine);
      P.testo(385, N(x.kwh), 9, false, true); P.testo(450, N(x.imp), 9, false, true);
      P.testo(505, N(x.iva), 9, false, true); P.testo(555, N(x.tot), 9, false, true); P.giu();
    }
    P.giu(0.8);
  }
  return P.build();
}

async function mieRicariche(env, tags, anno) {
  tags = Array.isArray(tags) ? tags : [tags];
  const out = [], pre = await datiAnno(env);
  for (let m = 1; m <= 12; m++) {
    const r = await reportMese(env, anno, m, false, pre);
    const ts = r.tessere.filter((x) => tags.includes(x.tag));          // if the card changed name during the month it appears more than once
    const sm = (k) => ts.reduce((z, x) => z + (x[k] || 0), 0);
    const t = ts.length ? { n: sm("n"), kwh: sm("kwh"), imp: ts[0].imp == null ? null : r2(sm("imp")), iva: ts[0].iva == null ? null : r2(sm("iva")),
      tot: ts[0].tot == null ? null : r2(sm("tot")), sess: ts.flatMap((x) => x.sess.map((z) => ({ ...z, tag: x.tag }))) } : null;
    out.push({ mese: m, nome: MESI[m - 1], prezzo: r.prezzo, iva_pct: r.iva_pct, n: t ? t.n : 0,
      kwh: t ? t.kwh : 0, imp: t ? t.imp : null, iva: t ? t.iva : null, tot: t ? t.tot : null, sess: t ? t.sess : [] });
  }
  return out;
}

function pdfMieRicariche(nome, tag, anno, mese, lista) {
  const P = creaPdf(), N = (x, d = 2) => num(x, d);
  const sel = mese ? lista.filter((x) => x.mese === mese) : lista;
  P.testo(40, TITOLO, 13, true); P.giu(1.4);
  P.testo(40, `Le mie ricariche - ${nome ? nome + " - " : ""}tessera ${tag}`, 11, true); P.giu(1.3);
  P.testo(40, mese ? `${MESI[mese - 1]} ${anno}` : `Anno ${anno}`, 9); P.giu(2);
  if (!mese) {
    P.testo(40, "Riepilogo per mese", 10, true); P.giu(1.3);
    P.testo(40, "Mese", 9, true); P.testo(220, "Ricariche", 9, true, true); P.testo(285, "kWh", 9, true, true);
    P.testo(345, "€/kWh", 9, true, true); P.testo(420, "Imponibile", 9, true, true); P.testo(485, "IVA", 9, true, true);
    P.testo(555, "Totale", 9, true, true); P.filetto(40, 555, 0.8); P.giu();
    let k = 0, tt = 0, ok = false, nn = 0;
    for (const x of sel) {
      P.serve(2);
      P.testo(40, x.nome); P.testo(220, String(x.n), 9, false, true); P.testo(285, N(x.kwh), 9, false, true);
      P.testo(345, x.prezzo === null ? "-" : N(x.prezzo, 4), 9, false, true);
      P.testo(420, N(x.imp), 9, false, true); P.testo(485, N(x.iva), 9, false, true); P.testo(555, N(x.tot), 9, false, true);
      P.giu(); k += x.kwh; nn += x.n; if (x.tot !== null) { tt += x.tot; ok = true; }
    }
    P.filetto(40, 555); P.giu(1.1);
    P.testo(40, "Totale", 9, true); P.testo(220, String(nn), 9, true, true); P.testo(285, N(k), 9, true, true);
    P.testo(555, ok ? N(Math.round(tt * 100) / 100) : "-", 9, true, true);
    P.giu(2.5);
  }
  P.serve(4); P.testo(40, "Dettaglio delle sessioni", 10, true); P.giu(1.6);
  let nessuna = true;
  for (const x of sel) {
    if (!x.n) continue;
    nessuna = false;
    P.serve(Math.min(x.sess.length, 3) + 3);
    P.testo(40, `${x.nome} ${anno}`, 10, true);
    P.testo(330, `${x.n} sess.`, 9, true, true); P.testo(385, N(x.kwh), 9, true, true); P.testo(450, N(x.imp), 9, true, true);
    P.testo(505, N(x.iva), 9, true, true); P.testo(555, N(x.tot), 9, true, true); P.filetto(40, 555, 0.8); P.giu();
    for (const s of x.sess) {
      P.serve(2);
      P.testo(55, s.inizio); P.testo(150, s.fine);
      P.testo(385, N(s.kwh), 9, false, true); P.testo(450, N(s.imp), 9, false, true);
      P.testo(505, N(s.iva), 9, false, true); P.testo(555, N(s.tot), 9, false, true); P.giu();
    }
    if (x.prezzo === null) { P.testo(55, "Prezzo del mese non ancora inserito: importi non disponibili.", 8); P.giu(); }
    else { P.testo(55, `Prezzo ${N(x.prezzo, 4)} €/kWh - IVA ${N(x.iva_pct, 1)}% - importi in euro`, 8); P.giu(); }
    P.giu(0.8);
  }
  if (nessuna) { P.testo(40, "Nessuna ricarica nel periodo selezionato.", 9); P.giu(); }
  return P.build();
}

async function inviaReportPrezzo(env, anno, mese, origin) {
  const d = await leggiDestinatari(env);
  if (!d.a.length) return "nessun destinatario";
  const r = await reportMese(env, anno, mese, false);
  const td = (v, n) => `<td style="padding:5px 8px;border-bottom:1px solid #ddd;${n ? "text-align:right;white-space:nowrap" : ""}">${v}</td>`;
  const th = (v, n) => `<th style="padding:5px 8px;border-bottom:2px solid #333;text-align:${n ? "right" : "left"}">${v}</th>`;
  let righe = "";
  for (const t of r.tessere)
    righe += `<tr>${td(esc(t.tag))}${td(esc(t.nome))}${td(t.n, 1)}${td(num(t.kwh), 1)}${td(num(t.imp), 1)}${td(num(t.iva), 1)}${td(num(t.tot), 1)}</tr>`;
  if (!r.tessere.length) righe = `<tr><td colspan="7" style="padding:8px"><i>Nessuna ricarica con tessera in questo mese.</i></td></tr>`;
  const n = r.tessere.reduce((x, t) => x + t.n, 0);
  const html = `<div style="font-family:Arial,sans-serif;max-width:720px">` +
    `<h2 style="margin:0 0 4px">${esc(TITOLO)}</h2>` +
    `<p style="color:#555;margin:0 0 16px">Ripartizione costi di ricarica - ${esc(r.titolo)}</p>` +
    `<p>Buongiorno,<br>è stato inserito il prezzo dell'energia di ${esc(r.titolo)}. Di seguito la ripartizione per tessera.</p>` +
    `<p>Prezzo: <b>${num(r.prezzo, 4)} &euro;/kWh</b> - IVA: <b>${num(r.iva_pct, 1)}%</b></p>` +
    `<table style="border-collapse:collapse;width:100%;font-size:14px"><tr>${th("Tessera")}${th("Utente")}${th("Sess.", 1)}${th("kWh", 1)}${th("Imponibile", 1)}${th("IVA", 1)}${th("Totale", 1)}</tr>${righe}` +
    `<tr style="font-weight:bold">${td("")}${td("Totale")}${td(n, 1)}${td(num(r.kwh_tessere), 1)}${td(num(r.imp_tessere), 1)}${td(num(r.iva_tessere), 1)}${td(num(r.tot_tessere), 1)}</tr></table>` +
    `<p style="color:#555;font-size:13px">Importi in euro. Il prezzo del mese è ora bloccato. Il dettaglio di tutte le sessioni è nel PDF allegato ed è consultabile anche nella pagina: ${esc(origin)}</p>${NOREPLY}</div>`;
  let allegati;
  try { allegati = [{ filename: `Ricariche_${anno}-${String(mese).padStart(2, "0")}.pdf`, content: btoa(pdfReportPrezzo(r)) }]; }
  catch (e) { allegati = undefined; }                       // if the PDF cannot be generated the email goes out anyway
  return inviaMail(env, d.a, `Ripartizione ricariche ${r.titolo} - ${TITOLO}`, html, d.cc, allegati);
}

// when the price is entered, every user with cards and charging sessions in that month gets their own amounts (only theirs)
const MAX_RICHIESTE_UTENTI = 45;                            // emails to users: the free plan allows 50 outbound calls per invocation
async function inviaMailUtentiPrezzo(env, anno, mese, origin) {
  const c = await leggiConfig(env), mailOk = !!(c.resend_key && c.mail_from);   // email from Settings
  if (!mailOk) return { inviate: 0, errori: 0 };
  const r = await reportMese(env, anno, mese, false);
  if (r.prezzo == null || !r.tessere.length) return { inviate: 0, errori: 0 };
  const utenti = (await env.DB.prepare("SELECT nome, tessera, tessere_altre, lingua FROM utenti WHERE verifica_hash IS NULL").all()).results;
  let inviate = 0, errori = 0, saltate = 0, richieste = 1;   // 1 = the report to the recipients
  for (const u of utenti) {
    if (!EMAIL_OK.test(u.nome)) continue;
    const tags = tessereDi(u), ts = r.tessere.filter((x) => tags.includes(x.tag));
    if (!ts.length) continue;                               // no sessions this month: no email
    if (richieste >= MAX_RICHIESTE_UTENTI) { saltate++; continue; }
    const perTag = {};                                      // a card that changed holder name during the month appears more than once
    for (const x of ts) {
      const d = (perTag[x.tag] ||= { n: 0, kwh: 0, imp: 0, iva: 0, tot: 0 });
      d.n += x.n; d.kwh += x.kwh; d.imp += x.imp || 0; d.iva += x.iva || 0; d.tot += x.tot || 0;
    }
    const tot = Object.values(perTag).reduce((s, d) => s + d.tot, 0);
    const v = (l) => ({ mese: l === "it" ? r.titolo : l === "en" ? r.titolo_en : meseAnno(l, r.anno, r.mese), prezzo: numL(l, r.prezzo, 4), valuta: VALUTA,
      iva: numL(l, r.iva_pct, 1), tot: soldiL(l, tot), url: origin });
    const righe = (l) => Object.entries(perTag).map(([tag, d]) => tm(l, d.n === 1 ? "Tessera {tag}: 1 ricarica, {kwh} kWh - imponibile {imp}, IVA {iva}, totale {tot}"
      : "Tessera {tag}: {n} ricariche, {kwh} kWh - imponibile {imp}, IVA {iva}, totale {tot}",
      { tag, n: d.n, kwh: numL(l, d.kwh), imp: soldiL(l, d.imp), iva: soldiL(l, d.iva), tot: soldiL(l, d.tot) }));
    const p = parti(u.lingua, (l) => ({ tit: tm(l, "Le tue ricariche di {mese}", v(l)), righe: [
      tm(l, "è stato inserito il prezzo dell'energia di {mese}: {prezzo} {valuta}/kWh, IVA {iva}%.", v(l)), ...righe(l), tm(l, "Totale: {tot}.", v(l)),
      tm(l, "Il dettaglio di ogni sessione è nell'area riservata, scheda \"Le mie ricariche\": {url}", v(l))] }));
    if (mailOk) {
      const m = await inviaMail(env, u.nome, oggetto(p), mailRighe(p));
      richieste++;
      if (m === "inviata") inviate++; else errori++;
    }
  }
  if (errori || saltate) await notifica(env, "Email del prezzo agli utenti", `${r.titolo}: ${inviate} inviate, ${errori} non riuscite, ${saltate} non inviate per il limite di ${MAX_RICHIESTE_UTENTI} richieste.`);
  return { inviate, errori };
}

function leggiPermessi(b) {
  return JSON.stringify(Object.fromEntries(PERMESSI.map((k) => [k, b && b[k] ? 1 : 0])));
}

// main card + other cards of the same user: checks they exist; returns { tess, altre } or { errore }
async function leggiTessereForm(env, b) {
  let tess = null; const altre = [];
  if (b.tessera) {
    const t = await env.DB.prepare("SELECT tag FROM tessere WHERE tag=?").bind(String(b.tessera).toUpperCase()).first();
    if (!t) return { errore: "Tessera non trovata: scarica prima dalla colonnina" };
    tess = t.tag;
  }
  if (tess && Array.isArray(b.tessere_altre)) for (const x of b.tessere_altre.slice(0, 8)) {
    const tag = String(x || "").toUpperCase();
    if (!tag || tag === tess || altre.includes(tag)) continue;
    const t = await env.DB.prepare("SELECT tag FROM tessere WHERE tag=?").bind(tag).first();
    if (!t) return { errore: "Tessera non trovata: scarica prima dalla colonnina" };
    altre.push(t.tag);
  }
  return { tess, altre };
}
async function gestisciUtenti(env, me, b, origin) {
  const nome = String(b.nome || "").trim().toLowerCase();
  if (b.azione === "invita") {
    if (!EMAIL_OK.test(nome)) return json({ errore: "Indirizzo email non valido" }, 400);
    const es = await env.DB.prepare("SELECT nome, ruolo, lingua FROM utenti WHERE nome=?").bind(nome).first();
    if (es && es.ruolo === "admin") return json({ errore: "Questo utente è l'admin" }, 400);
    const tf = await leggiTessereForm(env, b);
    if (tf.errore) return json({ errore: tf.errore }, 400);
    const tess = tf.tess; let nomeTess = "";
    if (tess) nomeTess = (await env.DB.prepare("SELECT nome FROM tessere WHERE tag=?").bind(tess).first()).nome;
    const tok = hex(crypto.getRandomValues(new Uint8Array(32)));
    const exp = Math.floor(Date.now() / 1000) + DURATA_INVITO;
    if (es) {
      await env.DB.prepare("UPDATE utenti SET invito_hash=?, invito_exp=?, permessi=?, tessera=? WHERE nome=?")
        .bind(await sha256(tok), exp, leggiPermessi(b.permessi), tess, nome).run();
    } else {
      await env.DB.prepare("INSERT INTO utenti (nome, salt, hash, ruolo, permessi, invito_hash, invito_exp, tessera) VALUES (?,?,?,?,?,?,?,?)")
        .bind(nome, "", "", "utente", leggiPermessi(b.permessi), await sha256(tok), exp, tess).run();
    }
    await env.DB.prepare("UPDATE utenti SET tessere_altre=? WHERE nome=?").bind(tf.altre.length ? JSON.stringify(tf.altre) : null, nome).run();
    const link = `${origin}/?invito=${tok}&e=${encodeURIComponent(nome)}`;
    const lin = lingueMessaggio((es && es.lingua) || b.lang);   // the user's language if known, otherwise the administrator's
    const bottone = (t) => `<p><a href="${link}" style="display:inline-block;background:#0b6bcb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">${esc(t)}</a></p>`;
    const mail = await inviaMail(env, nome, lin.map((l) => tm(l, "Accesso a {titolo}", { titolo: TITOLO })).join(" / "),
      mailHtml(lin, (l) => testata(l, tm(l, "Ripartizione costi di ricarica")) + `<p>${esc(tm(l, "Buongiorno,"))}</p>` +
        `<p>${esc(tm(l, "è stato creato un accesso a tuo nome: {cosa}.", { cosa: tess ? tm(l, "potrai consultare le tue ricariche (tessera {tag}, {nome})", { tag: tess, nome: nomeTess })
          : tm(l, "potrai consultare i report delle ricariche") }))}</p>` +
        `<p>${esc(tm(l, "Per iniziare scegli la tua password dal pulsante qui sotto. Il link è personale, vale 72 ore e si può usare una volta sola."))}</p>` + bottone(tm(l, "Scegli la password")) +
        `<p style="color:#555;font-size:13px">${esc(tm(l, "Il tuo nome utente è {nome}.", { nome }))}</p>`,
      `<p style="color:#555;font-size:13px">${esc(lin.map((l) => tm(l, "Se il pulsante non funziona copia questo indirizzo nel browser")).join(" / "))}:<br>${link}</p>`));
    return json({ ok: true, mail, link: mail === "inviata" ? undefined : link });
  }
  if (b.azione === "permessi") {
    const tf = await leggiTessereForm(env, b);
    if (tf.errore) return json({ errore: tf.errore }, 400);
    const tess = tf.tess;
    const prima = await env.DB.prepare("SELECT tessera, registrato_il, profilo_il, verifica_hash, nome_proprio FROM utenti WHERE nome=?").bind(nome).first();
    let an = null;                                          // personal details corrected by the admin (only for users with a profile): same rules as the registration
    if (b.anagrafica && typeof b.anagrafica === "object" && prima && (prima.registrato_il || prima.profilo_il)) {
      const nomeP = nomePulito(b.anagrafica.nome), cognome = nomePulito(b.anagrafica.cognome);
      const t1 = String(b.anagrafica.tel1 || "").replace(/\s/g, ""), t2 = String(b.anagrafica.tel2 || "").replace(/\s/g, "");
      if (!nomeP || !cognome) return json({ errore: "Inserisci nome e cognome" }, 400);
      if (!TEL_OK.test(t1)) return json({ errore: "Numero di telefono non valido" }, 400);
      if (t2 && !TEL_OK.test(t2)) return json({ errore: "Secondo numero di telefono non valido" }, 400);
      an = { nomeP, cognome, t1, t2 };
    }
    const r = await env.DB.prepare("UPDATE utenti SET permessi=?, tessera=? WHERE nome=? AND ruolo<>'admin'").bind(leggiPermessi(b.permessi), tess, nome).run();
    if (r.meta.changes) await env.DB.prepare("UPDATE utenti SET tessere_altre=? WHERE nome=?").bind(tf.altre.length ? JSON.stringify(tf.altre) : null, nome).run();
    if (r.meta.changes && an) await env.DB.prepare("UPDATE utenti SET nome_proprio=?, cognome=?, tel1=?, tel2=? WHERE nome=?")
      .bind(await cifra(env, an.nomeP, nome + "|nome_proprio"), await cifra(env, an.cognome, nome + "|cognome"), await cifra(env, an.t1, nome + "|tel1"), an.t2 ? await cifra(env, an.t2, nome + "|tel2") : null, nome).run();
    let mail;
    if (r.meta.changes && prima && prima.registrato_il && !prima.tessera && tess && !prima.verifica_hash) mail = await mailAttivazione(env, nome, await decifra(env, prima.nome_proprio, nome + "|nome_proprio"), tess, origin);   // self-registered user: now active
    return json(r.meta.changes ? { ok: true, mail } : { errore: "utente non trovato" }, r.meta.changes ? 200 : 404);
  }
  if (b.azione === "elimina") {
    const es = await env.DB.prepare("SELECT ruolo FROM utenti WHERE nome=?").bind(nome).first();
    if (!es) return json({ errore: "utente non trovato" }, 404);
    if (es.ruolo === "admin") return json({ errore: "L'admin non si può eliminare" }, 400);
    await env.DB.prepare("DELETE FROM utenti WHERE nome=?").bind(nome).run();
    await env.DB.prepare("DELETE FROM ticket WHERE utente=?").bind(nome).run();
    return json({ ok: true });
  }
  return json({ errore: "azione non valida" }, 400);
}

// block/unblock of a card: effective at once for the OCPP server (state in meta) and also written to the charger;
// if the charger does not answer the block stays "in attesa" (pending) and the 5-minute check retries. Returns "ok" or "in attesa".
// When the charger receives the list over OCPP (which does not contain blocked cards) it removes them from its own list: that is why blocked cards
// are recorded in the register (meta 'tessere_bloccate', with name and expiry) and unblocking puts them back in the list.
async function bloccaTessera(env, tag, blocca) {
  const stato = blocca ? "1" : "0";
  const regVecchio = await leggiMeta(env, "tessere_bloccate", []);
  const salvato = regVecchio.find((x) => x.tag === tag) || null;
  const reg = regVecchio.filter((x) => x.tag !== tag);
  const nomeDb = async () => { const r = await env.DB.prepare("SELECT nome FROM tessere WHERE tag=?").bind(tag).first(); return rfidNome(r ? r.nome : tag).slice(0, RFID_NOME_MAX); };
  let nome = salvato && salvato.nome ? salvato.nome : await nomeDb(), scad = salvato ? salvato.scad || "" : "";
  const salvaReg = async () => { if (blocca) reg.push({ tag, nome, scad }); await salvaMeta(env, "tessere_bloccate", reg); };
  const c = await leggiMeta(env, "rfid_stato", null);      // OCPP server view: effective at once
  if (Array.isArray(c)) {
    const x = c.find((t) => t.id === tag);
    if (x) x.stato = stato; else if (!blocca) c.push({ id: tag, scad, stato });
    c.sort((p, q) => (p.id < q.id ? -1 : 1));
    await salvaMeta(env, "rfid_stato", c);
  }
  // the card list is sent to the charger over OCPP too (deferred by 30 s): rfidCache would not do it, the state in meta is already updated
  try { await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/sync-differita", { method: "POST" }); } catch (_) { /* not connected: it is aligned at its next start*/ }
  const pend = (await leggiMeta(env, "blocchi_pendenti", [])).filter((p) => p.tag !== tag);
  try {
    const prima = riempiNomi(await rfidDallaColonnina(env), await nomiDb(env));
    const x = prima.find((t) => t.id === tag);
    if (x) {
      if (x.nome) nome = x.nome;
      scad = x.scad || scad;
      if (x.stato !== stato) await rfidScrivi(env, prima, prima.map((t) => (t.id === tag ? { ...t, stato } : t)));
    } else if (!blocca) {                                   // removed from the charger after the block: put it back in the list
      await rfidScrivi(env, prima, [...prima, { id: tag, scad, nome, stato: "0" }]);
    }
    await salvaReg();
    await salvaMeta(env, "blocchi_pendenti", pend);
    return "ok";
  } catch (_) {
    pend.push({ tag, stato });
    await salvaReg();
    await salvaMeta(env, "blocchi_pendenti", pend);
    return "in attesa";
  }
}
// card list for the admin: those on the charger plus those blocked by the site (the charger removes them from its list), with state "1" (blocked)
async function conBloccate(env, lista) {
  const reg = await leggiMeta(env, "tessere_bloccate", []);
  const out = lista.concat(reg.filter((r) => !lista.some((x) => x.id === r.tag)).map((r) => ({ id: r.tag, scad: r.scad || "", nome: r.nome || "", stato: "1", bloccata_sito: true })));
  const pre = (await env.DB.prepare("SELECT tag, residuo_cent, bloccata FROM prepagate").all()).results;   // "prepaid" label in the list
  for (const x of out) { const p = pre.find((y) => y.tag === x.id); if (p) x.prepagata = { residuo_cent: p.residuo_cent, bloccata: p.bloccata }; }
  return out;
}
async function applicaBlocchiPendenti(env, pre) {      // pre: list already read by the cron
  const pend = pre !== undefined ? pre : await leggiMeta(env, "blocchi_pendenti", []);
  for (const p of pend.slice(0, 5)) await bloccaTessera(env, p.tag, p.stato === "1");
}

// ------------------------------------------------ prepaid cards: a credit in euros deducted with an indicative per-card price.
// Consumption comes from the card's charges since activation: those downloaded from the charger (sessioni table) merged with
// those seen by the OCPP server (the ongoing one too), without duplicates. When the credit is used up the card is blocked and
// the ongoing charge is stopped remotely; the OCPP server stops the charge by itself at the first sample beyond the cached residuo_wh.
const PREP_TOLL_WH = 20;                                   // same charge seen by charger and OCPP server: start counter equal within 20 Wh
const eurC = (c) => (c / 100).toFixed(2).replace(".", ",");
async function prepagateDO(env, dal) {                     // OCPP server state plus the charges seen through OCPP since the oldest activation
  try { return await (await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/stato?tx=" + dal)).json(); } catch (_) { return null; }
}
// sess (from the cron): downloaded charges of every prepaid card, already read in one go (tag, inizio_utc, ini, wh)
async function prepagateCalcola(env, lista, st, sess) {
  const out = [];
  for (const p of lista) {
    const righe = (sess ? sess.filter((r) => r.tag === p.tag && r.inizio_utc >= Math.floor(p.dal / 1000))
      : (await env.DB.prepare("SELECT cont_ini_wh AS ini, energia_wh AS wh FROM sessioni WHERE tag=? AND inizio_utc>=?").bind(p.tag, Math.floor(p.dal / 1000)).all()).results)
      .map((r) => ({ ini: r.ini, wh: r.wh, aperta: false }));
    let aperta = null;
    for (const x of (st && st.tx) || []) {
      if (x.tag !== p.tag || x.inizio < p.dal || x.meter_ini == null) continue;
      let wh = x.meter_fin != null ? x.meter_fin - x.meter_ini : null;
      if (wh === null) {                                   // ongoing charge: energy from the last meter sample
        const e = st.meter && st.meter.tx === x.id ? energiaKwh(st.meter) : null;
        wh = e !== null ? Math.round(e * 1000) - x.meter_ini : 0;
        aperta = { id: x.id, wh: Math.max(0, wh) };
      }
      righe.push({ ini: x.meter_ini, wh: Math.max(0, wh), aperta: x.meter_fin == null });
    }
    righe.sort((a, b) => a.ini - b.ini);
    let cons = 0, inCorso = 0, prec = null;
    for (const r of righe) {
      if (prec && Math.abs(r.ini - prec.ini) <= PREP_TOLL_WH) { if (r.wh > prec.wh) { cons += r.wh - prec.wh; prec.wh = r.wh; } continue; }   // duplicate: the higher value wins
      cons += r.wh; if (r.aperta) inCorso = r.wh; prec = r;
    }
    const consC = Math.round(cons / 1000 * p.prezzo_cent), resC = p.credito_cent - consC;
    let storico = []; try { storico = JSON.parse(p.storico || "[]"); } catch (_) { /* empty */ }
    out.push({ ...p, storico, consumato_wh: cons, in_corso_wh: inCorso, consumato_cent: consC, residuo_cent: resC, residuo_wh: Math.max(0, Math.floor(resC * 1000 / p.prezzo_cent)), aperta_tx: aperta });
  }
  return out;
}
async function utenteDiTessera(env, tag) {
  const like = `%"${tag}"%`;
  return await env.DB.prepare("SELECT nome, lingua FROM utenti WHERE (tessera=? OR tessere_altre LIKE ?) AND ruolo!='admin' LIMIT 1").bind(tag, like).first()
    || await env.DB.prepare("SELECT nome, lingua FROM utenti WHERE tessera=? OR tessere_altre LIKE ? LIMIT 1").bind(tag, like).first();
}
// email and message to the card's user: credit used up (blocked), credit low, credit topped up
async function avvisaPrepagata(env, c, tipo, extra = {}) {
  const u = await utenteDiTessera(env, c.tag);
  if (!u || !EMAIL_OK.test(u.nome)) return;
  const p = parti(u.lingua, (l) => {
    const kwh = (wh) => numL(l, wh / 1000, 1), pr = soldiL(l, c.prezzo_cent / 100), res = soldiL(l, Math.max(0, c.residuo_cent) / 100);
    if (tipo === "esaurito") return { tit: tm(l, "Credito esaurito: tessera bloccata"), righe: [
      tm(l, "Il credito della tessera {tag} è esaurito: consumati {kwh} kWh per {costo} a {prezzo}/kWh.", { tag: c.tag, kwh: kwh(c.consumato_wh), costo: soldiL(l, c.consumato_cent / 100), prezzo: pr }),
      tm(l, extra.fermata ? "La tessera è stata bloccata e la ricarica in corso è stata fermata. Per ricaricare il credito contatta l'amministratore."
        : "La tessera è stata bloccata. Per ricaricare il credito contatta l'amministratore.")] };
    if (tipo === "basso") return { tit: tm(l, "Credito in esaurimento"), righe: [
      tm(l, "Sulla tessera {tag} restano {residuo}, circa {kwh} kWh a {prezzo}/kWh.", { tag: c.tag, residuo: res, kwh: kwh(c.residuo_wh), prezzo: pr }),
      tm(l, "Quando il credito arriva a zero la ricarica si ferma e la tessera viene bloccata. Per ricaricare il credito contatta l'amministratore.")] };
    return { tit: tm(l, "Credito ricaricato"), righe: [
      tm(l, "Sulla tessera {tag} sono stati aggiunti {aggiunto}: il credito disponibile è {residuo}, circa {kwh} kWh a {prezzo}/kWh.",
        { tag: c.tag, aggiunto: soldiL(l, (extra.aggiunto || 0) / 100), residuo: res, kwh: kwh(c.residuo_wh), prezzo: pr })]
      .concat(extra.sbloccata ? [tm(l, "La tessera è di nuovo attiva.")] : []) };
  });
  await inviaMail(env, u.nome, oggetto(p), mailRighe(p));
}
// recompute all prepaid cards (or one): cache for the OCPP server, block/unblock, notices. opz.aggiunto = credit just added to opz.tag
// from the cron: opz.lista, opz.sess and opz.st already read, opz.scritture = updates queued for the run's final save
async function controlloPrepagate(env, ora, opz = {}) {
  const lista = opz.lista || (await env.DB.prepare("SELECT * FROM prepagate" + (opz.tag ? " WHERE tag=?" : "")).bind(...(opz.tag ? [opz.tag] : [])).all()).results;
  if (!lista.length) return [];
  const st = opz.st !== undefined ? opz.st : await prepagateDO(env, Math.min(...lista.map((p) => p.dal)));
  const DO = env.COLONNINA.get(env.COLONNINA.idFromName("colonnina"));
  const out = await prepagateCalcola(env, lista, st, opz.sess);
  for (const c of out) {
    const stor = c.storico;
    let bloccata = c.bloccata, avvisata = c.avvisata, sbloccata = false;
    const stop = st && st.credito_stop && st.credito_stop.tag === c.tag && st.credito_stop.ts >= c.dal && !stor.some((s) => s.tipo === "stop" && s.ts === st.credito_stop.ts) ? st.credito_stop : null;
    if (stop) stor.push({ ts: stop.ts, tipo: "stop", v: stop.wh });
    if (c.residuo_cent <= 0 && !bloccata) {
      try { await bloccaTessera(env, c.tag, true); } catch (_) { /* stays in blocchi_pendenti */ }
      bloccata = 1; stor.push({ ts: ora, tipo: "blocco", v: c.residuo_cent });
      const ap = st && st.transazione_aperta;
      let fermata = !!stop;
      if (ap && ap.tag === c.tag) { try { await DO.fetch("https://do/comando", { method: "POST", body: JSON.stringify({ azione: "RemoteStopTransaction", payload: { transactionId: ap.id } }) }); fermata = true; } catch (_) { /* not connected */ } }
      await avvisaPrepagata(env, c, "esaurito", { fermata });
    } else if (c.residuo_cent > 0 && bloccata) {           // credit added: unblock
      try { await bloccaTessera(env, c.tag, false); } catch (_) { /* stays in blocchi_pendenti */ }
      bloccata = 0; avvisata = 0; sbloccata = true; stor.push({ ts: ora, tipo: "sblocco", v: c.residuo_cent });
    }
    if (opz.aggiunto && opz.tag === c.tag) await avvisaPrepagata(env, c, "ricaricato", { aggiunto: opz.aggiunto, sbloccata });
    else if (c.residuo_cent > 0 && c.residuo_cent <= c.soglia_cent && !avvisata && !bloccata) { await avvisaPrepagata(env, c, "basso"); avvisata = 1; stor.push({ ts: ora, tipo: "avviso", v: c.residuo_cent }); }
    const subito = bloccata !== c.bloccata || avvisata !== c.avvisata;   // block, unblock or notice: saved at once
    c.bloccata = bloccata; c.avvisata = avvisata; c.storico = stor.slice(-50);
    const agg = env.DB.prepare("UPDATE prepagate SET residuo_wh=?, residuo_cent=?, calcolato=?, aperta=?, bloccata=?, avvisata=?, storico=? WHERE tag=?")
      .bind(c.residuo_wh, c.residuo_cent, ora, c.aperta_tx ? JSON.stringify(c.aperta_tx) : null, bloccata, avvisata, JSON.stringify(c.storico), c.tag);
    if (opz.scritture && !subito) opz.scritture.push(agg);   // no block or notice: with the run's final save
    else await agg.run();
  }
  return out;
}

// ------------------------------------------------ tickets: user requests to the admin (card, data, deletion, charger, other)
// States, as in the Ticket section of Monitoring: aperto -> gestione -> closed (approvato, rifiutato, risolto, chiuso). "Open" = not closed.
const TIPI_TICKET = { funziona: "La mia tessera non funziona", tessera: "Tessera smarrita o danneggiata", dati: "Correzione dei dati", cancellazione: "Cancellazione dei dati / dell'utenza", colonnina: "Problema con la colonnina", altro: "Altro", nuova: "Richiesta nuova tessera" };
const PROBLEMI_COLONNINA = { non_parte: "La ricarica non parte", altro: "Altro problema" };   // "What is happening?" for charger problems
const TICKET_APERTI = ["aperto", "gestione"];
async function ticketLeggi(env, r) {
  const ex = await decifra(env, r.extra, r.utente + "|ticket_extra");
  let extra = null; try { extra = ex ? JSON.parse(ex) : null; } catch (_) { /* empty */ }
  let integr = []; try { const x = await decifra(env, r.integrazioni, r.utente + "|ticket_integr"); integr = x ? JSON.parse(x) : []; } catch (_) { /* empty */ }
  let risp = []; try { const x = await decifra(env, r.risposte, r.utente + "|ticket_risposte"); risp = x ? JSON.parse(x) : []; } catch (_) { /* empty */ }
  return { id: r.id, utente: r.utente, tipo: r.tipo, stato: r.stato, creato: r.creato, gestito: r.gestito, aggiornato: r.aggiornato || r.gestito || r.creato, extra, integrazioni: integr, risposte: risp,
    testo: await decifra(env, r.testo, r.utente + "|ticket_testo"), nota: await decifra(env, r.nota, r.utente + "|ticket_nota") };
}
// email to the person who opened a ticket, in their languages: righe(l) returns the lines in language l
async function avvisaUtenteTicket(env, t, titKey, vars, righe) {
  if (!EMAIL_OK.test(t.utente)) return;
  const p = parti(await linguaDi(env, t.utente), (l) => ({ tit: tm(l, titKey, vars), righe: righe(l) }));
  await inviaMail(env, t.utente, oggetto(p), mailRighe(p));
}
async function ticket(req, env, me, url, ctx) {
  await preparaTabelle(env);
  if (req.method === "GET") {
    // admin: ?stato=aperti (open and being handled) or all; open first, then being handled, then by last change
    const soloAperti = url.searchParams.get("stato") === "aperti";
    const righe = me.ruolo === "admin"
      ? (await env.DB.prepare(`SELECT * FROM ticket ${soloAperti ? "WHERE stato IN ('aperto','gestione')" : ""} ORDER BY (stato='aperto') DESC, (stato='gestione') DESC, COALESCE(aggiornato, gestito, creato) DESC, id DESC LIMIT 200`).all()).results
      : (await env.DB.prepare("SELECT * FROM ticket WHERE utente=? ORDER BY id DESC LIMIT 50").bind(me.nome).all()).results;
    const L = [];
    for (const r of righe) { const t = await ticketLeggi(env, r); if (me.ruolo !== "admin") delete t.nota; L.push(t); }   // the internal note is for the admin only
    if (me.ruolo === "admin") {                      // names, to recognise who writes
      const ana = {};
      for (const t of L) if (!ana[t.utente]) {
        const u = await env.DB.prepare("SELECT nome_proprio, cognome FROM utenti WHERE nome=?").bind(t.utente).first();
        ana[t.utente] = u ? (((await decifra(env, u.nome_proprio, t.utente + "|nome_proprio")) || "") + " " + ((await decifra(env, u.cognome, t.utente + "|cognome")) || "")).trim() : "";
      }
      for (const t of L) t.nome_utente = ana[t.utente];
    }
    return json(L);
  }
  if (req.method !== "POST") return json({ errore: "metodo non valido" }, 405);
  const b = await req.json();
  if (b.azione === "apri") {
    if (me.ruolo === "admin") return json({ errore: "L'admin gestisce i ticket, non li apre" }, 400);
    const tipo = String(b.tipo || "");
    if (!TIPI_TICKET[tipo]) return json({ errore: "Tipo di richiesta non valido" }, 400);
    const testo = String(b.testo || "").trim().slice(0, 1000);
    const aperti = (await env.DB.prepare("SELECT COUNT(*) n FROM ticket WHERE utente=? AND stato IN ('aperto','gestione')").bind(me.nome).first()).n;
    if (aperti >= 5) return json({ errore: "Hai già 5 richieste aperte: attendi che vengano gestite" }, 429);
    let extra = null;
    if (tipo === "tessera") {
      const tag = String(b.tessera || "").toUpperCase();
      if (!(me.tessere || []).includes(tag)) return json({ errore: "Scegli una delle tue tessere" }, 400);
      extra = { tessera: tag, motivo: b.motivo === "danneggiata" ? "danneggiata" : "smarrita" };
      extra.blocco = await bloccaTessera(env, tag, true);      // for safety the card is blocked at once; the admin can unblock it
    } else if (tipo === "funziona" || (tipo === "colonnina" && b.problema === "non_parte")) {   // automatic check of the card (when switched on)
      const tag = String(b.tessera || "").toUpperCase();
      if (!(me.tessere || []).includes(tag)) return json({ errore: "Scegli una delle tue tessere" }, 400);
      extra = { tessera: tag, ...(tipo === "colonnina" ? { problema: "non_parte" } : {}) };
    } else if (tipo === "colonnina") {
      if (!testo) return json({ errore: "Scrivi il messaggio" }, 400);
      extra = { problema: "altro" };
    } else if (tipo === "dati") {
      const nuovo = {}, nome = nomePulito(b.nome), cognome = nomePulito(b.cognome);
      const t1 = String(b.tel1 || "").replace(/\s/g, ""), t2 = String(b.tel2 || "").replace(/\s/g, "");
      if (nome) nuovo.nome = nome;
      if (cognome) nuovo.cognome = cognome;
      if (t1) { if (!TEL_OK.test(t1)) return json({ errore: "Numero di telefono non valido" }, 400); nuovo.tel1 = t1; }
      if (t2) { if (!TEL_OK.test(t2)) return json({ errore: "Secondo numero di telefono non valido" }, 400); nuovo.tel2 = t2; }
      if (!Object.keys(nuovo).length && !testo) return json({ errore: "Indica cosa vuoi correggere" }, 400);
      extra = nuovo;
    } else if (tipo === "nuova") {
      const gia = (await env.DB.prepare("SELECT COUNT(*) n FROM ticket WHERE utente=? AND tipo='nuova' AND stato IN ('aperto','gestione')").bind(me.nome).first()).n;
      if (gia) return json({ errore: "Hai già una richiesta di nuova tessera aperta: attendi che venga gestita" }, 400);
      const pg = await leggiMeta(env, "pagamento_tessera", {});
      const met = String(b.pagamento || "contanti");
      if (met !== "contanti" && !(["paypal", "satispay", "revolut"].includes(met) && pg[met])) return json({ errore: "Metodo di pagamento non disponibile" }, 400);
      extra = { pagamento: met };
    } else if (!testo) return json({ errore: "Scrivi il messaggio" }, 400);
    const adesso = new Date().toISOString();
    const r = await env.DB.prepare("INSERT INTO ticket (utente, tipo, testo, extra, stato, creato, aggiornato) VALUES (?,?,?,?,?,?,?)")
      .bind(me.nome, tipo, await cifra(env, testo || null, me.nome + "|ticket_testo"), await cifra(env, extra ? JSON.stringify(extra) : null, me.nome + "|ticket_extra"), "aperto", adesso, adesso).run();
    const id = r.meta.last_row_id;
    let righeNuova = [];
    if (tipo === "nuova") {      // the admin must be able to contact the user for delivery and payment
      const cfgReq = await leggiConfig(env);
      const uu = await env.DB.prepare("SELECT nome_proprio, cognome, tel1, tel2 FROM utenti WHERE nome=?").bind(me.nome).first();
      const g = async (c) => (uu ? (await decifra(env, uu[c], me.nome + "|" + c)) || "" : "");
      const t2 = await g("tel2");
      righeNuova = [`Nome: ${(await g("nome_proprio"))} ${(await g("cognome"))}`.trim(), `Telefono: ${await g("tel1")}${t2 ? " / " + t2 : ""}`, `Pagamento scelto dall'utente: ${{ paypal: "PayPal", satispay: "Satispay", revolut: "Revolut", contanti: "contanti alla consegna" }[(extra && extra.pagamento) || "contanti"]}`, "Richiesta di una nuova tessera" + (costoTessera(cfgReq) ? " (" + costoTessera(cfgReq) + ")" : "") + ": contattare l'utente per consegna e pagamento."];
    }
    const m = await leggiMalf(env);                           // the admin gets the email for every new request (as in Monitoring)
    if (m.a.length) await inviaMail(env, m.a, `Nuova richiesta #${id}: ${TIPI_TICKET[tipo]} - ${TITOLO}`,
      mailMalf(`Nuova richiesta #${id}: ${TIPI_TICKET[tipo]}`, [`Utente: ${me.nome}`, ...righeNuova,
        ...(tipo === "tessera" ? [`Tessera ${extra.motivo}: ${extra.tessera}`, extra.blocco === "ok" ? "La tessera è stata bloccata sulla colonnina." : "Blocco della tessera in attesa: la colonnina non ha risposto, riprovo ogni 5 minuti."]
          : extra && extra.tessera ? [`Tessera: ${extra.tessera}`, (await leggiRiavvio(env)).ticket ? "Il controllo automatico della tessera è partito: l'esito arriva nel ticket." : "Controllo automatico spento: la richiesta va gestita a mano."]
          : extra && extra.problema ? [`Che cosa succede: ${PROBLEMI_COLONNINA[extra.problema] || extra.problema}`] : []),
        ...(testo ? [`Messaggio: ${testo}`] : []), "Gestiscila dalla scheda Ticket del sito."]), m.cc);
    if (extra && extra.tessera && (tipo === "funziona" || tipo === "colonnina")) {   // automatic check now, then at every round of the 5-minute check
      const p = ticketAuto(env, id).catch(() => {});
      if (ctx) ctx.waitUntil(p); else await p;
    }
    return json({ ok: true, id });
  }
  if (b.azione === "integra") {                      // the user adds information to one of their tickets not yet closed
    const r = await env.DB.prepare("SELECT * FROM ticket WHERE id=? AND utente=?").bind(+b.id || 0, me.nome).first();
    if (!r) return json({ errore: "Ticket non trovato" }, 404);
    if (!TICKET_APERTI.includes(r.stato)) return json({ errore: "La richiesta è chiusa: aprine una nuova" }, 400);
    const testo = String(b.testo || "").trim().slice(0, 1000);
    if (!testo) return json({ errore: "Scrivi il messaggio" }, 400);
    const t = await ticketLeggi(env, r);
    if (t.integrazioni.length >= 10) return json({ errore: "Hai raggiunto il numero massimo di integrazioni" }, 400);
    t.integrazioni.push({ ts: new Date().toISOString(), testo });
    await env.DB.prepare("UPDATE ticket SET integrazioni=?, aggiornato=? WHERE id=?").bind(await cifra(env, JSON.stringify(t.integrazioni), me.nome + "|ticket_integr"), new Date().toISOString(), r.id).run();
    await notifica(env, `Ticket #${r.id} integrato`, `${me.nome}: ${TIPI_TICKET[r.tipo]}`);
    return json({ ok: true });
  }
  if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
  if (b.azione === "sblocca") {                      // manual unblock of a card blocked by a ticket (even one already handled)
    const r = await env.DB.prepare("SELECT * FROM ticket WHERE id=?").bind(+b.id || 0).first();
    if (!r) return json({ errore: "Ticket non trovato" }, 404);
    const t = await ticketLeggi(env, r);
    if (t.tipo !== "tessera" || !t.extra || !t.extra.tessera) return json({ errore: "Questo ticket non riguarda una tessera" }, 400);
    const sb = await bloccaTessera(env, t.extra.tessera, false);
    await env.DB.prepare("UPDATE ticket SET extra=? WHERE id=?").bind(await cifra(env, JSON.stringify({ ...t.extra, blocco: "sbloccata" }), t.utente + "|ticket_extra"), r.id).run();
    if (EMAIL_OK.test(t.utente)) {
      const att = sb === "in attesa", tg = t.extra.tessera, lin = lingueMessaggio(await linguaDi(env, t.utente));
      const frase = (l, k, k2) => tm(l, k, { tag: tg }) + (att ? " " + tm(l, k2) : "");
      await inviaMail(env, t.utente, `${lin.map((l) => tm(l, "Tessera {tag} riattivata", { tag: tg })).join(" / ")} - ${TITOLO}`,
        mailHtml(lin, (l) => testata(l) + `<p>${esc(frase(l, "La tessera {tag} è stata riattivata a seguito della tua comunicazione di ritrovamento.", "La riattivazione sulla colonnina sarà completata entro pochi minuti."))}</p>`));
    }
    return json({ ok: true, applicato: sb === "in attesa" ? "Sblocco in attesa: la colonnina non risponde, riprovo ogni 5 minuti." : "Tessera sbloccata." });
  }
  if (b.azione === "rispondi" || b.azione === "nota" || b.azione === "riapri" || b.azione === "gestione") {
    const r = await env.DB.prepare("SELECT * FROM ticket WHERE id=?").bind(+b.id || 0).first();
    if (!r) return json({ errore: "Ticket non trovato" }, 404);
    if (r.utente === "(utenza cancellata)") return json({ errore: "Utenza cancellata: il ticket non si può più gestire" }, 400);
    const t = await ticketLeggi(env, r), vars = { id: r.id };
    const tipoL = (l) => tm(l, TIPI_TICKET[t.tipo] || t.tipo);
    if (b.azione === "rispondi") {                   // reply to the user: stays in the ticket and goes out by email; the state does not change
      const testo = String(b.testo || "").trim().slice(0, 1000);
      if (!testo) return json({ errore: "Scrivi la risposta" }, 400);
      if (t.risposte.length >= 20) return json({ errore: "Troppe risposte su questo ticket" }, 400);
      t.risposte.push({ ts: new Date().toISOString(), chi: String(b.chi || me.nome).slice(0, 80), testo });
      await env.DB.prepare("UPDATE ticket SET risposte=?, aggiornato=? WHERE id=?").bind(await cifra(env, JSON.stringify(t.risposte), t.utente + "|ticket_risposte"), new Date().toISOString(), r.id).run();
      await avvisaUtenteTicket(env, t, "Risposta alla richiesta n. {id}", vars, (l) => [tm(l, "Risposta dell'Amministratore alla tua richiesta n. {id} ({tipo}):", { id: r.id, tipo: tipoL(l) }), testo, tm(l, "Puoi rispondere dalla sezione Assistenza del sito.")]);
      return json({ ok: true });
    }
    if (b.azione === "nota") {                       // internal note: only the admin sees it
      const nota = String(b.nota ?? b.testo ?? "").trim().slice(0, 2000);
      await env.DB.prepare("UPDATE ticket SET nota=? WHERE id=?").bind(await cifra(env, nota || null, t.utente + "|ticket_nota"), r.id).run();
      return json({ ok: true });
    }
    if (b.azione === "gestione") {                   // taken in charge: the user is told by email (as in Monitoring)
      if (r.stato !== "aperto") return json({ errore: r.stato === "gestione" ? "Richiesta già in gestione" : "La richiesta è chiusa: riaprila prima" }, 400);
      await env.DB.prepare("UPDATE ticket SET stato='gestione', aggiornato=? WHERE id=?").bind(new Date().toISOString(), r.id).run();
      await avvisaUtenteTicket(env, t, "Richiesta n. {id} in gestione", vars, (l) => [tm(l, "La tua richiesta n. {id} ({tipo}) è stata presa in carico: ti scriveremo quando sarà risolta.", { id: r.id, tipo: tipoL(l) })]);
      return json({ ok: true });
    }
    if (TICKET_APERTI.includes(r.stato)) return json({ errore: "Ticket già aperto" }, 400);
    await env.DB.prepare("UPDATE ticket SET stato='aperto', gestito=NULL, aggiornato=? WHERE id=?").bind(new Date().toISOString(), r.id).run();
    await avvisaUtenteTicket(env, t, "Richiesta n. {id} riaperta", vars, (l) => [tm(l, "La tua richiesta n. {id} ({tipo}) è stata riaperta dall'Amministratore: puoi aggiungere informazioni dalla sezione Assistenza.", { id: r.id, tipo: tipoL(l) })]);
    return json({ ok: true });
  }
  if (b.azione === "gestisci") {
    const r = await env.DB.prepare("SELECT * FROM ticket WHERE id=?").bind(+b.id || 0).first();
    if (!r) return json({ errore: "Ticket non trovato" }, 404);
    if (!TICKET_APERTI.includes(r.stato)) return json({ errore: "Ticket già gestito" }, 400);
    const t = await ticketLeggi(env, r);
    const esito = { approva: "approvato", rifiuta: "rifiutato", chiudi: "chiuso", ritrovata: "chiuso", risolta: "risolto" }[b.esito];
    if (!esito) return json({ errore: "Esito non valido" }, 400);
    if (esito === "approvato" && !["tessera", "dati", "cancellazione", "nuova"].includes(t.tipo)) return json({ errore: "Questo tipo di richiesta si chiude, non si approva" }, 400);
    // message to the user: goes into the outcome email and stays in the ticket history (the internal note is not touched)
    const nota = String(b.messaggio ?? b.nota ?? "").trim().slice(0, 1000);
    if (esito === "risolto" && !nota) return json({ errore: "Scrivi il messaggio per chi ha aperto la richiesta" }, 400);
    let applicato = "";
    const det = [];                                   // outcome details for the email to the user: functions of the language
    const u = await env.DB.prepare("SELECT nome, ruolo, tessera, tessere_altre, lingua FROM utenti WHERE nome=?").bind(t.utente).first();
    if (esito === "approvato") {
      if (!u) return json({ errore: "L'utente non esiste più" }, 404);
      if (u.ruolo === "admin") return json({ errore: "Non applicabile all'admin" }, 400);
      if (t.tipo === "tessera") {
        const vecchia = t.extra && t.extra.tessera, tutte = tessereDi(u).filter((x) => x !== vecchia);
        const nuova = String(b.nuova || "").toUpperCase();
        if (nuova) {
          const ok = await env.DB.prepare("SELECT tag FROM tessere WHERE tag=?").bind(nuova).first();
          if (!ok) return json({ errore: "Tessera non trovata: scarica prima dalla colonnina" }, 400);
          if (!tutte.includes(nuova)) tutte.push(nuova);
        }
        await env.DB.prepare("UPDATE utenti SET tessera=?, tessere_altre=? WHERE nome=?")
          .bind(tutte[0] || null, tutte.length > 1 ? JSON.stringify(tutte.slice(1)) : null, u.nome).run();
        applicato = `Tessera ${vecchia} scollegata` + (nuova ? `, abbinata ${nuova}` : "") + ".";
        det.push((l) => tm(l, nuova ? "La tessera {vecchia} è stata bloccata e sostituita con la nuova tessera {nuova}, già utilizzabile." : "La tessera {vecchia} è stata bloccata e scollegata dal tuo account.", { vecchia, nuova }));
      } else if (t.tipo === "nuova") {
        const nuova = String(b.nuova || "").toUpperCase();
        if (!nuova) return json({ errore: "Scegli la tessera da assegnare" }, 400);
        const ok = await env.DB.prepare("SELECT tag FROM tessere WHERE tag=?").bind(nuova).first();
        if (!ok) return json({ errore: "Tessera non trovata: scarica prima dalla colonnina" }, 400);
        const altro = await env.DB.prepare("SELECT nome FROM utenti WHERE nome<>? AND (tessera=? OR tessere_altre LIKE ?)").bind(u.nome, nuova, `%"${nuova}"%`).first();
        if (altro) return json({ errore: "Tessera già assegnata a un altro utente" }, 400);
        const tutte = tessereDi(u);
        if (!tutte.includes(nuova)) tutte.push(nuova);
        await env.DB.prepare("UPDATE utenti SET tessera=?, tessere_altre=? WHERE nome=?")
          .bind(tutte[0] || null, tutte.length > 1 ? JSON.stringify(tutte.slice(1)) : null, u.nome).run();
        applicato = `Tessera ${nuova} abbinata.`;
        det.push((l) => tm(l, "La tessera {tag} è stata abbinata al tuo account ed è già utilizzabile.", { tag: nuova }));
      } else if (t.tipo === "dati") {
        const x = t.extra || {}, set = {};
        if (x.nome) set.nome_proprio = x.nome;
        if (x.cognome) set.cognome = x.cognome;
        if (x.tel1) set.tel1 = x.tel1;
        if (x.tel2) set.tel2 = x.tel2;
        const campi = Object.keys(set);
        if (campi.length) {
          const vals = []; for (const c of campi) vals.push(await cifra(env, set[c], u.nome + "|" + c));
          await env.DB.prepare(`UPDATE utenti SET ${campi.map((c) => c + "=?").join(", ")} WHERE nome=?`).bind(...vals, u.nome).run();
        }
        applicato = campi.length ? "Dati aggiornati." : "Nessun dato da aggiornare: la richiesta era solo testuale.";
        if (campi.length) {
          const et = { nome_proprio: "nome", cognome: "cognome", tel1: "telefono", tel2: "secondo telefono" };
          det.push((l) => tm(l, "Abbiamo aggiornato i tuoi dati: {campi}.", { campi: campi.map((c) => tm(l, et[c])).join(", ") }));
        }
      }
    }
    let extraNuovo = null;
    if (t.tipo === "tessera" && t.extra && t.extra.tessera && (esito === "rifiutato" || b.esito === "ritrovata")) {   // request rejected or card found: unblock
      const sb = await bloccaTessera(env, t.extra.tessera, false);
      extraNuovo = await cifra(env, JSON.stringify({ ...t.extra, blocco: "sbloccata" }), t.utente + "|ticket_extra");
      applicato = sb === "in attesa" ? `Tessera ${t.extra.tessera}: sblocco in attesa (colonnina non raggiungibile).` : `Tessera ${t.extra.tessera} sbloccata.`;
      const att = sb === "in attesa", tg = t.extra.tessera;
      const k = b.esito === "ritrovata" ? "La tessera {tag} è stata riattivata a seguito della tua comunicazione di ritrovamento." : "La tessera {tag} è stata riattivata: la richiesta di blocco non è stata accolta.";
      det.push((l) => tm(l, k, { tag: tg }) + (att ? " " + tm(l, "La riattivazione sulla colonnina sarà completata entro pochi minuti.") : ""));
    }
    const intest = { approvato: "approvata", rifiutato: "rifiutata", chiuso: "chiusa", risolto: "risolta" }[esito];
    if (EMAIL_OK.test(t.utente)) {      // the user gets the outcome (before the account is possibly deleted)
      const p = parti(u && u.lingua, (l) => ({ tit: tm(l, "Richiesta n. {id} " + intest, { id: r.id }), righe: [
        tm(l, "La tua richiesta n. {id} ({tipo}) è stata " + intest + ".", { id: r.id, tipo: tm(l, TIPI_TICKET[t.tipo] || t.tipo) }),
        ...(t.tipo === "cancellazione" && esito === "approvato" ? [tm(l, "L'utenza e i dati personali associati sono stati cancellati.")] : []),
        ...det.map((f) => f(l)), ...(nota ? [tm(l, "Messaggio dell'Amministratore: {nota}", { nota })] : [])] }));
      await inviaMail(env, t.utente, oggetto(p), mailHtml(p.map((x) => x.l), (l) => testata(l) + `<p>${p.find((x) => x.l === l).righe.map(esc).join("<br>")}</p>`));
    }
    if (esito === "approvato" && t.tipo === "cancellazione") {
      await env.DB.prepare("DELETE FROM utenti WHERE nome=?").bind(t.utente).run();
      await env.DB.prepare("DELETE FROM ticket WHERE utente=? AND id<>?").bind(t.utente, r.id).run();
      await env.DB.prepare("UPDATE ticket SET utente='(utenza cancellata)', testo=NULL, extra=NULL, nota=NULL, integrazioni=NULL, risposte=NULL, stato=?, gestito=? WHERE id=?").bind(esito, new Date().toISOString(), r.id).run();
      return json({ ok: true, applicato: "Utenza e dati cancellati." });
    }
    const adesso = new Date().toISOString();
    let rispNuove = null;                                      // the closing message stays in the history, like a reply
    if (nota) { t.risposte.push({ ts: adesso, chi: String(b.chi || me.nome).slice(0, 80), testo: nota, esito }); rispNuove = await cifra(env, JSON.stringify(t.risposte), t.utente + "|ticket_risposte"); }
    await env.DB.prepare("UPDATE ticket SET stato=?, gestito=?, aggiornato=?, risposte=COALESCE(?, risposte), extra=COALESCE(?, extra) WHERE id=?")
      .bind(esito, adesso, adesso, rispNuove, extraNuovo, r.id).run();
    return json({ ok: true, applicato });
  }
  return json({ errore: "azione non valida" }, 400);
}

// ---------------------------------------------------- automatic check of the tickets "My card does not work" / "The charge does not start"
// Switched on from Settings (Automatic restart box, off by default). Phases, saved in the ticket (extra.auto):
//  nuovo        -> checks the card in the site's lists: expired, deactivated, blocked for a lost report or prepaid with no credit = to the
//                  Administrator with an answer that explains why, never reactivated; active but missing on the charger -> puts it back (only
//                  with the socket free) -> verifica; everything in order -> riavvio
//  riavvio      -> restart only with the socket free, at most one an hour and the daily restarts of the automatic restart; after 3 hours to the Administrator
//  dopo_riavvio -> once the charger has restarted (or after 15 minutes) compares its list with the site's one and puts back the active cards missing -> verifica
//  verifica     -> the first charge started with that card closes the ticket as solved; after 24 hours without charges it stays with the Administrator
// Every step goes into the internal note; the user gets replies in the ticket history and by email.
const occupataLive = (live) => !!(live && (live.transazione_aperta || Object.values(live.prese || {}).some((p) => /Charging|Suspended|Preparing|Finishing/.test(p.status))));
async function presaLibera(env, live) {
  if (occupataLive(live)) return false;
  try {
    const c = await colonninaConfig(env);
    if (!c.status_path) return !!(live && live.connessa);
    const ev = JSON.parse(await conTimeout(urlCompleto(c, c.status_path), c, 15000));
    return !(ev[0] && ev[0].stat && ev[0].stat.state !== 1);
  } catch (_) { return !!(live && live.connessa); }               // silent panel: the OCPP state counts
}
// puts back on the charger the given cards (active ones only, with the site's name); returns the cards put back
async function rimettiTessere(env, tags) {
  const nomi = await nomiDb(env), sito = (await leggiMeta(env, "rfid_stato", [])) || [];
  const prima = riempiNomi(await rfidDallaColonnina(env), nomi), dopo = prima.map((x) => ({ ...x })), fatte = [];
  for (const tag of tags) {
    const s = sito.find((x) => x.id === tag);
    if (!dopo.some((x) => x.id === tag)) { dopo.push({ id: tag, scad: s ? s.scad || "" : "", nome: rfidNome(nomi.get(tag) || tag).slice(0, RFID_NOME_MAX), stato: "0" }); fatte.push(tag); }   // only missing ones: the state of those present is never changed
  }
  if (fatte.length) await rfidScrivi(env, prima, dopo);
  return fatte;
}
async function riavviaPerTicket(env, live, id) {
  const cfg = await leggiRiavvio(env), st = await leggiMeta(env, "riavvio_auto_stato", { tentativi: [] }), ora = Date.now();
  st.tentativi = (st.tentativi || []).filter((t) => t > ora - 86400e3);
  if (st.tentativi.length && ora - st.tentativi[st.tentativi.length - 1] < 3600e3) return "attesa: un riavvio nell'ultima ora";
  if (st.tentativi.length >= cfg.max) return "attesa: raggiunti " + cfg.max + " riavvii in 24 ore";
  if (!(await presaLibera(env, live))) return "attesa: presa occupata";
  st.tentativi.push(ora);
  let esito;
  try {
    if (live && live.connessa) {                                  // connected: OCPP Reset (soft)
      const r = await (await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/comando", { method: "POST", body: JSON.stringify({ azione: "Reset", payload: { type: "Soft" } }) })).json();
      esito = r && !r.errore ? "riavvio OCPP inviato" : "riavvio OCPP non riuscito (" + ((r && r.errore) || "nessuna risposta") + ")";
    } else {                                                      // disconnected: from the panel, like the automatic restart
      const c = await colonninaConfig(env), ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
      try { const r = await fetch(urlCompleto(c, "/reset/sys"), { method: "POST", headers: { ...intestazioni(c), "content-type": "application/json" }, body: JSON.stringify({ timeout: 1000, type: "hard" }), signal: ctl.signal }); esito = r.ok ? "riavvio inviato dal pannello" : "il pannello ha risposto HTTP " + r.status; }
      finally { clearTimeout(t); }
    }
  } catch (e) { esito = "riavvio non riuscito (" + msgErrore(e) + ")"; }
  st.ultimo = { ts: ora, esito: "ticket R-" + id + ": " + esito };
  await salvaMeta(env, "riavvio_auto_stato", st);
  await notifica(env, "Riavvio della colonnina per un ticket", "Ticket R-" + id + ": " + esito, ora);
  try { await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/log", { method: "POST", body: JSON.stringify({ testo: "Riavvio per il ticket R-" + id + ": " + esito }) }); } catch (_) { /* optional */ }
  return esito;
}
const SQL_TICKET_AUTO = "SELECT * FROM ticket WHERE stato IN ('aperto','gestione') AND tipo IN ('funziona','colonnina') ORDER BY id LIMIT 20";
// pre (from the cron): cfg = restart settings already read, righe = tickets already read with SQL_TICKET_AUTO
async function ticketAutoTutti(env, live, pre = {}) {
  const cfg = await leggiRiavvio(env, pre.cfg);
  if (!cfg.ticket) return;
  const r = pre.righe || (await env.DB.prepare(SQL_TICKET_AUTO).all()).results;
  for (const x of r) { try { await ticketAuto(env, x.id, live, { cfg, riga: x }); } catch (_) { /* retry at the next round */ } }
}
async function ticketAuto(env, id, live, pre = {}) {
  if (!(await leggiRiavvio(env, pre.cfg)).ticket) return;
  const r = pre.riga || await env.DB.prepare("SELECT * FROM ticket WHERE id=?").bind(id).first();
  if (!r || !TICKET_APERTI.includes(r.stato)) return;
  if (pre.riga) {                                           // from the cron: first the details only, so tickets already handled are not fully decrypted at every run
    let ex = null; try { const v = await decifra(env, r.extra, r.utente + "|ticket_extra"); ex = v ? JSON.parse(v) : null; } catch (_) { /* empty */ }
    const f = ex && ex.auto && ex.auto.fase;
    if (!ex || !ex.tessera || f === "fatto" || f === "admin") return;
  }
  const t = await ticketLeggi(env, r), x = t.extra || {}, tag = x.tessera;
  if (!tag) return;
  const a = x.auto || { fase: "nuovo", da: Date.now(), passi: [] };
  if (a.fase === "fatto" || a.fase === "admin") return;
  const ora = Date.now(), prima = JSON.stringify(a), l0 = lingueMessaggio(await linguaDi(env, t.utente))[0];
  if (!live) live = await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/stato?leggero=1").then((q) => q.json()).catch(() => null);
  let stato = r.stato === "aperto" ? "gestione" : r.stato, risposte = null;
  const passo = (s) => { if (a.passi[a.passi.length - 1] !== s) a.passi.push(s); a.passi = a.passi.slice(-20); };
  // reply in the ticket (in the person's first language) and by email (in all their languages)
  const rispondi = async (k, v = {}) => {
    const vv = { tag, ...v };
    t.risposte.push({ ts: new Date(ora).toISOString(), chi: "Controllo automatico", testo: tm(l0, k, vv) });
    risposte = t.risposte;
    await avvisaUtenteTicket(env, t, "Richiesta n. {id}: controllo della tessera", { id: r.id }, (l) => [tm(l, k, vv), tm(l, "Se hai ancora problemi, rispondi dalla sezione Assistenza.")]);
  };
  const admin = async (motivo, k, v) => {
    a.fase = "admin"; passo("All'Amministratore: " + motivo);
    if (k) await rispondi(k, v);
    await notifica(env, `Ticket R-${r.id}: serve l'Amministratore`, `${TIPI_TICKET[t.tipo]}, tessera ${tag}: ${motivo}`);
  };
  // card deactivated or expired: a consistent answer, never reactivated (the Administrator decides)
  const scaduta = async (scad) => {
    const d = scad && Date.parse(scad) ? dataOra(Date.parse(scad), l0).split(",")[0] : "";
    await admin("tessera scaduta" + (d ? " il " + d : ""), d ? "La tua tessera {tag} è scaduta il {data}: per questo la colonnina non la accetta, e non la riattiviamo in automatico. Se ti serve ancora, scrivilo qui: l'Amministratore ti risponde."
      : "La tua tessera {tag} è scaduta: per questo la colonnina non la accetta, e non la riattiviamo in automatico. Se ti serve ancora, scrivilo qui: l'Amministratore ti risponde.", { data: d });
  };
  const disattivata = (motivo) => admin(motivo, "La tua tessera {tag} risulta disattivata: per questo la colonnina non la accetta, e non la riattiviamo in automatico. Se pensi che sia un errore, scrivilo qui: l'Amministratore ti risponde.");
  if (a.fase === "nuovo" && ora - a.da > 3 * 3600e3) await admin("controllo non completato in 3 ore (pannello della colonnina non raggiungibile o presa sempre occupata)",
    "Non siamo riusciti a controllare la tua tessera {tag} sulla colonnina: l'Amministratore controlla e ti risponde.");
  if (a.fase === "nuovo") {
    const sito = (await leggiMeta(env, "rfid_stato", [])) || [], e = sito.find((y) => y.id === tag);
    const reg = (await leggiMeta(env, "tessere_bloccate", [])) || [];
    const pre = await env.DB.prepare("SELECT residuo_wh, bloccata FROM prepagate WHERE tag=?").bind(tag).first().catch(() => null);
    const aperto = await env.DB.prepare("SELECT 1 FROM tessere_nomi WHERE tag=? AND al IS NULL").bind(tag).first();
    if (reg.some((y) => y.tag === tag)) await admin("tessera bloccata per una segnalazione di smarrimento o danno", "La tessera {tag} risulta bloccata per una segnalazione di smarrimento o danno: l'Amministratore controlla e ti risponde.");
    else if (pre && (pre.bloccata || pre.residuo_wh <= 0)) await admin("prepagata senza credito", "La tessera {tag} è una prepagata e il credito è finito: per ricaricarlo contatta l'Amministratore.");
    else if (e && (e.stato === "2" || (e.scad && Date.parse(e.scad) <= ora))) await scaduta(e.scad);
    else if (e && e.stato !== "0") await disattivata("tessera bloccata o non valida nell'elenco");
    else if (!e && !aperto) await disattivata("tessera tolta dall'elenco e periodo di assegnazione chiuso");
    else {
      let lista = null;
      try { lista = await rfidDallaColonnina(env); } catch (_) { passo("Pannello della colonnina non raggiungibile: riprovo al prossimo controllo"); }
      const c = lista && lista.find((y) => y.id === tag);
      if (c && (c.stato === "2" || (c.scad && Date.parse(c.scad) <= ora))) await scaduta(c.scad);
      else if (c && c.stato !== "0") await disattivata("tessera bloccata o non valida sulla colonnina");
      else if (lista) {
        if (!e || !c) {                                            // active but missing in the site's list or on the charger: put it back
          if (!(await presaLibera(env, live))) passo("Tessera da rimettere sulla colonnina: aspetto la presa libera");
          else {
            const fatte = await rimettiTessere(env, [tag]);
            if (!e && !fatte.length) await rfidCache(env, [...lista, { id: tag, scad: "", stato: "0" }]);   // it was on the charger, missing only in the site's list
            passo("Tessera " + tag + " rimessa: " + (!c ? "mancava sulla colonnina" : "mancava nell'elenco del sito"));
            a.fase = "verifica"; a.fix = ora;
            await rispondi("Abbiamo trovato la tua tessera {tag} fuori dalla lista della colonnina e l'abbiamo rimessa. Riprova a caricare tra qualche minuto: quando la ricarica parte, la richiesta si chiude da sola.");
          }
        } else { a.fase = "riavvio"; passo("Tessera " + tag + " presente e attiva negli elenchi: serve un riavvio della colonnina"); }
      }
    }
  }
  if (a.fase === "riavvio") {
    const esito = await riavviaPerTicket(env, live, r.id);
    if (/^attesa/.test(esito)) {
      passo("Riavvio rimandato (" + esito.replace(/^attesa: /, "") + ")");
      if (ora - a.da > 3 * 3600e3) await admin("riavvio non possibile entro 3 ore (" + esito.replace(/^attesa: /, "") + ")", "La tua tessera {tag} risulta in regola, ma non siamo riusciti a riavviare la colonnina: l'Amministratore controlla e ti risponde.");
    } else {
      passo("Riavvio: " + esito); a.fase = "dopo_riavvio"; a.riavvio = ora;
      await rispondi("La tua tessera {tag} risulta in regola: stiamo riavviando la colonnina per ricaricare la lista delle tessere. Riprova a caricare tra 10 minuti: quando la ricarica parte, la richiesta si chiude da sola.");
    }
  } else if (a.fase === "dopo_riavvio") {
    const boot = live && live.boot && Date.parse(live.boot.ts);
    if ((boot && boot > a.riavvio && live.connessa) || ora - a.riavvio > 15 * 60e3) {
      let lista = null;
      try { lista = await rfidDallaColonnina(env); } catch (_) { passo("Dopo il riavvio il pannello non risponde: riprovo al prossimo controllo"); }
      if (lista) {
        const sito = (await leggiMeta(env, "rfid_stato", [])) || [];
        // only the site's active cards completely missing on the charger: deactivated or expired ones are not touched
        const mancanti = sito.filter((y) => y.stato === "0" && !(y.scad && Date.parse(y.scad) <= ora) && !lista.some((c) => c.id === y.id)).map((y) => y.id);
        let fatte = [];
        if (mancanti.length && (await presaLibera(env, live))) fatte = await rimettiTessere(env, mancanti);
        passo("Confronto dopo il riavvio: " + (mancanti.length ? "da rimettere " + mancanti.join(", ") + (fatte.length ? ", rimesse " + fatte.join(", ") : ", presa occupata: le rimette il controllo delle tessere") : "lista uguale all'elenco del sito"));
        a.fase = "verifica"; a.fix = ora;
      }
    }
  } else if (a.fase === "verifica") {
    const u = live && live.ultima_tx;
    const rifiutata = (z) => (live.rifiuti || []).some((q) => q.tag === tag && Math.abs(q.ts - z.inizio) < 120000);
    if (u && u.tag === tag && u.inizio > a.fix && !rifiutata(u)) {
      a.fase = "fatto"; passo("Ricarica partita con la tessera " + tag + ": ticket risolto");
      const k = "La ricarica con la tessera {tag} è partita: chiudiamo la richiesta. Se hai ancora problemi, aprine una nuova.";
      t.risposte.push({ ts: new Date(ora).toISOString(), chi: "Controllo automatico", testo: tm(l0, k, { tag }), esito: "risolto" }); risposte = t.risposte; stato = "risolto";
      await avvisaUtenteTicket(env, t, "Richiesta n. {id} risolta", { id: r.id }, (l) => [tm(l, "La tua richiesta n. {id} ({tipo}) è stata risolta.", { id: r.id, tipo: tm(l, TIPI_TICKET[t.tipo]) }), tm(l, k, { tag })]);
    } else if (ora - a.fix > 86400e3) await admin("nessuna ricarica con la tessera nelle 24 ore dopo l'intervento");
  }
  if (!x.auto && !risposte) await rispondi("Stiamo controllando la tua tessera {tag} sulla colonnina: ti scriviamo appena abbiamo l'esito.");
  if (JSON.stringify(a) === prima && stato === r.stato && !risposte) return;
  const nota = (t.nota ? t.nota.split("\n").filter((l) => !l.startsWith("Controllo automatico")).join("\n") + "\n" : "") + "Controllo automatico: " + a.passi.join(" | ");
  const adesso = new Date(ora).toISOString();
  await env.DB.prepare("UPDATE ticket SET stato=?, extra=?, nota=?, aggiornato=?, risposte=COALESCE(?, risposte), gestito=CASE WHEN ?='risolto' THEN ? ELSE gestito END WHERE id=?")
    .bind(stato, await cifra(env, JSON.stringify({ ...x, auto: a }), t.utente + "|ticket_extra"), await cifra(env, nota.trim().slice(0, 2000), t.utente + "|ticket_nota"),
      adesso, risposte ? await cifra(env, JSON.stringify(risposte), t.utente + "|ticket_risposte") : null, stato, adesso, r.id).run();
}

// ---------------------------------------------------- encryption of personal data (AES-256-GCM)
// The key is the DATA_KEY secret (32 bytes in base64). Every encrypted value is "enc1:<iv>:<ciphertext>" and is valid only for that row and field
// (authenticated context = email + field name). Without the key data stays in clear (and the site says so); without the key encrypted data cannot be read.
let chiaveDati = null;
async function chiaveAes(env) {
  if (!env.DATA_KEY) return null;
  if (chiaveDati) return chiaveDati;
  try {
    const raw = Uint8Array.from(atob(String(env.DATA_KEY).trim()), (c) => c.charCodeAt(0));
    if (raw.length !== 32) return null;
    chiaveDati = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  } catch (_) { return null; }
  return chiaveDati;
}
const b64u8 = (u8) => { let t = ""; for (const x of u8) t += String.fromCharCode(x); return btoa(t); };
const u8b64 = (t) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
async function cifra(env, valore, ctx) {
  if (valore === null || valore === undefined || valore === "") return valore;
  const k = await chiaveAes(env);
  if (!k) return valore;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc(ctx) }, k, enc(String(valore))));
  return "enc1:" + b64u8(iv) + ":" + b64u8(ct);
}
async function decifra(env, valore, ctx) {
  if (typeof valore !== "string" || !valore.startsWith("enc1:")) return valore;      // in clear (old data or encryption not active)
  const k = await chiaveAes(env);
  if (!k) return "[cifrato: manca la chiave]";
  try {
    const [, iv, ct] = valore.split(":");
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: u8b64(iv), additionalData: enc(ctx) }, k, u8b64(ct)));
  } catch (_) { return "[illeggibile]"; }
}
const CAMPI_CIFRATI = ["nome_proprio", "cognome", "tel1", "tel2", "consensi"];
// encrypts data already present in clear (once, harmless to repeat); returns how many users were updated
async function migraCifratura(env) {
  if (!(await chiaveAes(env))) return 0;
  await preparaTabelle(env);
  // only the rows with at least one field still in clear text: usually none, so the check does not read everyone's data again
  const inChiaro = CAMPI_CIFRATI.map((c) => `(${c} IS NOT NULL AND ${c} <> '' AND ${c} NOT LIKE 'enc1:%')`).join(" OR ");
  const righe = (await env.DB.prepare(`SELECT nome, nome_proprio, cognome, tel1, tel2, consensi FROM utenti WHERE (registrato_il IS NOT NULL OR profilo_il IS NOT NULL) AND (${inChiaro})`).all()).results;
  let n = 0;
  for (const r of righe) {
    const nuovi = {};
    for (const c of CAMPI_CIFRATI) if (r[c] && !String(r[c]).startsWith("enc1:")) nuovi[c] = await cifra(env, r[c], r.nome + "|" + c);
    const campi = Object.keys(nuovi);
    if (!campi.length) continue;
    await env.DB.prepare(`UPDATE utenti SET ${campi.map((c) => c + "=?").join(", ")} WHERE nome=?`).bind(...campi.map((c) => nuovi[c]), r.nome).run();
    n++;
  }
  return n;
}
async function statoCifratura(env) {
  await preparaTabelle(env);
  const righe = (await env.DB.prepare("SELECT nome_proprio, cognome, tel1, tel2, consensi FROM utenti WHERE registrato_il IS NOT NULL OR profilo_il IS NOT NULL").all()).results;
  let cifrati = 0, chiaro = 0;
  for (const r of righe) for (const c of CAMPI_CIFRATI) if (r[c]) (String(r[c]).startsWith("enc1:") ? cifrati++ : chiaro++);
  return { attiva: !!(await chiaveAes(env)), cifrati, chiaro, utenti: righe.length, turnstile: turnstileAttivo(env) };
}

// ---------------------------------------------------- user self-registration
// Rules and privacy notice: written by whoever installs the site (Settings -> Legal texts), in Italian and English,
// with an "edition" (e.g. the date) saved in the consents. Without texts registration still works but the page says so.
const TESTI_VUOTI = { reg_it: "", reg_en: "", priv_it: "", priv_en: "", edizione: "" };
async function leggiTesti(env) { return { ...TESTI_VUOTI, ...(await leggiMeta(env, "testi_legali", {})) }; }
const PW_FORTE = (p) => p.length >= 12 && p.length <= 128 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /[0-9]/.test(p) && /[^A-Za-z0-9\s]/.test(p);
const TEL_OK = /^\+[1-9][0-9]{7,14}$/;
const nomePulito = (t) => String(t || "").replace(/\s+/g, " ").trim().slice(0, 60);

// "Your access is active" email: sent when a self-registered user has confirmed the email and has a card linked.
// Whoever has not chosen a password yet gets a new link (72 hours, single use), as in Monitoring; if a link is still valid
// (the person is choosing the password right now) it is not replaced and the email points to "Forgot your password?".
// senzaLink: the email goes out while the person is on the password page (email confirmed with the card already linked).
async function mailAttivazione(env, email, nomeP, tess, origin, senzaLink) {
  const t = await env.DB.prepare("SELECT nome FROM tessere WHERE tag=?").bind(tess).first();
  const dett = `${tess}${t && t.nome ? " (" + t.nome + ")" : ""}`, lin = lingueMessaggio(await linguaDi(env, email));
  const u = await env.DB.prepare("SELECT pw_scegliere, invito_exp FROM utenti WHERE nome=?").bind(email).first();
  let link = null, vivo = false;
  if (u && u.pw_scegliere && !senzaLink && u.invito_exp > Date.now() / 1000) vivo = true;
  else if (u && u.pw_scegliere && !senzaLink) {
    const tok = hex(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.prepare("UPDATE utenti SET invito_hash=?, invito_exp=? WHERE nome=?").bind(await sha256(tok), Math.floor(Date.now() / 1000) + DURATA_INVITO, email).run();
    link = `${origin}/?recupero=${tok}&e=${encodeURIComponent(email)}&prima=1`;
  }
  const bott = (href, t) => `<p><a href="${href}" style="display:inline-block;background:#0b6bcb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">${esc(t)}</a></p>`;
  return await inviaMail(env, email, `${lin.map((l) => tm(l, "Il tuo accesso è attivo")).join(" / ")} - ${TITOLO}`,
    mailHtml(lin, (l) => testata(l) + `<p>${esc(tm(l, "Buongiorno {nome},", { nome: nomeP || "" }))}</p>` +
      `<p>${esc(tm(l, "l’Amministratore ha abbinato la tessera {tag} al tuo account: quando entri trovi le tue ricariche.", { tag: dett }))}</p>` +
      (link ? `<p>${esc(tm(l, "Non hai ancora scelto la password: sceglila con il pulsante qui sotto. Il link è personale, vale 72 ore e si può usare una volta sola."))}</p>` + bott(link, tm(l, "Scegli la password"))
        : (vivo ? `<p>${esc(tm(l, "Se non hai ancora scelto la password, usa «Password dimenticata?» nella pagina di accesso."))}</p>` : "") + bott(origin + "/", tm(l, "Entra")))));
}

// ---------------------------------------------------- Cloudflare usage (admin only)
// Needs an API token with the "Account Analytics: Read" permission (secret CF_API_TOKEN) and CF_ACCOUNT_ID in wrangler.toml.
// Free-plan limits, per day (UTC).
const LIMITI_CF = { req: 100000, d1r: 5000000, d1w: 100000, dor: 100000, dogbs: 13000, dorr: 5000000, dorw: 100000, spazio: 5000000000 };   // storage: 5 GB for D1 and 5 GB for the Durable Object, totals (not daily)
async function consumiCloudflare(env) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return { configurato: false };
  const c = await env.DB.prepare("SELECT valore FROM meta WHERE chiave='consumi_cache'").first();
  if (c) { try { const d = JSON.parse(c.valore); if (Date.now() - d.ts < 600000 && d.mesi) return d; } catch (_) { /* redo */ } }
  const oggi = new Date(), iso = (d) => d.toISOString().slice(0, 10);
  const da = iso(new Date(Math.max(Date.UTC(oggi.getUTCFullYear(), oggi.getUTCMonth() - 1, 1), Date.now() - 31 * 86400000))), a = iso(oggi);   // Cloudflare accepts at most 32 days per query
  const filtro = `filter:{date_geq:"${da}",date_leq:"${a}"}`;
  const Q = {
    w: `workersInvocationsAdaptive(limit:2000,${filtro}){dimensions{date} sum{requests errors} quantiles{cpuTimeP99}}`,
    d: `d1AnalyticsAdaptiveGroups(limit:2000,${filtro}){dimensions{date} sum{rowsRead rowsWritten}}`,
    o: `durableObjectsInvocationsAdaptiveGroups(limit:2000,${filtro}){dimensions{date} sum{requests}}`,
    p: `durableObjectsPeriodicGroups(limit:2000,${filtro}){dimensions{date} sum{duration rowsRead rowsWritten}}`,
  };
  const per = {};                                     // date -> values of the day
  const g = (dt) => per[dt] || (per[dt] = { req: 0, err: 0, cpu99: 0, d1r: 0, d1w: 0, dor: 0, dogbs: 0, dorr: 0, dorw: 0 });
  try {
    for (const [k, q] of Object.entries(Q)) {
      const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST",
        headers: { authorization: "Bearer " + env.CF_API_TOKEN, "content-type": "application/json" },
        body: JSON.stringify({ query: `query($a:String!){viewer{accounts(filter:{accountTag:$a}){x:${q}}}}`, variables: { a: env.CF_ACCOUNT_ID } }) });
      const j = await r.json();
      if (!r.ok || (j.errors && j.errors.length)) return { configurato: true, errore: "Cloudflare: " + ((j.errors && j.errors[0] && j.errors[0].message) || r.status) };
      for (const x of j.data.viewer.accounts[0].x) {
        const o = g(x.dimensions.date), sm = x.sum;
        if (k === "w") { o.req += sm.requests || 0; o.err += sm.errors || 0; o.cpu99 = Math.max(o.cpu99, ((x.quantiles && x.quantiles.cpuTimeP99) || 0) / 1000); }
        else if (k === "d") { o.d1r += sm.rowsRead || 0; o.d1w += sm.rowsWritten || 0; }
        else if (k === "o") o.dor += sm.requests || 0;
        else { o.dogbs += sm.duration || 0; o.dorr += sm.rowsRead || 0; o.dorw += sm.rowsWritten || 0; }
      }
    }
  } catch (e) { return { configurato: true, errore: "Cloudflare: " + msgErrore(e) }; }
  // day history (queries cover only ~32 days): the days read are merged with those already saved, for the monthly summaries
  const storico = await leggiMeta(env, "consumi_giorni", {});
  Object.assign(storico, per);
  for (const k of Object.keys(storico).sort().slice(0, Math.max(0, Object.keys(storico).length - 120))) delete storico[k];
  await salvaMeta(env, "consumi_giorni", storico);
  for (const [dt, o] of Object.entries(storico)) if (!per[dt]) per[dt] = o;
  const giorni = [];
  for (let i = 0; i < 7; i++) giorni.push({ giorno: iso(new Date(Date.UTC(oggi.getUTCFullYear(), oggi.getUTCMonth(), oggi.getUTCDate() - i))), ...g(iso(new Date(Date.UTC(oggi.getUTCFullYear(), oggi.getUTCMonth(), oggi.getUTCDate() - i)))) });
  const L = LIMITI_CF, voci = [["req", "richieste del sito"], ["d1r", "righe lette D1"], ["d1w", "righe scritte D1"], ["dor", "richieste OCPP"], ["dogbs", "durata OCPP"], ["dorr", "righe lette OCPP"], ["dorw", "righe scritte OCPP"]];
  const mesi = {};
  for (const [dt, o] of Object.entries(per)) {
    const m = dt.slice(0, 7), t = mesi[m] || (mesi[m] = { mese: m, req: 0, err: 0, d1r: 0, d1w: 0, dor: 0, dogbs: 0, dorr: 0, dorw: 0, giorni: 0, picco: { pct: 0, voce: "", giorno: "" } });
    t.giorni++;
    for (const [k, nome] of voci) { t[k] += o[k]; const pct = o[k] / L[k] * 100; if (pct > t.picco.pct) t.picco = { pct, voce: nome, giorno: dt }; }
  }
  let spazio = { d1: null, ocpp: null };
  try {                                                // D1 storage (from Cloudflare) and Durable Object storage (measured inside the object)
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST",
      headers: { authorization: "Bearer " + env.CF_API_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ query: `query($a:String!){viewer{accounts(filter:{accountTag:$a}){x:d1StorageAdaptiveGroups(limit:50,filter:{date_geq:"${iso(new Date(Date.now() - 2 * 86400000))}",date_leq:"${a}"}){max{databaseSizeBytes}}}}}`, variables: { a: env.CF_ACCOUNT_ID } }) });
    const j = await r.json();
    if (j.data) spazio.d1 = Math.max(0, ...j.data.viewer.accounts[0].x.map((x) => x.max.databaseSizeBytes || 0)) || null;
  } catch (_) { /* stays null */ }
  try { spazio.ocpp = (await (await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/stato?leggero=1")).json()).spazio || null; } catch (_) { /* stays null */ }
  const out = { configurato: true, ts: Date.now(), limiti: LIMITI_CF, giorni, spazio, mesi: Object.values(mesi).sort((x, y) => y.mese.localeCompare(x.mese)) };
  await env.DB.prepare("INSERT OR REPLACE INTO meta VALUES ('consumi_cache', ?)").bind(JSON.stringify(out)).run();
  return out;
}

// personal data and consents collected from invited and already active users (same checks as registration); returns { errore } or { d }
function datiProfilo(b, edizione) {
  const nomeP = nomePulito(b.nome), cognome = nomePulito(b.cognome);
  const t1 = String(b.tel1 || "").replace(/\s/g, ""), t2 = String(b.tel2 || "").replace(/\s/g, "");
  if (!nomeP || !cognome) return { errore: "Inserisci nome e cognome" };
  if (!TEL_OK.test(t1)) return { errore: "Numero di telefono non valido" };
  if (t2 && !TEL_OK.test(t2)) return { errore: "Secondo numero di telefono non valido" };
  if (b.reg !== true) return { errore: "Devi accettare il regolamento" };
  if (b.priv !== true) return { errore: "Conferma di aver letto l’informativa sulla privacy" };
  return { d: { nomeP, cognome, t1, t2, consensi: { edizione: edizione || "", regolamento: true, privacy: true, data: new Date().toISOString() } } };
}
async function cifraProfilo(env, email, d) {
  return { cognome: await cifra(env, d.cognome, email + "|cognome"), nome_proprio: await cifra(env, d.nomeP, email + "|nome_proprio"), tel1: await cifra(env, d.t1, email + "|tel1"),
    tel2: await cifra(env, d.t2 || null, email + "|tel2"), consensi: await cifra(env, JSON.stringify(d.consensi), email + "|consensi") };
}

async function registrazione(req, env) {
  let b;
  try { b = await req.json(); } catch (_) { return json({ errore: "Richiesta non valida" }, 400); }
  await preparaTabelle(env);
  if (b.hp) return json({ ok: true });                                   // honeypot field for bots: fake success
  const ip = req.headers.get("cf-connecting-ip") || "?";
  const ora = Math.floor(Date.now() / 1000);
  await env.DB.prepare("DELETE FROM tentativi WHERE ts < ?").bind(ora - 600).run();
  const chiave = "reg:" + ipLimite(req);
  if ((await env.DB.prepare("SELECT COUNT(*) n FROM tentativi WHERE nome=?").bind(chiave).first()).n >= 5)
    return json({ errore: "Troppe registrazioni da questo indirizzo: riprova tra 10 minuti" }, 429);
  // site-wide cap, as in Monitoring: at most 30 registrations in the last hour
  if ((await env.DB.prepare("SELECT COUNT(*) n FROM utenti WHERE registrato_il > ?").bind(new Date((ora - 3600) * 1000).toISOString()).first()).n >= 30)
    return json({ errore: "Troppe registrazioni nell'ultima ora: riprova più tardi" }, 429);
  await env.DB.prepare("INSERT INTO tentativi VALUES (?, ?)").bind(chiave, ora).run();

  if (!(await verificaTurnstile(env, b.turnstile, ip))) return json({ errore: "Verifica anti-robot non superata: riprova" }, 400);
  const email = String(b.email || "").trim().toLowerCase();
  const nomeP = nomePulito(b.nome), cognome = nomePulito(b.cognome);
  const t1 = String(b.tel1 || "").replace(/\s/g, ""), t2 = String(b.tel2 || "").replace(/\s/g, "");
  const lingua = LINGUE[b.lang] ? b.lang : null, lin = lingueMessaggio(lingua);   // language of the registration page
  if (!nomeP || !cognome) return json({ errore: "Inserisci nome e cognome" }, 400);
  if (!EMAIL_OK.test(email) || email.length > 120) return json({ errore: "Indirizzo email non valido" }, 400);
  if (!TEL_OK.test(t1)) return json({ errore: "Numero di telefono non valido" }, 400);
  if (t2 && !TEL_OK.test(t2)) return json({ errore: "Secondo numero di telefono non valido" }, 400);
  if (b.reg !== true) return json({ errore: "Devi accettare il regolamento" }, 400);
  if (b.priv !== true) return json({ errore: "Conferma di aver letto l’informativa sulla privacy" }, 400);

  // registrations never confirmed: freed after 24 hours
  await env.DB.prepare("DELETE FROM utenti WHERE verifica_hash IS NOT NULL AND verifica_exp < ?").bind(ora).run();
  const es = await env.DB.prepare("SELECT nome, verifica_hash FROM utenti WHERE nome=?").bind(email).first();
  const ok = json({ ok: true });                                         // same answer if the address is already used: nobody can find out who is registered
  if (es && !es.verifica_hash) {
    await inviaMail(env, email, `${TITOLO}`, mailHtml(lin, (l) => testata(l) +
      `<p>${esc(tm(l, "Hai già un accesso con questo indirizzo email: entra dalla pagina di accesso oppure usa «Password dimenticata?» se non ricordi la password."))}</p>` +
      `<p><a href="${new URL(req.url).origin}/" style="display:inline-block;background:#0b6bcb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">${esc(tm(l, "Entra"))}</a></p>`));
    return ok;
  }
  const tok = hex(crypto.getRandomValues(new Uint8Array(32)));
  // no password at registration (as in Monitoring): a random one nobody knows, chosen by whoever confirms the email
  const c = await nuovaCredenziale(hex(crypto.getRandomValues(new Uint8Array(32))));
  const consensi = JSON.stringify({ edizione: (await leggiTesti(env)).edizione, regolamento: true, privacy: true, data: new Date().toISOString() });
  const cf = { cognome: await cifra(env, cognome, email + "|cognome"), nome_proprio: await cifra(env, nomeP, email + "|nome_proprio"), tel1: await cifra(env, t1, email + "|tel1"),
    tel2: await cifra(env, t2 || null, email + "|tel2"), consensi: await cifra(env, consensi, email + "|consensi") };
  const exp = ora + DURATA_CONFERMA;
  const perm = leggiPermessi({});                                         // no permissions until the Administrator links the card
  if (es) {
    await env.DB.prepare("UPDATE utenti SET salt=?, hash=?, cognome=?, nome_proprio=?, tel1=?, tel2=?, verifica_hash=?, verifica_exp=?, consensi=?, registrato_il=?, lingua=?, pw_scegliere=1 WHERE nome=?")
      .bind(c.salt, c.hash, cf.cognome, cf.nome_proprio, cf.tel1, cf.tel2, await sha256(tok), exp, cf.consensi, new Date().toISOString(), lingua, email).run();
  } else {
    await env.DB.prepare("INSERT INTO utenti (nome, salt, hash, ruolo, permessi, cognome, nome_proprio, tel1, tel2, verifica_hash, verifica_exp, consensi, registrato_il, lingua, pw_scegliere) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)")
      .bind(email, c.salt, c.hash, "utente", perm, cf.cognome, cf.nome_proprio, cf.tel1, cf.tel2, await sha256(tok), exp, cf.consensi, new Date().toISOString(), lingua).run();
  }
  const link = `${new URL(req.url).origin}/?verifica=${tok}&e=${encodeURIComponent(email)}`;
  const costo = costoTessera(await leggiConfig(env));
  const bottone = (t) => `<p><a href="${link}" style="display:inline-block;background:#0b6bcb;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">${t}</a></p>`;
  const mail = await inviaMail(env, email, `${lin.map((l) => tm(l, "Conferma di registrazione")).join(" / ")} - ${TITOLO}`,
    mailHtml(lin, (l) => testata(l) + `<p>${esc(tm(l, "Buongiorno {nome},", { nome: nomeP }))}</p>` +
      `<p>${esc(tm(l, "abbiamo ricevuto la tua registrazione. Per completarla, conferma il tuo indirizzo email con il pulsante qui sotto e poi scegli la password. Il link vale 24 ore."))}</p>` +
      bottone(esc(tm(l, "Conferma l’indirizzo email"))) +
      `<p>${esc(tm(l, "Poi l’Amministratore abbinerà la tua tessera al tuo account e riceverai un’email. Fino ad allora potrai entrare, ma non vedrai le tue ricariche. Se non hai ancora la tessera, potrai richiederla dalla pagina Assistenza{costo}.",
        { costo: costo ? tm(l, " (costo {costo} una tantum)", { costo }) : "" }))}</p>` +
      `<p>${esc(tm(l, "Se non hai chiesto tu la registrazione, ignora questa email."))}</p>`,
    `<p style="color:#555;font-size:13px">${esc(lin.map((l) => tm(l, "Se il pulsante non funziona copia questo indirizzo nel browser")).join(" / "))}:<br>${link}</p>`));
  if (mail !== "inviata") {
    await env.DB.prepare("DELETE FROM utenti WHERE nome=? AND verifica_hash IS NOT NULL").bind(email).run();
    return json({ errore: "Non è stato possibile inviare l’email di conferma: riprova più tardi" }, 502);
  }
  return ok;
}

async function confermaEmail(url, env) {
  await preparaTabelle(env);
  const email = String(url.searchParams.get("e") || "").trim().toLowerCase(), tok = String(url.searchParams.get("verifica") || "");
  const u = await env.DB.prepare("SELECT verifica_hash, verifica_exp FROM utenti WHERE nome=?").bind(email).first();
  const valido = u && u.verifica_hash && u.verifica_exp >= Date.now() / 1000 && uguali(u.verifica_hash, await sha256(tok));
  let scegli = null;
  if (valido) {
    // the random password of the registration is replaced anyway (pre-hijacking): whoever opened the link chooses their own,
    // from the same page as the password recovery (link valid one hour)
    scegli = hex(crypto.getRandomValues(new Uint8Array(32)));
    const morta = await nuovaCredenziale(hex(crypto.getRandomValues(new Uint8Array(32))));
    await env.DB.prepare("UPDATE utenti SET verifica_hash=NULL, verifica_exp=NULL, salt=?, hash=?, invito_hash=?, invito_exp=? WHERE nome=?")
      .bind(morta.salt, morta.hash, await sha256(scegli), Math.floor(Date.now() / 1000) + 3600, email).run();
    const x = await env.DB.prepare("SELECT tessera, nome_proprio, cognome, tel1, tel2 FROM utenti WHERE nome=?").bind(email).first();
    if (x) for (const c of ["nome_proprio", "cognome", "tel1", "tel2"]) x[c] = await decifra(env, x[c], email + "|" + c);
    if (x && x.tessera) await mailAttivazione(env, email, x.nome_proprio, x.tessera, url.origin, true);
    else if (x) {                       // notify the administrator (malfunction recipients): there is a card to link
      const m = await leggiMalf(env);
      if (!m.a.length) await notifica(env, "Nuova registrazione da attivare", `${x.nome_proprio} ${x.cognome} (${email}, ${x.tel1}): abbina la tessera in Utenti`);
      else await inviaMail(env, m.a, `Nuova registrazione da attivare - ${TITOLO}`,
        mailMalf("Nuova registrazione confermata: serve abbinare la tessera", [`Nome: ${x.nome_proprio} ${x.cognome}`, `Email: ${email}`, `Telefono: ${x.tel1}${x.tel2 ? " / " + x.tel2 : ""}`,
          "Per attivarla: apri Utenti, premi «Attiva» sulla riga della persona, scegli la tessera e salva. Alla persona arriva l’email «Il tuo accesso è attivo»."]), m.cc);
    }
  }
  if (scegli) return new Response(null, { status: 302, headers: { location: `/?recupero=${scegli}&e=${encodeURIComponent(email)}&confermata=1`, "cache-control": "no-store" } });
  const msg = `<h2>Link non valido / Invalid link</h2><p>Questo link di conferma non è più valido: vale 24 ore e una volta sola. Se non hai ancora confermato, registrati di nuovo con lo stesso indirizzo. Se l’hai già fatto, entra dalla pagina di accesso o usa «Password dimenticata?».</p>` +
    `<p>This confirmation link is no longer valid: it lasts 24 hours and works only once. If you have not confirmed yet, register again with the same address. If you already have, sign in from the sign-in page or use «Forgot your password?».</p>`;
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${TITOLO}</title>` +
    `<style>body{font:16px/1.5 system-ui,sans-serif;max-width:480px;margin:12vh auto;padding:0 20px;color:#14181f;background:#f6f7f9}a{color:#0b6bcb}@media(prefers-color-scheme:dark){body{background:#12151a;color:#e8ecf1}a{color:#5aa6ff}}</style></head>` +
    `<body>${msg}<p><a href="/">Vai alla pagina di accesso / Go to the sign-in page</a></p></body></html>`,
    { status: valido ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

async function accettaInvito(req, env) {
  const b = await req.json();
  const nome = String(b.email || "").trim().toLowerCase(), pw = String(b.password || "");
  await preparaTabelle(env);
  if (!PW_FORTE(pw)) return json({ errore: "La password non rispetta i requisiti" }, 400);
  const p = datiProfilo(b, (await leggiTesti(env)).edizione);
  if (p.errore) return json({ errore: p.errore }, 400);
  const u = await env.DB.prepare("SELECT nome, invito_hash, invito_exp FROM utenti WHERE nome=?").bind(nome).first();
  if (!u || !u.invito_hash || u.invito_exp < Date.now() / 1000 || !uguali(u.invito_hash, await sha256(String(b.token || ""))))
    return json({ errore: "Link non valido o scaduto: chiedi un nuovo invito" }, 400);
  const c = await nuovaCredenziale(pw), cf = await cifraProfilo(env, nome, p.d);
  await env.DB.prepare("UPDATE utenti SET salt=?, hash=?, invito_hash=NULL, invito_exp=NULL, verifica_hash=NULL, verifica_exp=NULL, pw_scegliere=NULL, cognome=?, nome_proprio=?, tel1=?, tel2=?, consensi=?, profilo_il=? WHERE nome=?")
    .bind(c.salt, c.hash, cf.cognome, cf.nome_proprio, cf.tel1, cf.tel2, cf.consensi, new Date().toISOString(), nome).run();
  const r = json({ ok: true });
  r.headers.append("set-cookie", cookie(await creaToken(env, { nome, hash: c.hash }), DURATA_SESSIONE));
  return r;
}

// the page opened from the link received by mail (invitation or recovery) asks whether the link is still valid, so it can show
// the notice right away instead of the form. It does not use up the link; same answer for a wrong, expired or used link or an
// unknown user; negative answers count towards the limit per address. The real check stays the one on save.
async function linkValido(req, env) {
  let b; try { b = await req.json(); } catch (_) { return json({ errore: "Richiesta non valida" }, 400); }
  await preparaTabelle(env);
  if (await ipBloccato(env, req, "link", 20)) return json({ errore: "Troppe richieste da questo indirizzo: riprova tra 10 minuti" }, 429);
  const nome = String(b.email || "").trim().toLowerCase().slice(0, 120), ora = Date.now() / 1000, h = await sha256(String(b.token || "").slice(0, 200));
  const u = await env.DB.prepare("SELECT hash, invito_hash, invito_exp, verifica_hash FROM utenti WHERE nome=?").bind(nome).first();
  let ok = !!u && !!u.invito_hash && !(u.invito_exp < ora) && uguali(u.invito_hash, h);
  if (ok && b.tipo === "recupero") ok = !!u.hash && !u.verifica_hash;
  if (!ok) await ipErrore(env, req, "link");
  return json({ ok });
}

// password recovery from the login page: { nome } asks for the link (same answer whether the user exists or not),
// { token, email, password } sets the new password. The token (1 hour) uses invito_hash/invito_exp, free for users who already have a password.
async function recuperoPassword(req, env, url) {
  let b; try { b = await req.json(); } catch (_) { return json({ errore: "Richiesta non valida" }, 400); }
  await preparaTabelle(env);
  const nome = String(b.nome || b.email || "").trim().toLowerCase(), ora = Math.floor(Date.now() / 1000);
  if (b.token) {
    const pw = String(b.password || "");
    if (!PW_FORTE(pw)) return json({ errore: "La password non rispetta i requisiti" }, 400);
    const u = await env.DB.prepare("SELECT nome, hash, invito_hash, invito_exp, verifica_hash FROM utenti WHERE nome=?").bind(nome).first();
    if (!u || !u.hash || u.verifica_hash || !u.invito_hash || u.invito_exp < ora || !uguali(u.invito_hash, await sha256(String(b.token))))
      return json({ errore: "Link non valido o scaduto: chiedi di nuovo il recupero della password" }, 400);
    const c = await nuovaCredenziale(pw);
    await env.DB.prepare("UPDATE utenti SET salt=?, hash=?, invito_hash=NULL, invito_exp=NULL, pw_scegliere=NULL WHERE nome=?").bind(c.salt, c.hash, nome).run();   // new hash: old sessions end
    const r = json({ ok: true });
    r.headers.append("set-cookie", cookie(await creaToken(env, { nome, hash: c.hash }), DURATA_SESSIONE));
    return r;
  }
  if (await ipBloccato(env, req, "rec", 5)) return json({ errore: "Troppe richieste da questo indirizzo: riprova tra 10 minuti" }, 429);
  await ipErrore(env, req, "rec");
  const u = EMAIL_OK.test(nome) ? await env.DB.prepare("SELECT nome, hash, verifica_hash, invito_exp, lingua FROM utenti WHERE nome=?").bind(nome).first() : null;
  if (u && u.hash && !u.verifica_hash && !(u.invito_exp && u.invito_exp > ora + 3000)) {   // at most one link every 10 minutes per account
    const tok = hex(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.prepare("UPDATE utenti SET invito_hash=?, invito_exp=? WHERE nome=?").bind(await sha256(tok), ora + 3600, nome).run();
    const link = `${url.origin}/?recupero=${tok}&e=${encodeURIComponent(nome)}`;
    const lin = lingueMessaggio(u.lingua);
    await inviaMail(env, nome, `${lin.map((l) => tm(l, "Nuova password")).join(" / ")} - ${TITOLO}`, mailRighe(lin.map((l) => ({ l, tit: tm(l, "Recupero della password"),
      righe: [tm(l, "Hai chiesto di scegliere una nuova password per l'accesso {nome}.", { nome }), tm(l, "Apri questo link entro un'ora:"), link,
        tm(l, "Se non l'hai chiesto tu, ignora questa email: la password attuale resta valida.")] }))));
  }
  return json({ ok: true });
}

// ------------------------------------------------ OCPP 1.6J server
// The charger opens the connection to us; a Durable Object keeps it open (hibernating between messages).
const EVENTI_ORE = 48;                                     // OCPP log kept for this long (cap 6000 rows)
export class Colonnina {
  constructor(state, env) {
    this.state = state; this.env = env; this.sql = state.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS eventi (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, dir TEXT, testo TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS transazioni (id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT, connettore INTEGER, inizio INTEGER, meter_ini INTEGER, fine INTEGER, meter_fin INTEGER, motivo TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS campioni (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, tx INTEGER, dati TEXT)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS eventi_ts ON eventi (ts)");
  }
  put(k, v) { this.sql.exec("INSERT OR REPLACE INTO kv VALUES (?, ?)", k, JSON.stringify(v)); }
  get(k) { const r = [...this.sql.exec("SELECT v FROM kv WHERE k=?", k)][0]; return r ? JSON.parse(r.v) : null; }
  log(dir, testo) {
    const ora = Date.now();
    this.sql.exec("INSERT INTO eventi (ts, dir, testo) VALUES (?, ?, ?)", ora, dir, String(testo).slice(0, 2000));
    this.sql.exec("DELETE FROM eventi WHERE ts < ? OR id < (SELECT MAX(id) FROM eventi) - 6000", ora - EVENTI_ORE * 3600e3);
    if (dir !== "sys") this.put("ultimo_msg", ora);
    if (dir === "<") this.put("ultimo_in", ora);          // only messages coming from the charger (for the monitoring check)
  }
  // single alerts for monitoring (unexpected restart): the 5-minute check collects them
  rifiuto(idTag, st) {                                       // refused cards (000000 is the empty start, does not count)
    const tag = String(idTag || "").toUpperCase();
    if (st === "Accepted" || /^0+$/.test(tag)) return;
    const l = (this.get("rifiuti") || []).filter((x) => x.ts > Date.now() - 86400000); l.push({ tag, ts: Date.now(), st }); this.put("rifiuti", l.slice(-100));
  }
  malfEvento(id, dett) { const l = this.get("malf_eventi") || []; l.push({ id, ts: Date.now(), dett }); this.put("malf_eventi", l.slice(-20)); }
  sfasamento(ts) { const t = Date.parse(ts); if (t) this.put("sfasa", { ms: t - Date.now(), ts: Date.now() }); }
  async fetch(req) {
    if (req.headers.get("upgrade") !== "websocket") {
      if (req.method === "POST") {
        if (new URL(req.url).pathname === "/malf-eventi") { const l = this.get("malf_eventi") || []; this.put("malf_eventi", []); return json(l); }
        if (new URL(req.url).pathname === "/cron") {             // 5-minute check: light state, events and (with ?tx=) the charges for prepaid cards, in one call
          const q = new URL(req.url).searchParams, ev = this.get("malf_eventi") || [];
          if (ev.length) this.put("malf_eventi", []);
          const out = { ...this.stato(false), malf_eventi: ev };
          if (q.has("tx")) { out.credito_stop = this.get("credito_stop") || null; out.tx = [...this.sql.exec("SELECT id, tag, inizio, meter_ini, meter_fin, fine FROM transazioni WHERE inizio >= ? ORDER BY id", +q.get("tx"))]; }
          return json(out);
        }
        if (new URL(req.url).pathname === "/heartbeat") {        // new interval from Settings
          const b = await req.json(); this.put("hb_voluto", b.s); await this.applicaHeartbeat(); return json({ ok: true });
        }
        if (new URL(req.url).pathname === "/parametro") {        // another OCPP setting from Settings
          const b = await req.json(); this.put("par_voluti", { ...(this.get("par_voluti") || {}), [b.k]: b.v }); await this.applicaHeartbeat(); return json({ ok: true });
        }
        if (new URL(req.url).pathname === "/lista-opzione") {    // card list over OCPP: switched on/off by the admin (off by default)
          const b = await req.json(); this.put("lista_on", b.attiva === true);
          if (b.attiva !== true) { this.put("sync_pendente", false); this.put("nomi_pendenti", false); await this.state.storage.deleteAlarm(); }
          return json({ ok: true });
        }
        if (new URL(req.url).pathname === "/sync-differita") {   // card changes: wait 30 s, so several changes in a row become one send
          if (!this.get("lista_on")) return json({ ok: false });
          await this.state.storage.setAlarm(Date.now() + 30000); return json({ ok: true });
        }
        if (new URL(req.url).pathname === "/log") { const b = await req.json(); this.log("sys", String(b.testo || "").slice(0, 400)); return json({ ok: true }); }   // line from the Worker (automatic restart)
        if (new URL(req.url).pathname === "/comando") { const b = await req.json(); return json(await this.inviaComando(b.azione, b.payload)); }   // admin command, waits for the answer
        if (!this.get("lista_on")) return json({ errore: "Invio della lista tessere disattivato: attivalo prima dalla scheda OCPP" }, 400);
        await this.avviaComandi(); return json({ ok: true });                                                                                          // "sync": sends config and card list again
      }
      const q = new URL(req.url).searchParams;
      if (q.has("tx")) return json({ ...this.stato(false), credito_stop: this.get("credito_stop") || null,   // prepaid cards: state and charges seen through OCPP since a date
        tx: [...this.sql.exec("SELECT id, tag, inizio, meter_ini, meter_fin, fine FROM transazioni WHERE inizio >= ? ORDER BY id", +q.get("tx"))] });
      if (q.has("prima")) return json({ eventi: this.eventiBrevi(+q.get("prima")) });                                   // older page of the log
      if (q.has("dopo")) return json({ ...this.stato(false), eventi: this.eventiBrevi(null, +q.get("dopo")) });        // refresh: state and new rows only
      if (q.has("leggero")) return json(this.stato(false));   // without the OCPP log: for the cron and the APIs that do not show it (much less to decode in the Worker)
      return json(this.stato());
    }
    for (const w of this.state.getWebSockets()) { try { w.close(1012, "sostituita da una nuova connessione"); } catch (_) { /* already closed */ } }
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server);
    const proto = (req.headers.get("sec-websocket-protocol") || "").split(",").map((x) => x.trim()).find((x) => /^ocpp1\.6$/i.test(x));
    this.log("sys", "connessione aperta" + (proto ? " (" + proto + ")" : " (nessun sottoprotocollo)"));
    return new Response(null, { status: 101, webSocket: client, headers: proto ? { "sec-websocket-protocol": proto } : {} });
  }
  async webSocketMessage(ws, msg) {
    let m;
    try { m = JSON.parse(typeof msg === "string" ? msg : new TextDecoder().decode(msg)); } catch (_) { return; }
    this.log("<", JSON.stringify(m));
    if (!Array.isArray(m)) return;
    const [tipo, id, azione, payload] = m;
    if (tipo === 3 || tipo === 4) {                          // answer to one of our commands
      if (this.attese && this.attese.has(id)) {              // admin command (OCPP tab): hand the answer to whoever is waiting
        const ris = this.attese.get(id); this.attese.delete(id);
        ris(tipo === 3 ? { ok: true, risposta: azione } : { errore: "La colonnina risponde con errore: " + azione + (payload ? " - " + String(payload).slice(0, 120) : "") });
        return;
      }
      const a = this.get("attesa");
      if (a && a.id === id) {
        this.put("attesa", null);
        if (a.azione === "SendLocalList") {                     // keep track of the outcome of the offline list send
          const l = this.get("lista") || {};
          if (tipo === 3 && azione && azione.status === "Accepted") l.inviate = (l.inviate || 0) + a.n; else l.ok = false;
          if (!(this.get("coda") || []).length && l.ok !== false) { l.ok = true; this.put("lista_v", this.get("lista_v_attesa")); this.put("lista_v_firma", this.get("lista_firma_attesa")); this.put("nomi_pendenti", true); this.put("nomi_pendenti_da", Date.now()); this.state.waitUntil(this.rimettiNomi()); }
          this.put("lista", l);
        }
        if (a.azione === "GetLocalListVersion") {               // the charger already has this version: no resend, the names stay
          const vc = tipo === 3 && azione ? azione.listVersion : null;
          if (vc != null && (this.get("versioni_ok") || []).includes(vc)) {   // complete version (all chunks) with the same cards as now
            this.put("lista_v", vc); this.put("lista_v_firma", this.get("lista_firma_attesa"));
            this.put("coda", (this.get("coda") || []).filter((x) => x.azione !== "SendLocalList"));
            const l = this.get("lista") || {}; this.put("lista", { ...l, inviate: l.n, ok: true, invariata: true });
            this.log("sys", "Lista tessere già aggiornata sulla colonnina (versione " + vc + "): non la rimando");
          }
        }
        await this.prossimo();
      }
      return;
    }
    if (tipo !== 2) return;
    let r;
    try { r = await this.chiamata(azione, payload || {}); }
    catch (e) { this.log("sys", "errore in " + azione + ": " + (e.message || e)); this.invia(ws, [4, id, "InternalError", msgErrore(e).slice(0, 100), {}]); return; }
    const out = r === undefined ? [4, id, "NotImplemented", "", {}] : [3, id, r];
    // empty acknowledgements ([3, id, {}] or just the time) are not logged: they say nothing and are most of the rows
    if (out[0] !== 3 || Object.keys(out[2] || {}).some((k) => k !== "currentTime")) this.log(">", JSON.stringify(out));
    if (!this.invia(ws, out)) return;                          // connection dropped meanwhile: the charger resends at the next connection
    if (azione === "BootNotification") await this.avviaComandi(true);   // after the start send the offline settings and the card list
    else if (azione === "Heartbeat" && this.get("nomi_pendenti")) this.state.waitUntil(this.rimettiNomi());
    if (azione === "BootNotification") { /* already handled */ }
    else await this.applicaHeartbeat();
  }
  hbVoluto() { return this.get("hb_voluto") || HEARTBEAT_S; }
  // "connection check" interval: sent at once, without waiting for a charger restart
  async applicaHeartbeat() {
    const s = this.hbVoluto();
    if ((this.get("coda") || []).length || this.get("attesa")) return;
    const cmd = [];
    if (this.get("hb") !== s) { this.put("hb", s); cmd.push({ azione: "ChangeConfiguration", payload: { key: "HeartbeatInterval", value: String(s) } }); }
    const voluti = this.get("par_voluti") || {}, inviati = { ...(this.get("par_inviati") || {}) };
    for (const k of Object.keys(voluti)) if (inviati[k] !== voluti[k]) { inviati[k] = voluti[k]; cmd.push({ azione: "ChangeConfiguration", payload: { key: k, value: String(voluti[k]) } }); }
    if (!cmd.length) return;
    this.put("par_inviati", inviati);
    this.put("coda", cmd);
    await this.prossimo();
  }
  // server commands to the charger, one at a time (the answer is awaited before the next one)
  // single admin command: sends it and waits for the answer (max 15 s)
  // prepaid card: Wh still available for this charge = cached value from the check (residuo_wh, computed at "calcolato") minus the
  // charges finished later; for the one ongoing at computation time only the part not yet counted (aperta) is deducted
  async limiteCredito(tag, id, meterStart) {
    this.put("limite_tx", null);
    const p = await this.env.DB.prepare("SELECT residuo_wh, calcolato, aperta FROM prepagate WHERE tag=?").bind(tag).first();
    if (!p || p.residuo_wh === null) return;
    let wh = p.residuo_wh, ap = null; try { ap = p.aperta ? JSON.parse(p.aperta) : null; } catch (_) { /* empty */ }
    for (const x of this.sql.exec("SELECT id, inizio, meter_ini, meter_fin FROM transazioni WHERE tag=? AND id<>? AND fine>=?", tag, id, p.calcolato || 0)) {
      if (x.meter_fin == null || x.meter_ini == null) continue;
      const tot = x.meter_fin - x.meter_ini;
      wh -= x.inizio >= (p.calcolato || 0) ? tot : (ap && ap.id === x.id ? Math.max(0, tot - ap.wh) : 0);
    }
    this.put("limite_tx", { id, tag, meter_ini: meterStart, wh: Math.max(0, wh) });
    if (wh <= 0) this.fermaPerCredito(id, tag, 0);          // started with no credit (stale cache): stop it at once
  }
  controllaLimite(txId, dati) {                            // meter sample during a prepaid charge: beyond the limit send the remote stop
    const l = this.get("limite_tx");
    if (!l || l.id !== txId || l.stop || l.meter_ini == null) return;
    const e = energiaKwh({ dati }); if (e === null) return;
    const usati = Math.round(e * 1000) - l.meter_ini;
    if (usati >= l.wh) this.fermaPerCredito(txId, l.tag, usati - l.wh);
  }
  fermaPerCredito(txId, tag, oltre) {
    const l = this.get("limite_tx") || { id: txId, tag };
    this.put("limite_tx", { ...l, stop: Date.now() });
    this.put("credito_stop", { tag, ts: Date.now(), wh: oltre });   // the 5-minute check reads it: card block and notice to the user
    this.log("sys", "Credito esaurito: stop della ricarica, tessera " + tag);
    this.state.waitUntil(new Promise((r) => setTimeout(r, 3000)).then(() => this.inviaComando("RemoteStopTransaction", { transactionId: txId })));
  }
  async inviaComando(azione, payload) {
    const ws = this.state.getWebSockets()[0];
    if (!ws) return { errore: "Colonnina non collegata al server" };
    if (azione === "Reset") this.put("reset_ts", Date.now());
    const id = "adm" + Date.now() + Math.random().toString(36).slice(2, 6);
    if (!this.attese) this.attese = new Map();
    const p = new Promise((ris) => {
      this.attese.set(id, ris);
      setTimeout(() => { if (this.attese.delete(id)) ris({ errore: "Nessuna risposta entro 15 secondi" }); }, 15000);
    });
    const out = [2, id, azione, payload || {}];
    this.log(">", JSON.stringify(out));
    if (!this.invia(ws, out)) { this.attese.delete(id); return { errore: "Colonnina non collegata al server" }; }
    return await p;
  }
  // conConfig: at the charger's start also the offline settings; in later syncs only the list.
  // With a charge in progress nothing is sent: postponed until the socket is free.
  async alarm() { await this.avviaComandi(); }

  async rimettiNomi() {
    if (this.rimettendo) return;                                 // already running (Heartbeat and Available arrive together)
    this.rimettendo = true;
    await new Promise((r) => setTimeout(r, 5000));               // give the charger time to rewrite its list
    try {
      const n = await ripristinaNomi(this.env);
      if (n >= 0) { this.put("nomi_pendenti", false); if (n > 0) this.log("sys", `Nomi tessere rimessi sulla colonnina: ${n}`); }
      else this.log("sys", "Nomi tessere da rimettere: colonnina occupata, riprovo più tardi");
    } catch (e) { this.log("sys", "nomi tessere non rimessi: " + (e.message || e)); }
    finally { this.rimettendo = false; }
  }

  // The card list (SendLocalList) goes out ONLY if the admin switched the option on in the OCPP tab (off by default):
  // otherwise the server sends the charger only the settings chosen by the admin and no card list.
  async avviaComandi(conConfig = false) {
    const listaOn = !!this.get("lista_on");
    if (!conConfig && !listaOn) { this.put("sync_pendente", false); return; }
    const aperta = [...this.sql.exec("SELECT 1 FROM transazioni WHERE fine IS NULL LIMIT 1")].length > 0;
    const occupata = [...this.sql.exec("SELECT v FROM kv WHERE k LIKE 'presa_%'")].some((r) => /Charging|Suspended|Preparing|Finishing/.test(r.v));   // also a car plugged in and waiting: sending the list makes it attempt an empty start
    if (!conConfig && (aperta || occupata)) { this.put("sync_pendente", true); return; }
    const soloConfig = conConfig && (aperta || occupata);   // restart during a charge: settings now, list when the socket is free
    this.put("sync_pendente", !!soloConfig);
    let tessere = [];
    if (listaOn) {
      const c = await this.env.DB.prepare("SELECT valore FROM meta WHERE chiave='rfid_stato'").first();
      if (c) tessere = JSON.parse(c.valore).filter((t) => t.stato === "0" && (!t.scad || Date.parse(t.scad) > Date.now()));   // only active and not expired
      else tessere = (await this.env.DB.prepare("SELECT tag AS id, '' AS scad FROM tessere WHERE attiva<>0 ORDER BY tag LIMIT 500").all()).results;
      tessere = tessere.slice(0, 500);
    }
    const pv = this.get("par_voluti") || {};
    const v = Math.floor(Date.now() / 1000), cmd = conConfig ? [
      ...(listaOn ? [{ azione: "ChangeConfiguration", payload: { key: "LocalAuthListEnabled", value: "true" } }] : []),
      ...(pv.LocalAuthorizeOffline !== undefined ? [{ azione: "ChangeConfiguration", payload: { key: "LocalAuthorizeOffline", value: String(pv.LocalAuthorizeOffline) } }] : []),
      { azione: "ChangeConfiguration", payload: { key: "HeartbeatInterval", value: String(this.hbVoluto()) } },
      ...Object.entries(pv).filter(([k]) => k !== "LocalAuthorizeOffline").map(([k, v]) => ({ azione: "ChangeConfiguration", payload: { key: k, value: String(v) } })),
    ] : [];
    if (conConfig) { this.put("hb", this.hbVoluto()); this.put("par_inviati", { ...pv }); }
    if (listaOn) {
      const nChunk = Math.max(1, Math.ceil(tessere.length / 10));
      // versions the charger may already have with these same cards: the last confirmed one and the last attempted one (reply lost to a drop).
      // Only the version of the last chunk counts: if the connection drops halfway, the charger has an intermediate version and the list is resent.
      const firma = JSON.stringify(tessere.map((t) => [t.id, t.scad || ""]));
      if (!soloConfig) {
        const ok = [];
        if (this.get("lista_v") != null && this.get("lista_v_firma") === firma) ok.push(this.get("lista_v"));
        if (this.get("lista_v_attesa") != null && this.get("lista_firma_attesa") === firma) ok.push(this.get("lista_v_attesa"));
        this.put("versioni_ok", ok);
      }
      if (conConfig && !soloConfig) cmd.push({ azione: "GetLocalListVersion", payload: {} });   // the list is resent only if the charger does not already have the latest version (every send wipes its names)
      for (let i = 0; i < (soloConfig ? 0 : nChunk); i++) {   // max 10 cards per send (SendLocalListMaxLength): first Full, then Differential
        cmd.push({ azione: "SendLocalList", payload: { listVersion: v + i, updateType: i === 0 ? "Full" : "Differential",
          localAuthorizationList: tessere.slice(i * 10, i * 10 + 10).map((t) => ({ idTag: t.id, idTagInfo: t.scad ? { status: "Accepted", expiryDate: new Date(t.scad).toISOString() } : { status: "Accepted" } })) } });
      }
      if (!soloConfig) { this.put("lista", { quando: Date.now(), n: tessere.length, inviate: 0, ok: null }); this.put("lista_v_attesa", v + nChunk - 1); this.put("lista_firma_attesa", firma); }
    }
    this.put("coda", cmd);
    this.put("attesa", null);
    await this.prossimo();
  }
  async prossimo() {
    const ws = this.state.getWebSockets()[0]; if (!ws) return;
    const a = this.get("attesa");
    if (a && Date.now() - a.ts < 60000) return;
    const coda = this.get("coda") || [];
    const n = coda.shift(); this.put("coda", coda);
    if (!n) { this.put("attesa", null); return; }
    const id = "srv" + Date.now() + "x" + coda.length;
    this.put("attesa", { id, ts: Date.now(), azione: n.azione, n: n.azione === "SendLocalList" ? n.payload.localAuthorizationList.length : 0 });
    const out = [2, id, n.azione, n.payload];
    this.log(">", JSON.stringify(out));
    if (!this.invia(ws, out)) { coda.unshift(n); this.put("coda", coda); this.put("attesa", null); }   // not sent: stays in the queue for the next connection
  }
  // send to the charger: with the connection already closed send() throws an unhandled exception (Cloudflare counts it as an
  // error, e.g. with a connection that keeps dropping). Here it becomes a line in the log. Returns true if it went out.
  invia(ws, out) {
    try { ws.send(JSON.stringify(out)); return true; }
    catch (_) { this.log("sys", "invio non riuscito, connessione chiusa: " + (typeof out[2] === "string" ? out[2] : "risposta a " + out[1])); return false; }
  }
  webSocketClose(ws, code, reason) { const cd = (this.get("cadute") || []).filter((t) => t > Date.now() - 86400000); cd.push(Date.now()); this.put("cadute", cd.slice(-50)); try { ws.close(code, reason); } catch (_) { /* already closed */ } this.log("sys", "connessione chiusa (" + code + ")"); }
  webSocketError(ws, e) { this.log("sys", "errore connessione: " + (e && e.message || e)); }

  async tagOk(idTag) {
    const tag = String(idTag || "").toUpperCase();
    const c = await this.env.DB.prepare("SELECT valore FROM meta WHERE chiave='rfid_stato'").first();
    if (c) {                                                 // state read from the charger: honours block and expiry
      const x = JSON.parse(c.valore).find((t) => t.id === tag);
      if (!x) return "Invalid";
      if (x.stato === "1") return "Blocked";
      if (x.stato === "2") return "Expired";
      if (x.stato !== "0") return "Invalid";
      if (x.scad && Date.parse(x.scad) <= Date.now()) return "Expired";
      return await this.creditoOk(tag);
    }
    const r = await this.env.DB.prepare("SELECT * FROM tessere WHERE tag=?").bind(tag).first();   // no known state: site db
    return r && r.attiva !== 0 ? await this.creditoOk(tag) : "Invalid";
  }
  async creditoOk(tag) {                                  // prepaid card with no credit left (cached by the check): refused
    const p = await this.env.DB.prepare("SELECT residuo_wh FROM prepagate WHERE tag=?").bind(tag).first();
    return p && p.residuo_wh !== null && p.residuo_wh <= 0 ? "Blocked" : "Accepted";
  }
  async chiamata(azione, p) {
    const adesso = new Date().toISOString();
    switch (azione) {
      case "BootNotification": {
        const rt = this.get("reset_ts");
        if (!(rt && Date.now() - rt < 600000)) this.malfEvento("riavvio", "La colonnina si è riavviata senza una richiesta dal sito" + (p.firmwareVersion ? " (firmware " + p.firmwareVersion + ")" : ""));
        this.put("boot", { ...p, ts: adesso }); return { status: "Accepted", currentTime: adesso, interval: this.hbVoluto() };
      }
      case "Heartbeat": return { currentTime: adesso };
      case "StatusNotification":
        this.put("presa_" + (p.connectorId || 0), { status: p.status, errore: p.errorCode, ts: p.timestamp || adesso });
        // socket free or finishing: a charge left "open" (e.g. started offline) is considered finished
        if (p.status === "Available" || p.status === "Finishing") this.sql.exec("UPDATE transazioni SET fine=? WHERE fine IS NULL", Date.parse(p.timestamp) || Date.now());
        if (p.status === "Available" && this.get("sync_pendente")) this.state.waitUntil(this.avviaComandi());
        else if (p.status === "Available" && this.get("nomi_pendenti")) this.state.waitUntil(this.rimettiNomi());   // sync postponed during the charge
        return {};
      case "Authorize": { const st = await this.tagOk(p.idTag); this.rifiuto(p.idTag, st); return { idTagInfo: { status: st } }; }
      case "StartTransaction": {
        const st = await this.tagOk(p.idTag); this.rifiuto(p.idTag, st);
        this.sql.exec("UPDATE transazioni SET fine=? WHERE fine IS NULL", Date.parse(p.timestamp) || Date.now());   // a new charge closes any left open
        const r = [...this.sql.exec("INSERT INTO transazioni (tag, connettore, inizio, meter_ini) VALUES (?, ?, ?, ?) RETURNING id",
          String(p.idTag || "").toUpperCase(), p.connectorId || 1, Date.parse(p.timestamp) || Date.now(), p.meterStart ?? null)][0];
        await this.limiteCredito(String(p.idTag || "").toUpperCase(), r.id, p.meterStart ?? null);
        return { transactionId: r.id, idTagInfo: { status: st } };
      }
      case "StopTransaction":
      {
        const ts = Date.parse(p.timestamp) || Date.now();
        let id = p.transactionId;
        if (![...this.sql.exec("SELECT 1 FROM transazioni WHERE id=?", id)].length) {   // charge started offline: the charger did not know the id yet (sends 0)
          const r = [...this.sql.exec("SELECT id FROM transazioni WHERE meter_fin IS NULL AND inizio<=? ORDER BY id DESC LIMIT 1", ts)][0];
          id = r ? r.id : null;
        }
        if (id !== null) this.sql.exec("UPDATE transazioni SET fine=?, meter_fin=?, motivo=? WHERE id=?", ts, p.meterStop ?? null, p.reason || null, id);
        this.put("limite_tx", null);
      }
        return { idTagInfo: { status: "Accepted" } };
      case "MeterValues": {
        for (const mv of p.meterValue || []) {
          const dati = {};
          for (const sv of mv.sampledValue || []) {
            const nome = (sv.measurand || "Energy.Active.Import.Register") + (sv.phase ? "." + sv.phase : "");
            dati[nome] = { v: sv.value, u: sv.unit || "" };
          }
          const ts = Date.parse(mv.timestamp) || Date.now(); this.sfasamento(mv.timestamp);
          this.sql.exec("INSERT INTO campioni (ts, tx, dati) VALUES (?, ?, ?)", ts, p.transactionId ?? null, JSON.stringify(dati));
          this.put("meter", { ts, tx: p.transactionId ?? null, dati });
          this.controllaLimite(p.transactionId ?? null, dati);
        }
        this.sql.exec("DELETE FROM campioni WHERE id < (SELECT MAX(id) FROM campioni) - 5000");
        return {};
      }
      case "DiagnosticsStatusNotification": case "FirmwareStatusNotification": return {};
      case "DataTransfer": return { status: "UnknownVendorId" };
      default: return undefined;
    }
  }
  // readable rows instead of raw messages: the server's answers (->) are not shown, except errors
  eventiBrevi(prima, dopo) {                               // prima: older page (id < prima); dopo: only new rows (id > dopo)
    const out = [];
    const righe = dopo ? [...this.sql.exec("SELECT id, ts, dir, testo FROM eventi WHERE id > ? ORDER BY id DESC LIMIT 300", dopo)]
      : [...this.sql.exec("SELECT id, ts, dir, testo FROM eventi WHERE id < ? ORDER BY id DESC LIMIT 300", prima || 9e15)];
    const richDi = {};                                       // charger request id -> action, to say what the server replied to
    for (const r of righe) { const k = /^\[2,"([^"]+)","([A-Za-z]+)"/.exec(r.testo); if (r.dir === "<" && k) richDi[k[1]] = k[2]; }
    const cmdDi = {};                                        // command id -> name, to say what the charger is answering
    for (const r of righe) { const k = /^\[2,"([^"]+)","([A-Za-z]+)"/.exec(r.testo); if (r.dir === ">" && k) cmdDi[k[1]] = k[2]; }
    const NOMI_CMD = { Reset: "riavvio", GetConfiguration: "lettura configurazione", ChangeConfiguration: "modifica impostazione", SendLocalList: "invio lista tessere",
      GetLocalListVersion: "versione lista tessere", TriggerMessage: "richiesta messaggio", RemoteStopTransaction: "stop ricarica da remoto" };
    const ESITI = { Accepted: "accettato", Rejected: "rifiutato", NotSupported: "non supportato", RebootRequired: "accettato, vale dopo il riavvio",
      Failed: "non riuscito", VersionMismatch: "versione lista non valida", NotImplemented: "non previsto" };
    const esito = (p, testo) => {
      if (p && p.configurationKey) return `configurazione letta (${p.configurationKey.length} parametri)`;
      if (!p && /configurationKey/.test(testo)) return "configurazione letta";
      if (p && p.status) return ESITI[p.status] || p.status;
      if (p && p.listVersion !== undefined) return "versione lista " + p.listVersion;
      if (p && !Object.keys(p).length) return "ok";
      return JSON.stringify(p || {}).slice(0, 100);
    };
    for (const r of righe) {
      if (out.length >= 100) break;
      let t = r.testo;
      let m; try { m = JSON.parse(r.testo); } catch (_) { m = null; }
      if (r.dir === "<") {
        const id3 = /^\[3,"([^"]+)"/.exec(r.testo);
        if ((m && m[0] === 3) || (!m && id3)) {
          const c = cmdDi[m ? m[1] : id3[1]];
          t = "Risposta della colonnina" + (c ? " a " + (NOMI_CMD[c] || c) : "") + ": " + esito(m ? m[2] : null, r.testo);
        }
        else if (m && m[0] === 4) t = "Errore dalla colonnina: " + String(m[2] || "") + " " + String(m[3] || "").slice(0, 80);
        else t = m ? this.sintesi(m[2], m[3] || {}) : r.testo.slice(0, 120);
      } else if (r.dir === ">") {
        if (m && m[0] === 2) t = "Comando alla colonnina: " + (NOMI_CMD[m[2]] || m[2]) + (m[2] === "ChangeConfiguration" ? " " + m[3].key + "=" + m[3].value : m[2] === "SendLocalList" ? " (" + m[3].localAuthorizationList.length + " tessere)" : "");
        else if (m && m[0] === 3) { const a = richDi[m[1]]; t = "Risposta del server" + (a ? " a " + this.nomeMsg(a) : "") + ": " + this.esitoRisposta(m[2] || {}); }
        else if (!r.testo.startsWith('[4,')) continue;
        else t = "Errore inviato alla colonnina: " + r.testo.slice(0, 120);
      }
      out.push({ id: r.id, ts: r.ts, dir: r.dir, testo: t, raw: r.testo.slice(0, 600) });
    }
    return out;
  }
  nomeMsg(a) { return { BootNotification: "avvio", Authorize: "tessera", StartTransaction: "inizio ricarica", StopTransaction: "fine ricarica", Heartbeat: "conferma collegamento", StatusNotification: "stato presa", MeterValues: "misura", DataTransfer: "dati" }[a] || a; }
  esitoRisposta(p) {                                      // server replies that carry an outcome (card, charge, boot): in words
    const TAG = { Accepted: "tessera accettata", Blocked: "tessera bloccata", Invalid: "tessera non valida", Expired: "tessera scaduta", ConcurrentTx: "tessera già in uso" };
    const x = [];
    if (p.idTagInfo && p.idTagInfo.status) x.push(TAG[p.idTagInfo.status] || p.idTagInfo.status);
    if (p.transactionId !== undefined) x.push("ricarica n. " + p.transactionId);
    if (p.status && !p.idTagInfo) x.push(p.status === "Accepted" ? "accettato" : p.status);
    if (p.interval) x.push("conferma ogni " + p.interval + " s");
    return x.join(", ") || JSON.stringify(p).slice(0, 100);
  }
  sintesi(a, p) {
    const kwh = (wh) => (parseFloat(wh) / 1000).toFixed(2) + " kWh";
    switch (a) {
      case "BootNotification": return `Avvio colonnina (${p.chargePointModel || "?"}, firmware ${p.firmwareVersion || "?"})`;
      case "Heartbeat": return "Conferma collegamento";
      case "StatusNotification": return `Presa ${p.connectorId}: ${p.status}` + (p.errorCode && p.errorCode !== "NoError" ? ` (errore ${p.errorCode})` : "");
      case "Authorize": return `Richiesta di autorizzazione, tessera ${String(p.idTag || "").toUpperCase()}`;
      case "StartTransaction": return `Inizio ricarica, tessera ${String(p.idTag || "").toUpperCase()}, contatore ${kwh(p.meterStart)}`;
      case "StopTransaction": return `Fine ricarica${p.reason ? " (" + p.reason + ")" : ""}, contatore ${kwh(p.meterStop)}`;
      case "MeterValues": {
        const v = {};
        for (const sv of ((p.meterValue || [])[0] || {}).sampledValue || []) v[(sv.measurand || "Energy.Active.Import.Register")] = sv;
        const x = [];
        if (v["Power.Active.Import"]) x.push((parseFloat(v["Power.Active.Import"].value) / (/^k/i.test(v["Power.Active.Import"].unit || "") ? 1 : 1000)).toFixed(2) + " kW");
        if (v["Current.Import"]) x.push(parseFloat(v["Current.Import"].value).toFixed(1) + " A");
        if (v["Energy.Active.Import.Register"]) x.push("contatore " + kwh(v["Energy.Active.Import.Register"].value));
        return "Misura: " + (x.join(", ") || "-");
      }
      default: return a;
    }
  }
  stato(conEventi = true) {
    const aperta = [...this.sql.exec("SELECT * FROM transazioni WHERE fine IS NULL ORDER BY id DESC LIMIT 1")][0] || null;
    const prese = {};
    for (const r of this.sql.exec("SELECT k, v FROM kv WHERE k LIKE 'presa_%'")) prese[r.k.slice(6)] = JSON.parse(r.v);
    const ultima = [...this.sql.exec("SELECT id, tag, inizio, fine, meter_ini, meter_fin FROM transazioni ORDER BY id DESC LIMIT 1")][0] || null;
    return {
      connessa: this.state.getWebSockets().length > 0, ultimo_msg: this.get("ultimo_msg"), ultimo_in: this.get("ultimo_in"), ultima_tx: ultima, cadute: this.get("cadute") || [], rifiuti: this.get("rifiuti") || [], sfasa: this.get("sfasa") || null, nomi_pendenti: !!this.get("nomi_pendenti"), nomi_pendenti_da: this.get("nomi_pendenti_da") || null, boot: this.get("boot"), prese,
      meter: this.get("meter"), transazione_aperta: aperta, lista: this.get("lista"), lista_on: !!this.get("lista_on"), sync_pendente: !!this.get("sync_pendente"),
      heartbeat: { voluto: this.hbVoluto(), inviato: this.get("hb") || null },
      parametri: { def: PARAMETRI, voluti: this.get("par_voluti") || {}, inviati: this.get("par_inviati") || {} },
      eventi: conEventi ? this.eventiBrevi() : [],
      spazio: this.sql.databaseSize,                                  // bytes used by the Durable Object database
    };
  }
}

// -------------------------------------------------------------- first run
async function setupAperto(env) {              // true until an administrator exists (and APP_PASSWORD is not used)
  await preparaTabelle(env);
  if (env.APP_PASSWORD) return false;
  return (await env.DB.prepare("SELECT COUNT(*) n FROM utenti WHERE ruolo='admin'").first()).n === 0;
}
const codiceSbagliato = (env, b) =>
  env.SETUP_CODE && !uguali(String(b.code || ""), String(env.SETUP_CODE)) ? json({ errore: "Codice di configurazione errato" }, 403) : null;

async function eseguiSetup(req, env, cfg) {
  const b = await req.json();
  const no = codiceSbagliato(env, b);
  if (no) return no;
  const nome = String(b.nome || "").trim().toLowerCase();
  if (!/^\S{1,64}$/.test(nome)) return json({ errore: "Nome utente non valido" }, 400);
  const pw = String(b.password_admin || "");
  if (!PW_FORTE(pw)) return json({ errore: "La password non rispetta i requisiti" }, 400);
  const nuova = pulisciConfig(b, cfg);
  const c = await nuovaCredenziale(pw);
  // atomic: inserts only if there is still no administrator
  const r = await env.DB.prepare("INSERT INTO utenti (nome, salt, hash, ruolo) SELECT ?, ?, ?, 'admin' WHERE NOT EXISTS (SELECT 1 FROM utenti WHERE ruolo='admin')")
    .bind(nome, c.salt, c.hash).run();
  if (!r.meta.changes) return json({ errore: "Configurazione già completata" }, 409);
  await env.DB.prepare("INSERT OR REPLACE INTO meta VALUES ('config', ?)").bind(JSON.stringify(nuova)).run();
  const out = json({ ok: true });
  out.headers.append("set-cookie", cookie(await creaToken(env, { nome, hash: c.hash }), DURATA_SESSIONE));
  return out;
}

async function tokenOcpp(env, rigenera = false) {
  let r = rigenera ? null : await env.DB.prepare("SELECT valore FROM meta WHERE chiave='ocpp_token'").first();
  if (!r) {
    const v = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await env.DB.prepare("INSERT OR REPLACE INTO meta VALUES ('ocpp_token', ?)").bind(v).run();
    return v;
  }
  return r.valore;
}
async function ocppConnessione(req, env, url) {
  const [, , token, sigla] = url.pathname.split("/");
  if (req.headers.get("upgrade") !== "websocket") return new Response("Upgrade Required", { status: 426 });
  if (!sigla || !/^[A-Za-z0-9._-]{1,40}$/.test(sigla) || !uguali(token || "", await tokenOcpp(env))) {
    try {                                                   // for monitoring: count connections with a wrong token (at most one write every 5 seconds)
      const l = await leggiMeta(env, "ocpp_rifiuti", []), ora = Date.now();
      if (!l.length || ora - l[l.length - 1] > 5000) { l.push(ora); await salvaMeta(env, "ocpp_rifiuti", l.filter((t) => t > ora - 86400000).slice(-100)); }
    } catch (_) { /* optional */ }
    return new Response("Not found", { status: 404 });
  }
  return await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch(req);
}

export default {
  // Forces https (except in local development) and asks browsers to always use https (HSTS)
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (u.protocol === "http:" && !u.pathname.startsWith("/ocpp/") && u.hostname !== "localhost" && u.hostname !== "127.0.0.1" && u.hostname !== "[::1]") {
      u.protocol = "https:";
      return Response.redirect(u.toString(), 301);
    }
    const c = { q: 0, f: 0 }; CHI_F = c;
    const r = await this.gestisci(req, { ...env, DB: contaDb(env.DB, c) }, ctx);
    registraChi(chiaveChi(u), c);
    ctx.waitUntil(salvaContatori(env).then(() => salvaChi(env)));
    let out = new Response(r.body, r);
    // Content Security Policy: scripts run only if they carry the nonce generated for this response (no injected scripts),
    // connections stay towards the site itself; Turnstile (anti-bot check) is the only external service allowed.
    const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
    if ((out.headers.get("content-type") || "").startsWith("text/html")) {
      const html = (await out.text()).replace(/<(script|style)(?=[\s>])/g, `<$1 nonce="${nonce}"`);
      out = new Response(html, { status: out.status, headers: out.headers });
    }
    const TS = "https://challenges.cloudflare.com";
    out.headers.set("content-security-policy", `default-src 'self'; script-src 'nonce-${nonce}' ${TS}; style-src 'unsafe-inline'; style-src-elem 'nonce-${nonce}'; style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ${TS}; frame-src ${TS}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`);
    const rin = RINNOVI.get(req);                                   // sliding session expiry (not over login, logout and password change, which already set the cookie)
    if (rin && !out.headers.has("set-cookie")) out.headers.append("set-cookie", cookie(await creaToken(env, rin), DURATA_SESSIONE));
    if (u.protocol === "https:") out.headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
    out.headers.set("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");   // the site uses none of these features
    out.headers.set("cross-origin-opener-policy", "same-origin");
    out.headers.set("x-frame-options", "DENY");                       // never inside someone else's iframe
    out.headers.set("x-content-type-options", "nosniff");
    out.headers.set("referrer-policy", "no-referrer");               // the invitation link never leaks through Referer
    return out;
  },

  async gestisci(req, env, ctx) {
    const url = new URL(req.url);
    const q = url.searchParams;
    try {
      if (/\/\./.test(url.pathname)) return new Response("Not found", { status: 404 });   // bots probing for .env, .git and the like: no queries
      // CSRF: requests that change something must come from this site's pages. SameSite=Lax does not stop a page on a
      // sibling subdomain, so a browser POST must declare this origin (no Origin header means no browser: no cookie to abuse)
      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
        const o = req.headers.get("origin"), sf = req.headers.get("sec-fetch-site");
        if ((o && o !== url.origin) || (!o && sf && sf !== "same-origin" && sf !== "none")) return json({ errore: "Richiesta non consentita da questo sito" }, 403);
      }
      if (url.pathname.startsWith("/ocpp/")) return await ocppConnessione(req, env, url);
      const cfg = await leggiConfig(env);            // also sets TITOLO, TZ and VALUTA for this request
      if (req.method === "GET") { const ic = icona(url); if (ic) return ic; }   // icons and manifest, also before the first setup
      if (await setupAperto(env)) {                  // first run: no administrator created yet
        const html = (h) => new Response(pagina(h, req), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
        if (url.pathname === "/" && req.method === "GET") return html(base("SETUP"));
        if (url.pathname === "/api/setup" && req.method === "GET") return json({ code_required: !!env.SETUP_CODE });
        if (url.pathname === "/api/setup" && req.method === "POST") return await eseguiSetup(req, env, cfg);
        if (url.pathname === "/api/setup/test" && req.method === "POST") {
          const b = await req.json();
          return codiceSbagliato(env, b) || json(await provaColonnina(pulisciConfig(b, cfg)));
        }
        return json({ errore: "Configurazione iniziale non completata: apri la pagina principale" }, 403);
      }
      if (url.pathname === "/api/setup" && req.method === "GET") return json({ done: true });
      if (url.pathname === "/api/testi" && req.method === "GET") {       // rules and privacy notice (needed before sign-in too)
        const t = await leggiTesti(env);
        return json({ ...t, titolo: TITOLO, costo: costoTessera(cfg), contatto: cfg.contact });
      }
      if (url.pathname === "/api/login" && req.method === "POST") return await login(req, env);
      if (url.pathname === "/api/invito" && req.method === "POST") return await accettaInvito(req, env);
      if (url.pathname === "/api/recupero" && req.method === "POST") return await recuperoPassword(req, env, url);
      if (url.pathname === "/api/link" && req.method === "POST") return await linkValido(req, env);
      if (url.pathname === "/api/registrazione" && req.method === "POST") return await registrazione(req, env);
      if (url.pathname === "/" && req.method === "GET" && q.get("verifica")) return await confermaEmail(url, env);
      if (url.pathname === "/" && req.method === "GET" && (q.get("invito") || q.get("recupero")))
        return new Response(pagina(base("INVITO"), req), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      const me = await utenteCorrente(req, env);
      if (!me) {
        if (url.pathname === "/" && req.method === "GET")
          return new Response(pagina(paginaLogin(env), req), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
        return json({ errore: "login" }, 401);
      }
      if (url.pathname === "/" && req.method === "GET" && q.get("completa"))
        return new Response(pagina(base("INVITO"), req), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      if (me.ruolo !== "admin" && url.pathname.startsWith("/api/") && !["/api/me", "/api/profilo", "/api/logout", "/api/ingest"].includes(url.pathname)) {
        const pr = await env.DB.prepare("SELECT registrato_il, profilo_il FROM utenti WHERE nome=?").bind(me.nome).first();   // profile to complete: no data until it is filled in
        if (pr && !pr.registrato_il && !pr.profilo_il) return json({ errore: "Completa il profilo per continuare", completa: true }, 403);
      }
      const P = me.perm, ris = P.app;               // sessions without a card: only with the "app" permission (the admin has it)
      const nega = () => json({ errore: "non hai il permesso per questa operazione" }, 403);
      if (url.pathname === "/api/logout" && req.method === "POST") {
        // the session is cancelled on the server too, not just by deleting the cookie
        const ck = /(?:^|;\s*)sess=([^;]+)/.exec(req.headers.get("cookie") || "");
        let val = "";
        try { val = ck ? decodeURIComponent(ck[1]) : ""; } catch (_) { /* malformed cookie */ }
        const pp = (/^(.+)~(\d+)~([0-9a-f]{16})~([0-9a-f]{64})$/.exec(val) || []).slice(1);
        const adesso = Math.floor(Date.now() / 1000);
        await env.DB.prepare("DELETE FROM revocati WHERE exp < ?").bind(adesso).run();
        if (pp.length === 4) await env.DB.prepare("INSERT OR REPLACE INTO revocati (sig, exp) VALUES (?, ?)").bind(pp[3], +pp[1]).run();
        const r = json({ ok: true });
        r.headers.append("set-cookie", cookie("", 0) + "; Expires=Thu, 01 Jan 1970 00:00:00 GMT");
        r.headers.set("clear-site-data", '"cookies"');
        r.headers.set("cache-control", "no-store");
        return r;
      }
      if (url.pathname === "/api/profilo") {                // profile and consents of the self-registered user
        const r = await env.DB.prepare("SELECT nome, nome_proprio, cognome, tel1, tel2, consensi, registrato_il, profilo_il FROM utenti WHERE nome=?").bind(me.nome).first();
        if (r && !r.registrato_il && !r.profilo_il && me.ruolo !== "admin" && req.method === "POST") {   // user active before the data collection: mandatory "Complete your profile" screen
          const b = await req.json();
          const p = datiProfilo(b, (await leggiTesti(env)).edizione);
          if (p.errore) return json({ errore: p.errore }, 400);
          const cf = await cifraProfilo(env, r.nome, p.d);
          await env.DB.prepare("UPDATE utenti SET cognome=?, nome_proprio=?, tel1=?, tel2=?, consensi=?, profilo_il=? WHERE nome=?")
            .bind(cf.cognome, cf.nome_proprio, cf.tel1, cf.tel2, cf.consensi, new Date().toISOString(), r.nome).run();
          return json({ ok: true });
        }
        if (!r || (!r.registrato_il && !r.profilo_il)) return json({ registrato: false });
        let c = {}; try { c = JSON.parse((await decifra(env, r.consensi, r.nome + "|consensi")) || "{}"); } catch (_) { /* empty */ }
        const d = {}; for (const k of ["nome_proprio", "cognome", "tel1", "tel2"]) d[k] = await decifra(env, r[k], r.nome + "|" + k);
        return json({ registrato: true, email: r.nome, nome: d.nome_proprio, cognome: d.cognome, tel1: d.tel1, tel2: d.tel2, edizione: c.edizione || null });
      }
      if (url.pathname === "/api/comunicazione" && req.method === "POST") {   // email to every active user (admin)
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        const b = await req.json();
        const oggetto = String(b.oggetto || "").trim().slice(0, 120), it = String(b.it || "").trim().slice(0, 4000), en = String(b.en || "").trim().slice(0, 4000);
        if (!oggetto || !it || !en) return json({ errore: "Servono oggetto, testo italiano e testo inglese" }, 400);
        const dest = (await env.DB.prepare("SELECT nome FROM utenti WHERE ruolo<>'admin' AND hash IS NOT NULL AND hash<>'' AND verifica_hash IS NULL ORDER BY nome").all()).results.map((x) => x.nome).filter((n) => EMAIL_OK.test(n));
        const righeIt = it.split(/\r?\n/), righeEn = en.split(/\r?\n/), html = mailBil(oggetto, righeIt, oggetto, righeEn);
        if (b.azione !== "invia") return json({ destinatari: dest.length, anteprima: html });
        let inviate = 0, errori = 0, saltate = 0;
        for (const n of dest) {
          if (inviate + errori >= 44) { saltate++; continue; }          // free plan: 50 outbound calls per request
          const m = await inviaMail(env, n, `${oggetto} - ${TITOLO}`, html);
          if (m === "inviata") inviate++; else errori++;
        }
        return json({ ok: true, inviate, errori, saltate });
      }
      if (url.pathname === "/api/me") {
        const reg = await env.DB.prepare("SELECT registrato_il, profilo_il FROM utenti WHERE nome=?").bind(me.nome).first();
        const t = me.tessera ? await env.DB.prepare("SELECT tag, nome FROM tessere WHERE tag=?").bind(me.tessera).first() : null;
        const an = await env.DB.prepare("SELECT nome_proprio, cognome FROM utenti WHERE nome=?").bind(me.nome).first();
        const nomeCompleto = an ? (((await decifra(env, an.nome_proprio, me.nome + "|nome_proprio")) || "") + " " + ((await decifra(env, an.cognome, me.nome + "|cognome")) || "")).trim() : "";
        return json({ nome: me.nome, nome_completo: nomeCompleto, ruolo: me.ruolo, perm: P, senzaTessera: !!(reg && reg.registrato_il) && me.ruolo !== "admin" && !(me.tessere || []).length, registrato: !!(reg && (reg.registrato_il || reg.profilo_il)), completa: !!(reg && !reg.registrato_il && !reg.profilo_il && me.ruolo !== "admin"), titolo: TITOLO, valuta: VALUTA, tz: TZ, tax_label: cfg.tax_label, costo_tessera: costoTessera(cfg), contatto: cfg.contact, tessera: t || (me.tessera ? { tag: me.tessera, nome: "" } : null),
          tessere: await Promise.all((me.tessere || []).map(async (tag) => ({ tag, nome: ((await env.DB.prepare("SELECT nome FROM tessere WHERE tag=?").bind(tag).first()) || {}).nome || "" }))) });
      }
      if (url.pathname === "/api/pagamento") {         // where to pay for the card: the admin's PayPal, Satispay, Revolut accounts (cash always available)
        if (req.method === "POST") {
          if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
          const bp = await req.json(), out = {};
          for (const k of ["paypal", "satispay", "revolut"]) {
            const v = String(bp[k] || "").trim();
            if (!v) continue;
            if (!/^[A-Za-z0-9._@-]{1,60}$/.test(v) && !/^https:\/\/[^\s"'<>]{4,200}$/.test(v)) return json({ errore: "Nome account non valido (solo lettere, numeri, punto, trattino) oppure un link https" }, 400);
            out[k] = v;
          }
          await salvaMeta(env, "pagamento_tessera", out);
          return json({ ok: true });
        }
        const pg = await leggiMeta(env, "pagamento_tessera", {});
        return json({ paypal: pg.paypal || "", satispay: pg.satispay || "", revolut: pg.revolut || "" });
      }
      if (url.pathname === "/api/ticket") return await ticket(req, env, me, url, ctx);
      if (url.pathname === "/api/cifratura") {
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        return json(await statoCifratura(env));
      }
      if (url.pathname === "/api/config") {             // installation settings (admin only)
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        if (req.method === "POST") {
          const nuova = pulisciConfig(await req.json(), cfg);
          await env.DB.prepare("INSERT OR REPLACE INTO meta VALUES ('config', ?)").bind(JSON.stringify(nuova)).run();
          await leggiConfig(env);
          return json({ ok: true, config: configPubblica(nuova) });
        }
        return json({ config: configPubblica(cfg), defaults: configPubblica(CFG_DEFAULTS), fonti: { url_env: !!env.CHARGER_URL, title_env: !!env.SITE_TITLE, mail_env: !!env.RESEND_API_KEY } });
      }
      if (url.pathname === "/api/colonnina-info") {     // public IP the charger answered from at the last download
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        return json({ ultimo_ip: await leggiMeta(env, "ultimo_ip", null) });
      }
      if (url.pathname === "/api/config/test" && req.method === "POST") {   // connection test with the values in the form (does not save)
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        return json(await provaColonnina(pulisciConfig(await req.json(), cfg)));
      }
      if (url.pathname === "/api/testi" && req.method === "POST") {       // rules and privacy notice (admin only)
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        const b = await req.json(), t = { ...TESTI_VUOTI };
        for (const k of Object.keys(TESTI_VUOTI)) t[k] = String(b[k] || "").trim().slice(0, k === "edizione" ? 40 : 60000);
        await salvaMeta(env, "testi_legali", t);
        return json({ ok: true });
      }
      if (url.pathname === "/api/utenti/attesa") {         // counter for the Users/Cards tab: one query, nothing to decrypt
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        const r = await env.DB.prepare("SELECT COUNT(*) n FROM utenti WHERE registrato_il IS NOT NULL AND (tessera IS NULL OR tessera='') AND verifica_hash IS NULL").first();
        return json({ n: r ? r.n : 0 });
      }
      if (url.pathname === "/api/utenti") {
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        if (req.method === "GET") {
          try { await migraCifratura(env); } catch (_) { /* retry at the next run */ }
          const righe = (await env.DB.prepare(
            "SELECT u.nome, u.ruolo, u.permessi, u.hash, u.invito_exp, u.tessera, u.cognome, u.nome_proprio, u.tel1, u.tel2, u.verifica_hash, u.verifica_exp, u.consensi, u.registrato_il, u.profilo_il, u.tessere_altre, u.pw_scegliere, t.nome AS tessera_nome " +
            "FROM utenti u LEFT JOIN tessere t ON t.tag = u.tessera ORDER BY u.ruolo, u.nome").all()).results;
          const nomiTess = Object.fromEntries((await env.DB.prepare("SELECT tag, nome FROM tessere").all()).results.map((x) => [x.tag, x.nome]));
          const lista = [];
          for (const u of righe) {
            let an = null;
            if (u.registrato_il || u.profilo_il) {
              const d = {}; for (const c of CAMPI_CIFRATI) d[c] = await decifra(env, u[c], u.nome + "|" + c);
              an = { nome: d.nome_proprio, cognome: d.cognome, tel1: d.tel1, tel2: d.tel2, data: u.registrato_il || u.profilo_il, da_confermare: !!u.verifica_hash };
            }
            lista.push({ nome: u.nome, ruolo: u.ruolo, perm: permessiDi(u), attivo: !!u.hash && !u.verifica_hash && !(u.registrato_il && !u.tessera), in_attesa_tessera: !!u.registrato_il && !u.tessera && !u.verifica_hash, pw_da_scegliere: !!u.pw_scegliere && !u.verifica_hash,
              tessera: u.tessera, tessera_nome: u.tessera_nome, tessere_altre: tessereDi({ tessere_altre: u.tessere_altre }).map((tag) => ({ tag, nome: nomiTess[tag] || "" })), anagrafica: an, invito_scaduto: !u.hash && u.invito_exp < Date.now() / 1000 });
          }
          return json(lista);
        }
        if (req.method === "POST") return await gestisciUtenti(env, me, await req.json(), url.origin);
      }
      if (url.pathname === "/archivio.html") {              // archive viewer: goes into the zip together with the encrypted extraction
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        return new Response(ARCHIVIO_HTML, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
      }
      if (url.pathname === "/api/archivio") {               // charges archive (admin): state, extraction of a period (then encrypted by the browser), deletion of exported months
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        const am = (s) => { const m = /^(\d{4})-(\d{2})$/.exec(String(s || "")); return m && +m[2] >= 1 && +m[2] <= 12 ? { a: +m[1], m: +m[2] } : null; };
        const chiave = (x) => x.a * 12 + x.m - 1, ym = (e) => { const v = annoMeseLocale(e); return Math.floor(v / 100) + "-" + String(v % 100).padStart(2, "0"); };
        const corrente = ym(Math.floor(Date.now() / 1000)), primo = await env.DB.prepare("SELECT MIN(inizio_utc) a, MAX(inizio_utc) b FROM sessioni").first();
        const stato = await leggiMeta(env, "archivio", { coperto: null, esportazioni: [] });
        if (req.method === "POST") {                         // deletion: only months already exported from the start of the history, never the current month
          const b = await req.json();
          if (b.azione !== "elimina") return json({ errore: "Azione non valida" }, 400);
          const f = am(b.fino), cop = am(stato.coperto);
          if (!f) return json({ errore: "Mese non valido" }, 400);
          if (!cop || chiave(f) > chiave(cop)) return json({ errore: "Prima esporta l'archivio dall'inizio dello storico fino a quel mese" }, 400);
          if (chiave(f) >= chiave(am(corrente))) return json({ errore: "Il mese corrente non si può eliminare" }, 400);
          const r = await env.DB.prepare("DELETE FROM sessioni WHERE inizio_utc < ?").bind(intervalloMese(f.a, f.m)[1]).run();
          stato.eliminato = { fino: b.fino, ts: Date.now(), n: r.meta.changes };
          await salvaMeta(env, "archivio", stato);
          await notifica(env, "Sessioni eliminate dal sito", `${r.meta.changes} sessioni fino a ${b.fino} tolte dal database dopo l'archiviazione`);
          return json({ ok: true, eliminate: r.meta.changes });
        }
        const da = am(q.get("da")), a = am(q.get("a"));
        if (!da) return json({ primo: primo.a ? ym(primo.a) : null, ultimo: primo.b ? ym(primo.b) : null, corrente, coperto: stato.coperto, esportazioni: stato.esportazioni.slice(-10), eliminato: stato.eliminato || null });
        if (!a || chiave(a) < chiave(da)) return json({ errore: "Periodo non valido" }, 400);
        const ini = intervalloMese(da.a, da.m)[0], fin = intervalloMese(a.a, a.m)[1];
        const sess = (await env.DB.prepare("SELECT inizio_utc, fine_utc, tag, tag_tipo, energia_wh FROM sessioni WHERE inizio_utc >= ? AND inizio_utc < ? ORDER BY inizio_utc").bind(ini, fin).all()).results;
        const prezzi = (await env.DB.prepare("SELECT anno, mese, eur_kwh, iva FROM prezzi WHERE anno*12+mese-1 BETWEEN ? AND ? ORDER BY anno, mese").bind(chiave(da), chiave(a)).all()).results;
        await syncNomi(env);
        const nomi = (await env.DB.prepare("SELECT tag, nome, dal, al FROM tessere_nomi ORDER BY tag, dal").all()).results;
        const tessere = (await env.DB.prepare("SELECT tag, nome FROM tessere").all()).results;
        const prepagate = (await env.DB.prepare("SELECT tag, dal FROM prepagate").all()).results;
        // coverage: an export starting at the beginning of the history (or right after an already covered one) extends the deletable period
        const cop = am(stato.coperto);
        if (!primo.a || chiave(da) <= chiave(am(ym(primo.a))) || (cop && chiave(da) <= chiave(cop) + 1)) { if (!cop || chiave(a) > chiave(cop)) stato.coperto = q.get("a"); }
        stato.esportazioni = (stato.esportazioni || []).concat([{ da: q.get("da"), a: q.get("a"), ts: Date.now(), n: sess.length }]).slice(-20);
        await salvaMeta(env, "archivio", stato);
        return json({ versione: 1, titolo: TITOLO, tz: TZ, da: q.get("da"), a: q.get("a"), generato: Date.now(), escludi_prepagate: false, prepagate,
          sessioni: sess.map((s) => [s.inizio_utc, s.fine_utc, s.tag, s.tag_tipo, s.energia_wh]), prezzi, nomi, tessere, coperto: stato.coperto });
      }
      if (url.pathname === "/api/backup") {
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        await env.DB.prepare("INSERT OR REPLACE INTO meta VALUES ('ultimo_backup', ?)").bind(new Date().toISOString()).run();
        const q1 = (v) => v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : "'" + String(v).replace(/'/g, "''") + "'";
        const tabelle = ["sessioni", "tessere", "prezzi", "meta", "utenti", "ticket"];
        let out = "-- Backup " + TITOLO + " - " + new Date().toISOString() + "\n-- Ripristino / restore: npx wrangler d1 execute ricariche --remote --file=<questo file>\n-- Contiene impostazioni e segreti salvati (password colonnina, chiave Resend): tienilo privato.\n";
        for (const t of tabelle) {
          const def = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").bind(t).first();
          if (!def) continue;
          out += def.sql.replace(/^CREATE TABLE\s+(IF NOT EXISTS\s+)?/i, "CREATE TABLE IF NOT EXISTS ") + ";\n";
          const rows = (await env.DB.prepare("SELECT * FROM " + t).all()).results;
          for (const r of rows) {
            if (t === "meta" && r.chiave === "chiave_sessioni") continue;   // regenerates by itself
            const cols = Object.keys(r);
            out += "INSERT OR REPLACE INTO " + t + " (" + cols.join(", ") + ") VALUES (" + cols.map((c) => q1(r[c])).join(", ") + ");\n";
          }
        }
        const d = new Date().toISOString().slice(0, 10);
        return new Response(out, { headers: { "content-type": "application/sql; charset=utf-8", "cache-control": "no-store",
          "content-disposition": `attachment; filename="ricariche_${d}.sql"` } });
      }
      if (url.pathname === "/api/destinatari") {
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        if (req.method === "GET") return json(await leggiDestinatari(env));
        if (req.method === "POST") {
          const b = await req.json();
          const a = listaEmail(b.a), cc = listaEmail(b.cc);
          if (!a.length) return json({ errore: "Inserisci almeno un destinatario" }, 400);
          if (![...a, ...cc].every((x) => EMAIL_OK.test(x))) return json({ errore: "Indirizzo email non valido" }, 400);
          await env.DB.prepare("INSERT OR REPLACE INTO meta VALUES ('destinatari_report', ?)").bind(JSON.stringify({ a, cc })).run();
          return json({ ok: true, a, cc });
        }
      }
      if (url.pathname === "/api/notifiche") {
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        // 100 at a time like the OCPP log: ?prima=<ts> for older ones; those older than 48 hours are removed here too
        const tutte = await leggiMeta(env, "notifiche", []), l = notificheRecenti(tutte);
        if (req.method === "POST") l.forEach((x) => { x.letta = true; });
        if (req.method === "POST" || l.length !== tutte.length) await salvaMeta(env, "notifiche", l);
        const prima = Number(url.searchParams.get("prima")) || Infinity, prec = l.filter((x) => x.ts < prima), pag = prec.slice(0, NOTIFICHE_PAGINA);
        const out = [];
        for (const x of pag) out.push({ ...x, dett: await decifra(env, x.dett, "notifica|dett") });
        return json({ notifiche: out, nonLette: l.filter((x) => !x.letta).length, altre: prec.length > pag.length });
      }
      if (url.pathname === "/api/consumi") {
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        const d = await consumiCloudflare(env);
        d.messaggi = await leggiMeta(env, "contatori", {});
        d.chi = await leggiMeta(env, "consumo_chi", { giorni: {}, pesanti: [] });
        return json(d);
      }
      if (url.pathname === "/api/malfunzionamenti") {
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        if (req.method === "POST") {
          const b = await req.json();
          if (b.azione === "prova") {
            const c = await leggiMalf(env);
            if (!c.a.length) return json({ errore: "Inserisci almeno un destinatario" }, 400);
            const m = await inviaMail(env, c.a, `Prova avvisi - ${TITOLO}`, mailMalf("Prova avvisi", ["Questa è un’email di prova: gli avvisi arriveranno a questi destinatari.", "This is a test message."]), c.cc);
            return json({ ok: m === "inviata", mail: m, errore: m === "inviata" ? undefined : "Email non inviata: " + m });
          }
          if (b.azione === "avvisi") {
            const at = Math.round(Number(b.attesa)), so = Math.round(Number(b.sollecito));
            if (!(at === 0 || (at >= 5 && at <= 240))) return json({ errore: "Promemoria non valido: 0 (nessuno) oppure da 5 a 240 minuti" }, 400);
            if (!(so === 0 || (so >= 5 && so <= 1440))) return json({ errore: "Secondo promemoria non valido: 0 (nessuno) oppure da 5 a 1440 minuti" }, 400);
            await salvaMeta(env, "avvisi_utenti_cfg", { on: !!b.on, attesa: at, sollecito: so });
            return json({ ok: true, avvisi: await leggiAvvisi(env) });
          }
          if (b.azione === "riavvio") {
            const mi = Math.round(Number(b.min)), mx = Math.round(Number(b.max));
            if (!(mi >= 10 && mi <= 240)) return json({ errore: "Minuti non validi: da 10 a 240" }, 400);
            if (!(mx >= 1 && mx <= 6)) return json({ errore: "Riavvii al giorno non validi: da 1 a 6" }, 400);
            await salvaMeta(env, "riavvio_auto_cfg", { on: !!b.on, min: mi, max: mx, ticket: !!b.ticket });
            return json({ ok: true, riavvio: await leggiRiavvio(env) });
          }
          const a = listaEmail(b.a), cc = listaEmail(b.cc);
          if (![...a, ...cc].every((x) => EMAIL_OK.test(x))) return json({ errore: "Indirizzo email non valido" }, 400);
          const regole = {};
          for (const [id, d] of Object.entries(MALF)) {
            const x = (b.regole || {})[id] || {};
            const mail = !!x.mail, not = !!x.not;
            if (d.tipo === "evento") { regole[id] = { on: mail || not, mail, not, min: 0 }; continue; }
            const min = Math.round(Number(x.valore) * d.um);
            if (!(min >= d.min && min <= d.max)) return json({ errore: `${d.label}: valore da ${d.min / d.um} a ${d.max / d.um} ${d.unita}` }, 400);
            regole[id] = { on: mail || not, mail, not, min };
          }
          await env.DB.prepare("INSERT OR REPLACE INTO meta VALUES ('malfunzionamenti', ?)").bind(JSON.stringify({ a, cc, regole })).run();
        }
        const c = await leggiMalf(env), stato = await leggiMeta(env, "malfunzionamenti_stato", {}), storico = await leggiMeta(env, "malfunzionamenti_storico", []);
        delete stato._ext;
        const ra = await leggiMeta(env, "riavvio_auto_stato", {});
        return json({ a: c.a, cc: c.cc, stato, avvisi: await leggiAvvisi(env), ultimo: await leggiMeta(env, "monitor_ultimo", null),
          riavvio: { ...(await leggiRiavvio(env)), ultimo: ra.ultimo || null, n24: (ra.tentativi || []).filter((t) => t > Date.now() - 86400e3).length },
          regole: Object.entries(MALF).map(([id, d]) => ({ id, g: d.g, label: d.label, tipo: d.tipo, on: c.regole[id].on, mail: c.regole[id].mail, not: c.regole[id].not, unita: d.unita || "", valore: d.tipo === "evento" ? null : c.regole[id].min / d.um, da: d.tipo === "evento" ? null : d.min / d.um, a: d.tipo === "evento" ? null : d.max / d.um })),
          storico: storico.slice(0, 40).map((x) => ({ ...x, label: MALF[x.id] ? MALF[x.id].label : x.id })) });
      }
      if (url.pathname === "/api/live") {                  // charge in progress: everyone sees "busy by whom", details only admin, whoever has the permission and whoever is charging with their own card
        const live = await (await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/stato?leggero=1")).json();
        const tx = live.transazione_aperta, pr = live.prese && live.prese["1"];
        const out = { connessa: live.connessa, stato: pr ? pr.status : null, occupata: !!tx || !!(pr && /Charging|Suspended/.test(pr.status)) };
        if (tx) {
          if (me.ruolo === "admin" || P.live || (me.tessere || []).includes(tx.tag)) {
            const t = await env.DB.prepare("SELECT nome FROM tessere WHERE tag=?").bind(tx.tag).first();
            out.da = t ? t.nome : "";
            const m = live.meter && live.meter.tx === tx.id ? live.meter : null, d = m ? m.dati : {};
            const num = (k, div) => { const x = d[k]; if (!x) return null; const v = parseFloat(x.v); return isNaN(v) ? null : v / (/^k/i.test(x.u) ? 1 : div); };
            const e = d["Energy.Active.Import.Register"], wh = e ? parseFloat(e.v) * (/^k/i.test(e.u) ? 1000 : 1) : null;
            out.dettagli = { tag: tx.tag, inizio: tx.inizio, kw: num("Power.Active.Import", 1000), a: num("Current.Import", 1) ?? num("Current.Import.L1", 1), v: num("Voltage", 1),
              kwh: wh != null && tx.meter_ini != null ? (wh - tx.meter_ini) / 1000 : null, agg: m ? m.ts : null };
          }
        }
        return json(out);
      }
      if (url.pathname === "/api/ocpp") {                  // OCPP server: state and address to give to the charger
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        if (req.method === "POST") {
          const b = await req.json();
          if (b.azione === "comando") {                      // OCPP tab: commands from a fixed list (3 read-only + RemoteStop)
            const mess = ["MeterValues", "StatusNotification", "Heartbeat", "DiagnosticsStatusNotification", "FirmwareStatusNotification"];
            const CMD = {
              GetConfiguration: () => ({}),
              GetLocalListVersion: () => ({}),
              TriggerMessage: (x) => mess.includes(x.richiesta) ? { requestedMessage: x.richiesta, ...(x.richiesta === "Heartbeat" ? {} : { connectorId: 1 }) } : null,
            };
            let payload = null;
            if (b.comando === "RemoteStopTransaction") {       // acts: stops the open charge (the server takes the id, not the user)
              const st = await (await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/stato?leggero=1")).json();
              const pr = st.prese && st.prese["1"], ult = st.ultima_tx;
              const tx = st.transazione_aperta || (ult && ult.meter_fin == null && pr && pr.status !== "Available" && st.meter && st.meter.tx === ult.id ? ult : null);   // restart with the socket in Finishing: the server closes it, the charger does not
              if (!tx) return json({ errore: "Nessuna ricarica in corso da fermare" }, 400);
              payload = { transactionId: tx.id };
            } else if (b.comando === "Reset") {                // restart (soft): only when the charger is free, never during a charge
              const st = await (await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/stato?leggero=1")).json();
              const occ = Object.values(st.prese || {}).some((p) => /Charging|Suspended|Preparing|Finishing/.test(p.status));
              if (st.transazione_aperta || occ) return json({ errore: "Colonnina occupata: riavvio non consentito" }, 400);
              payload = { type: "Soft" };
            } else {
              const f = Object.prototype.hasOwnProperty.call(CMD, b.comando) ? CMD[b.comando] : null;
              payload = f ? f(b) : null;
            }
            if (!payload) return json({ errore: "Comando non consentito" }, 400);
            const r = await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/comando", { method: "POST", body: JSON.stringify({ azione: b.comando, payload }) });
            return json(await r.json());
          }
          if (b.azione === "heartbeat") {                    // connection check interval, in minutes (1-60)
            const m = Math.round(Number(b.minuti));
            if (!(m >= 1 && m <= 60)) return json({ errore: "Intervallo non valido: da 1 a 60 minuti" }, 400);
            await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/heartbeat", { method: "POST", body: JSON.stringify({ s: m * 60 }) });
          }
          if (b.azione === "parametro") {                    // other OCPP settings, with limits
            let v;
            if (b.chiave === "LocalAuthorizeOffline") v = b.valore === true || b.valore === "true";
            else {
              const d = Object.prototype.hasOwnProperty.call(PARAMETRI, b.chiave) ? PARAMETRI[b.chiave] : null;
              if (!d) return json({ errore: "Parametro non consentito" }, 400);
              v = Math.round(Number(b.valore));
              if (!(v >= d[0] && v <= d[1])) return json({ errore: `Valore non valido: da ${d[0]} a ${d[1]}` }, 400);
            }
            await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/parametro", { method: "POST", body: JSON.stringify({ k: b.chiave, v }) });
          }
          if (b.azione === "rigenera") await tokenOcpp(env, true);
          if (b.azione === "lista") await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/lista-opzione", { method: "POST", body: JSON.stringify({ attiva: b.attiva === true }) });   // card list sending on/off
          if (b.azione === "sincronizza") { const r = await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/sync", { method: "POST" }); if (!r.ok) return json(await r.json(), 400); }
        }
        const token = await tokenOcpp(env);
        const live = await (await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/stato" + url.search)).json();
        return json({ ...live, host: url.host, percorso: `/ocpp/${token}/${(await leggiConfig(env)).charger_id}` });
      }
      if (url.pathname === "/api/reinvia" && req.method === "POST") {
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        const b = await req.json();
        const anno = +b.anno, mese = +b.mese;
        const es = await env.DB.prepare("SELECT 1 FROM prezzi WHERE anno=? AND mese=?").bind(anno, mese).first();
        if (!es) return json({ errore: "Prezzo non ancora inserito" }, 400);
        const mail = await inviaReportPrezzo(env, anno, mese, url.origin);
        const d = await leggiDestinatari(env);
        return json({ ok: true, mail, destinatari: mail === "inviata" ? d.a.concat(d.cc) : undefined });
      }
      if (url.pathname === "/api/rfid") {                  // cards programmed on the charger (admin only)
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        let prima;
        try {
          const letta = await rfidDallaColonnina(env);
          prima = riempiNomi(letta, await nomiDb(env));
          // names missing on the charger (erased by the OCPP list send): put them back in the background
          if (req.method === "GET" && prima.some((x, i) => x.nome !== letta[i].nome)) ctx.waitUntil(ripristinaNomi(env).catch(() => {}));
        }
        catch (e) { return json({ errore: "Colonnina non raggiungibile: " + msgErrore(e) }, 502); }
        const copie = await rfidCopie(env);
        if (req.method === "GET") {
          // for entries without a code suggest the code from the site db, searching by name
          const db = (await env.DB.prepare("SELECT tag, nome FROM tessere").all()).results;
          const lista = prima.map((x) => {
            if (x.id) return x;
            const c = db.filter((r) => norm(r.nome).startsWith(norm(x.nome)) && !prima.some((y) => y.id === r.tag));
            return { ...x, suggerito: c.length === 1 ? c[0].tag : "", nome_completo: c.length === 1 ? c[0].nome : "" };
          });
          return json({ lista: await conBloccate(env, [...lista, ...(await rfidMancanti(env, lista))]), copie });
        }
        if (req.method !== "POST") return json({ errore: "metodo" }, 405);
        const b = await req.json();
        let dopo = prima.map((x) => ({ ...x }));
        const id = rfidId(b.id), nome = rfidNome(b.nome), scad = String(b.scad || "").trim(), stato = rfidStato(b.stato ?? "0");
        const controlla = () => {
          if (!RFID_ID_OK.test(id)) return "Codice tessera non valido (solo cifre e lettere A-F)";
          if (!nome) return "Inserisci il nome";
          if (nome.length > RFID_NOME_MAX) return "Nome troppo lungo (massimo 25 caratteri)";
          if (!RFID_SCAD_OK.test(scad)) return "Scadenza non valida";
          if (stato === null) return "Stato non valido";
          return null;
        };
        const regB = await leggiMeta(env, "tessere_bloccate", []);
        const soloReg = id && !dopo.some((x) => x.id === id) && regB.some((x) => x.tag === id);      // card blocked by the site, removed from the charger's list
        if (soloReg && b.azione === "modifica") {
          if (stato !== "0") return json({ ok: true, lista: await conBloccate(env, prima) });
          await bloccaTessera(env, id, false);                                                        // state "accepted": put it back in the list
          return json({ ok: true, lista: await conBloccate(env, riempiNomi(await rfidDallaColonnina(env), await nomiDb(env))) });
        }
        if (b.azione === "aggiungi" || b.azione === "modifica") {
          const err = controlla(); if (err) return json({ errore: err }, 400);
          const es = dopo.find((x) => x.id === id);
          if (b.azione === "aggiungi") { if (es) return json({ errore: "Tessera già presente" }, 400); dopo.push({ id, scad, nome, stato }); }
          else { if (!es) return json({ errore: "Tessera non trovata" }, 404); Object.assign(es, { nome, scad, stato }); }
        } else if (b.azione === "ripara") {                // entry left without a code: give it the code back
          const x = dopo[+b.indice];
          if (!x || x.id) return json({ errore: "Tessera non trovata" }, 404);
          const err = controlla(); if (err) return json({ errore: err }, 400);
          if (dopo.some((y) => y.id === id)) return json({ errore: "Tessera già presente" }, 400);
          Object.assign(x, { id, nome, scad, stato });
        } else if (b.azione === "elimina") {
          const cache = (await leggiMeta(env, "rfid_stato", [])) || [];
          if (id && !soloReg && !dopo.some((x) => x.id === id) && cache.some((x) => x.id === id)) {   // card only in the site's list (missing on the charger)
            await salvaMeta(env, "rfid_stato", cache.filter((x) => x.id !== id));
            try { await env.COLONNINA.get(env.COLONNINA.idFromName("colonnina")).fetch("https://do/sync-differita", { method: "POST" }); } catch (_) { /* aligned at the next start */ }
            await syncNomi(env);                                   // deactivation: closes the card's open period, as below
            await env.DB.prepare("UPDATE tessere_nomi SET al=? WHERE tag=? AND dal=(SELECT MAX(dal) FROM tessere_nomi WHERE tag=?) AND al IS NULL")
              .bind(dataLocale(b.al) ?? Math.floor(Date.now() / 1000), id, id).run();
            return json({ ok: true, lista: await conBloccate(env, prima) });
          }
          if (soloReg) await salvaMeta(env, "tessere_bloccate", regB.filter((x) => x.tag !== id));
          const i = soloReg ? -2 : id ? dopo.findIndex((x) => x.id === id) : (dopo[+b.indice] && !dopo[+b.indice].id ? +b.indice : -1);
          if (i === -1) return json({ errore: "Tessera non trovata" }, 404);
          if (i >= 0) dopo.splice(i, 1);
        } else if (b.azione === "importa") {               // merge: adds new cards and updates names, deletes nothing
          const nuove = rfidDaFile(String(b.testo || "")).filter((x) => RFID_ID_OK.test(x.id) && x.nome).map((x) => ({ ...x, nome: x.nome.slice(0, RFID_NOME_MAX) }));
          if (!nuove.length) return json({ errore: "Nel file non ho trovato tessere valide" }, 400);
          for (const n of nuove) {                                // the Viaris CSV strips spaces: if the name is the same keep the existing one
            const es = dopo.find((x) => x.id === n.id);
            if (!es) dopo.push(n); else { if (norm(es.nome) !== norm(n.nome) || n.nome.length > es.nome.length) es.nome = n.nome; /* on a tie keep the spelling with spaces */ if (n.scad) es.scad = n.scad; es.stato = n.stato; }
          }
        } else if (b.azione === "ripristina") {                // one of the copies of the last 7 days, chosen by its date
          const c = copie.find((x) => x.quando === b.quando);
          if (!c) return json({ errore: "Copia non trovata" }, 400);
          dopo = c.lista.map((x) => ({ ...x }));
        } else return json({ errore: "azione sconosciuta" }, 400);
        try {
          const r = await rfidScrivi(env, prima, dopo);
          if (b.azione === "aggiungi") await syncNomi(env);
          if (b.azione === "aggiungi" && dataLocale(b.dal)) {      // assignment date chosen by the user
            await env.DB.prepare("UPDATE tessere_nomi SET dal=? WHERE tag=? AND dal=(SELECT MAX(dal) FROM tessere_nomi WHERE tag=?) AND al IS NULL")
              .bind(dataLocale(b.dal), id, id).run().catch(() => {});
          }
          if (b.azione === "elimina" && id) {                      // deactivation: closes the card's open period
            await syncNomi(env);
            await env.DB.prepare("UPDATE tessere_nomi SET al=? WHERE tag=? AND dal=(SELECT MAX(dal) FROM tessere_nomi WHERE tag=?) AND al IS NULL")
              .bind(dataLocale(b.al) ?? Math.floor(Date.now() / 1000), id, id).run();
          }
          return json({ ok: r.ok, lista: await conBloccate(env, r.lista), avviso: r.ok ? null : "La colonnina ha risposto, ma la lista riletta non coincide: controlla" });
        } catch (e) { return json({ errore: "Scrittura sulla colonnina non riuscita: " + msgErrore(e) }, 502); }
      }
      if (url.pathname === "/api/nomi") {                  // card assignment history (admin only)
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        await syncNomi(env);
        if (req.method === "GET") {
          const r = (await env.DB.prepare("SELECT tag, nome, dal, al FROM tessere_nomi ORDER BY nome, dal").all()).results;
          return json(r.map((x) => ({ tag: x.tag, nome: x.nome, dal: x.dal, al: x.al, dal_txt: isoLocale(x.dal), al_txt: x.al == null ? "" : isoLocale(x.al) })));
        }
        if (req.method !== "POST") return json({ errore: "metodo" }, 405);
        const q2 = await req.json();
        const nd = dataLocale(q2.nuovo_dal), na = q2.nuovo_al ? dataLocale(q2.nuovo_al) : null;
        if (nd === null || (q2.nuovo_al && na === null)) return json({ errore: "Data non valida" }, 400);
        if (na !== null && na <= nd) return json({ errore: "La dismissione deve essere dopo l'assegnazione" }, 400);
        try {
          await env.DB.prepare("UPDATE tessere_nomi SET dal=?, al=? WHERE tag=? AND dal=?").bind(nd, na, String(q2.tag), +q2.dal).run();
        } catch (e) { return json({ errore: "Esiste già un periodo con quella data" }, 400); }
        return json({ ok: true });
      }
      if (url.pathname === "/api/prepagate") {             // prepaid cards: list with credit and usage (admin or "prepagate" permission); activation, credit, price, threshold, removal admin only
        if (me.ruolo !== "admin" && !(req.method === "GET" && me.perm && me.perm.prepagate)) return json({ errore: "non autorizzato" }, 403);
        const cent = (v) => Math.round(parseFloat(String(v ?? "").replace(",", ".")) * 100), ora = Date.now();
        if (req.method === "POST") {
          const b = await req.json(), tag = String(b.tag || "").toUpperCase().trim();
          const p = await env.DB.prepare("SELECT * FROM prepagate WHERE tag=?").bind(tag).first();
          let stor = []; try { stor = JSON.parse((p && p.storico) || "[]"); } catch (_) { /* empty */ }
          let aggiunto = 0;
          if (b.azione === "attiva") {
            if (!RFID_ID_OK.test(tag)) return json({ errore: "Codice tessera non valido" }, 400);
            if (p) return json({ errore: "Tessera già prepagata" }, 400);
            const prezzo = cent(b.prezzo), credito = cent(b.credito || 0), soglia = cent(b.soglia ?? 5);
            if (!(prezzo > 0) || !(credito >= 0) || !(soglia >= 0)) return json({ errore: "Valori non validi" }, 400);
            stor.push({ ts: ora, tipo: "attivata", v: credito }, { ts: ora, tipo: "prezzo", v: prezzo });
            await env.DB.prepare("INSERT INTO prepagate (tag, prezzo_cent, credito_cent, dal, soglia_cent, storico) VALUES (?,?,?,?,?,?)").bind(tag, prezzo, credito, ora, soglia, JSON.stringify(stor)).run();
          } else if (!p) return json({ errore: "Tessera non trovata" }, 404);
          else if (b.azione === "credito") {
            aggiunto = cent(b.importo); if (!(aggiunto > 0)) return json({ errore: "Valori non validi" }, 400);
            stor.push({ ts: ora, tipo: "credito", v: aggiunto });
            await env.DB.prepare("UPDATE prepagate SET credito_cent=credito_cent+?, avvisata=0, storico=? WHERE tag=?").bind(aggiunto, JSON.stringify(stor.slice(-50)), tag).run();
          } else if (b.azione === "prezzo") {
            const prezzo = cent(b.prezzo); if (!(prezzo > 0)) return json({ errore: "Valori non validi" }, 400);
            stor.push({ ts: ora, tipo: "prezzo", v: prezzo });
            await env.DB.prepare("UPDATE prepagate SET prezzo_cent=?, storico=? WHERE tag=?").bind(prezzo, JSON.stringify(stor.slice(-50)), tag).run();
          } else if (b.azione === "soglia") {
            const soglia = cent(b.soglia); if (!(soglia >= 0)) return json({ errore: "Valori non validi" }, 400);
            stor.push({ ts: ora, tipo: "soglia", v: soglia });
            await env.DB.prepare("UPDATE prepagate SET soglia_cent=?, avvisata=0, storico=? WHERE tag=?").bind(soglia, JSON.stringify(stor.slice(-50)), tag).run();
          } else if (b.azione === "rimuovi") {              // back to pay-per-use: if it was blocked for the credit, unblock it
            if (p.bloccata) { try { await bloccaTessera(env, tag, false); } catch (_) { /* pending */ } }
            await env.DB.prepare("DELETE FROM prepagate WHERE tag=?").bind(tag).run();
          } else return json({ errore: "Azione non valida" }, 400);
          if (b.azione !== "rimuovi") await controlloPrepagate(env, ora, { tag, aggiunto });   // recompute at once: unblock and "credit topped up" notice
        }
        const lista = (await env.DB.prepare("SELECT * FROM prepagate ORDER BY tag").all()).results;
        const nomi = Object.fromEntries((await env.DB.prepare("SELECT tag, nome FROM tessere").all()).results.map((x) => [x.tag, x.nome]));
        const st = lista.length ? await prepagateDO(env, Math.min(...lista.map((p) => p.dal))) : null;
        const calc = await prepagateCalcola(env, lista, st);
        const rfid = (await leggiMeta(env, "rfid_stato", [])) || [];
        const disponibili = rfid.filter((x) => x.id && !lista.some((p) => p.tag === x.id)).map((x) => ({ tag: x.id, nome: nomi[x.id] || x.nome || "" }));
        return json({ prepagate: calc.map((c) => ({ tag: c.tag, nome: nomi[c.tag] || "", prezzo_cent: c.prezzo_cent, credito_cent: c.credito_cent, soglia_cent: c.soglia_cent, dal: c.dal,
          consumato_wh: c.consumato_wh, consumato_cent: c.consumato_cent, residuo_cent: c.residuo_cent, residuo_wh: c.residuo_wh, in_corso_wh: c.in_corso_wh,
          bloccata: !!c.bloccata, avvisata: !!c.avvisata, storico: c.storico.slice(-20) })), disponibili });
      }
      if (url.pathname === "/api/mieprepagata") {          // the user with a prepaid card: credit, price, usage
        if (!me.tessera) return json([]);
        const lista = (await env.DB.prepare("SELECT * FROM prepagate").all()).results.filter((p) => me.tessere.includes(p.tag));
        if (!lista.length) return json([]);
        const nomi = Object.fromEntries((await env.DB.prepare("SELECT tag, nome FROM tessere").all()).results.map((x) => [x.tag, x.nome]));
        const calc = await prepagateCalcola(env, lista, await prepagateDO(env, Math.min(...lista.map((p) => p.dal))));
        return json(calc.map((c) => ({ tag: c.tag, nome: nomi[c.tag] || "", prezzo_cent: c.prezzo_cent, credito_cent: c.credito_cent, soglia_cent: c.soglia_cent, dal: c.dal,
          consumato_wh: c.consumato_wh, consumato_cent: c.consumato_cent, residuo_cent: c.residuo_cent, residuo_wh: c.residuo_wh, bloccata: !!c.bloccata })));
      }
      if (url.pathname === "/api/tessere") {
        if (me.ruolo !== "admin") return json({ errore: "non autorizzato" }, 403);
        return json((await env.DB.prepare("SELECT tag, nome FROM tessere ORDER BY nome").all()).results);
      }
      if (url.pathname === "/api/mie") {                 // the charger user's sessions (only their own cards)
        if (!me.tessera) return nega();
        return json(await mieRicariche(env, me.tessere, +q.get("anno") || new Date().getUTCFullYear()));
      }
      if (url.pathname === "/api/mie.pdf") {             // PDF of one's own sessions (month or whole year)
        if (!me.tessera) return nega();
        const anno = +q.get("anno") || new Date().getUTCFullYear();
        const mese = Math.min(12, Math.max(0, +q.get("mese") || 0));
        const t = await env.DB.prepare("SELECT nome FROM tessere WHERE tag=?").bind(me.tessera).first();
        const lista = await mieRicariche(env, me.tessere, anno);
        const bin = pdfMieRicariche(t ? t.nome : "", me.tessere.join(", "), anno, mese, lista);
        const nomeFile = `Ricariche_${me.tessera}_${anno}${mese ? "-" + String(mese).padStart(2, "0") : ""}.pdf`;
        return new Response(Uint8Array.from(bin, (c) => c.charCodeAt(0)), { headers: {
          "content-type": "application/pdf", "cache-control": "no-store",
          "content-disposition": `attachment; filename="${nomeFile}"` } });
      }
      if (url.pathname === "/api/miapassword" && req.method === "POST") {
        const b = await req.json();
        if (!PW_FORTE(String(b.nuova || ""))) return json({ errore: "La nuova password deve avere almeno 12 caratteri con minuscola, maiuscola, numero e carattere speciale" }, 400);
        if (b.ripeti !== b.nuova) return json({ errore: "Le due nuove password non coincidono" }, 400);
        const u = await loginLimitato(env, me.nome, String(b.vecchia || ""), ipLimite(req));   // same limit as sign-in
        if (u && u.limite) return json({ errore: "Troppi tentativi: riprova tra 10 minuti" }, 429);
        if (!u) return json({ errore: "Password attuale errata" }, 400);
        const c = await nuovaCredenziale(String(b.nuova));
        await env.DB.prepare("UPDATE utenti SET salt=?, hash=? WHERE nome=?").bind(c.salt, c.hash, me.nome).run();
        const r = json({ ok: true });
        r.headers.append("set-cookie", cookie(await creaToken(env, { nome: me.nome, hash: c.hash }), DURATA_SESSIONE));
        return r;
      }
      if (url.pathname === "/" && req.method === "GET") {
        return new Response(pagina(base("HTML"), req), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      if (url.pathname === "/api/stato") return json(await statoArchivio(env));
      if (url.pathname === "/api/report") {
        if (!P.report) return nega();
        const oggi = new Date();
        return json(await reportMese(env, +q.get("anno") || oggi.getUTCFullYear(), +q.get("mese") || oggi.getUTCMonth() + 1, ris));
      }
      if (url.pathname === "/api/storico") { if (!P.storico) return nega(); }
      if (url.pathname === "/api/storico") return json(await storicoAnno(env, +q.get("anno") || new Date().getUTCFullYear(), ris));
      if (url.pathname === "/api/sessioni") {
        if (!P.sessioni) return nega();
        const storia = await nomiStorici(env);
        const prz = new Map((await env.DB.prepare("SELECT anno, mese, eur_kwh, iva FROM prezzi").all()).results.map((p) => [p.anno * 100 + p.mese, p]));
        const r = (await env.DB.prepare("SELECT inizio_utc, fine_utc, tag, tag_tipo, energia_wh FROM sessioni ORDER BY inizio_utc DESC").all()).results
          .filter((s) => ris || !(s.tag === "" || s.tag_tipo === "app"));
        const gruppi = new Map();                       // same card (or app) and same month
        for (const s of r) {
          const k = (s.tag === "" || s.tag_tipo === "app" ? "app" : s.tag) + "|" + annoMeseLocale(s.inizio_utc);
          if (!gruppi.has(k)) gruppi.set(k, []);
          gruppi.get(k).push(s);
        }
        for (const [k, lista] of gruppi) {
          const p = prz.get(+k.split("|")[1]);
          const c = costiGruppo(lista.map((s) => s.energia_wh), p ? p.eur_kwh : null, p ? p.iva : 0, k.startsWith("app|"));
          lista.forEach((s, i) => { s.costo = c[i]; });
        }
        return json(r.map((s) => ({ inizio: fmtLocale(s.inizio_utc), fine: fmtLocale(s.fine_utc),
          tag: s.tag || "(app)", nome: s.tag ? (nomeAl(storia, s.tag, s.inizio_utc) || "") : "Avviata da app", kwh: s.energia_wh / 1000,
          imp: s.costo.imp, iva: s.costo.iva, tot: s.costo.tot })));
      }
      if (req.method === "POST") {
        if (url.pathname === "/api/prezzo") {
          if (!P.prezzo) return nega();
          const b = await req.json();
          const anno = +b.anno, mese = +b.mese;
          if (!(mese >= 1 && mese <= 12) || !(anno >= 2020 && anno <= 2100)) return json({ errore: "mese/anno non validi" }, 400);
          const es = await env.DB.prepare("SELECT 1 FROM prezzi WHERE anno=? AND mese=?").bind(anno, mese).first();
          if (es) return json({ errore: "Prezzo già inserito: il mese è bloccato e non si può più modificare" }, 423);
          if (b.prezzo === null || b.prezzo === "") {
            await env.DB.prepare("DELETE FROM prezzi WHERE anno=? AND mese=?").bind(anno, mese).run();
          } else {
            const p = +b.prezzo, i = +b.iva || 0;
            if (!(p > 0 && p < 5) || !(i >= 0 && i <= 100)) return json({ errore: "prezzo o IVA non validi" }, 400);
            await env.DB.prepare("INSERT OR REPLACE INTO prezzi VALUES (?,?,?,?)").bind(anno, mese, p, i).run();
            const mail = await inviaReportPrezzo(env, anno, mese, url.origin);
            let utenti = { inviate: 0, errori: 0 };
            try { utenti = await inviaMailUtentiPrezzo(env, anno, mese, url.origin); } catch (_) { /* the price is saved anyway */ }
            return json({ ok: true, mail, utenti, destinatari: mail === "inviata" ? (await leggiDestinatari(env)).a.concat((await leggiDestinatari(env)).cc) : undefined });
          }
          return json({ ok: true });
        }
        if (["/api/scarica", "/api/ingest", "/api/importa"].includes(url.pathname) && !P.scarica) return nega();
        if (url.pathname === "/api/scarica") {
          try { return json({ ok: true, ...(await scarica(env)) }); }
          catch (e) { return json({ ok: false, errore: msgErrore(e) }, 502); }
        }
        if (url.pathname === "/api/ingest") {          // for whoever pushes the data from outside (see README)
          let b;
          const cIn = await leggiConfig(env);
          try { b = await req.json(); if (!parseStorico(String(b.storico), cIn).length && !String(b.storico).trim()) throw new Error("vuoto"); }   // empty or malformed data -> 400
          catch (_) { return json({ ok: false, errore: "Dati non validi: serve 'storico' con il testo letto dalla colonnina" }, 400); }
          return json({ ok: true, ...(await salvaScarico(env, cIn, b.storico, typeof b.tessere === "string" ? b.tessere : null)) });
        }
        if (url.pathname === "/api/importa") {
          const b = await req.json();
          try { return json({ ok: true, ...(await importaCsv(env, b.nome, b.csv)) }); }
          catch (e) { return json({ ok: false, file: b.nome, errore: msgErrore(e) }, 400); }
        }
      }
      return json({ errore: "non trovato" }, 404);
    } catch (e) {
      if (e && e.codice) return json({ errore: msgErrore(e) }, 400);                 // invalid settings: the message tells the admin what to fix
      console.error("internal error", url.pathname, e && e.stack || e);             // unexpected: details only in the Cloudflare log
      return json({ errore: "Errore interno: riprova; se si ripete avvisa l'amministratore" }, 500);
    }
  },

  async scheduled(ev, env, ctx) {
    const c = { q: 0, f: 0 }; CHI_F = c; const env2 = { ...env, DB: contaDb(env.DB, c) };
    const chiave = ev.cron === "*/5 * * * *" ? "cron ogni 5 minuti" : "cron ogni 6 ore";
    const chi = { chiave, c, fatto: false };   // the 5-minute check saves its own counts in its final write
    const fine = () => { if (!chi.fatto) registraChi(chiave, c); return salvaContatori(env).then(() => salvaChi(env, true)); };
    if (ev.cron === "*/5 * * * *") { ctx.waitUntil(verificaMalfunzionamenti(env2, Date.now(), { chi }).catch(() => {}).then(fine)); return; }   // monitoring check
    // 6 hours: settings, card names and number of charges in one DB.batch, shared by the download and the names check
    const cx = {};
    const avvio = env2.DB.batch([env2.DB.prepare("SELECT valore FROM meta WHERE chiave='config'"), env2.DB.prepare("SELECT tag, nome FROM tessere"),
      env2.DB.prepare("SELECT COUNT(*) n FROM sessioni WHERE tag_tipo IS NULL OR tag_tipo<>'viaris'")]).then(async (r) => {
      cx.c = await leggiConfig(env2, r[0].results[0] || null);
      cx.nomi = new Map(r[1].results.map((x) => [x.tag, x.nome]));
      cx.nSess = r[2].results[0].n;
      return cx.c;
    });
    ctx.waitUntil(avvio.then((cf) => (cf.auto && cf.url ? scarica(env2, cx).catch(() => { /* the error is saved in meta */ }).then(() => ripristinaNomi(env2, cx)) : null)).catch(() => {}).then(fine));
  },
};
