'use strict';
// Addon « e-portail » (Berger-Levrault) : réservations (garderie, cantine, ALSH…) et factures
// périscolaires. Modèle pour qui voudrait écrire un addon pour un autre site de réservation —
// voir le README de ce dossier (server/addons/README.md).
//
// Mosaïque garde vos identifiants (chiffrement du disque mis à part, comme le mot de passe SMTP
// déjà stocké de la même façon) : lisez le README principal, section « Modules complémentaires »,
// si vous préférez ne pas les lui confier et utiliser plutôt un script externe.
const https = require('https');
const http = require('http');
const { URL } = require('url');
const cheerio = require('cheerio');

const DAYS_BEFORE = 3;
const DAYS_AFTER = 45;

/* ───────────────────────── Petit client HTTP avec cookies, propre à cette synchronisation ─────────────────────────
   On utilise http(s) directement plutôt que fetch : fetch fusionne les en-têtes Set-Cookie multiples
   en une seule chaîne peu fiable à découper (les dates d'expiration contiennent elles-mêmes des
   virgules), alors que le module http de Node les expose déjà sous forme de tableau. */
function makeClient() {
  const jar = new Map();
  let portalHost = null; // les cookies de session ne vont qu'au portail, jamais à un autre site (voir plus bas)
  const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  function storeCookies(headers) {
    const raw = headers['set-cookie'];
    if (!raw) return;
    for (const line of raw) { const m = /^([^=]+)=([^;]*)/.exec(line); if (m) jar.set(m[1], m[2]); }
  }
  // asBuffer : corps brut (téléchargement d'un PDF) au lieu d'un texte ; maxBytes coupe un envoi trop gros.
  function rawRequest(url, { method = 'GET', headers = {}, body, asBuffer = false, maxBytes = 0 } = {}) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      if (!portalHost) portalHost = u.host;
      const sameHost = u.host === portalHost;
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request(u, { method, headers: { ...(sameHost ? { Cookie: cookieHeader() } : {}), ...headers } }, (res) => {
        if (sameHost) storeCookies(res.headers);
        const chunks = []; let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (maxBytes && size > maxBytes) { req.destroy(new Error('Réponse trop volumineuse.')); return; }
          chunks.push(c);
        });
        res.on('end', () => { const buf = Buffer.concat(chunks); resolve({ status: res.statusCode, headers: res.headers, body: asBuffer ? buf : buf.toString('utf8') }); });
        res.on('error', reject);
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }
  async function request(url, opts = {}, redirects = 0) {
    const res = await rawRequest(url, opts);
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location && redirects < 6) {
      const next = new URL(res.headers.location, url);
      // Jamais de repli vers http:// en cours de route (le PDF d'une facture transiterait en clair).
      if (new URL(url).protocol === 'https:' && next.protocol !== 'https:') throw new Error('Redirection non sécurisée refusée.');
      return request(next.toString(), { method: 'GET', asBuffer: opts.asBuffer, maxBytes: opts.maxBytes }, redirects + 1);
    }
    return res;
  }
  return { request };
}

/* ───────────────────────── Connexion ─────────────────────────
   Formulaire classique « Spring Security » : champs j_username/j_password + un jeton CSRF (en
   paramètre de formulaire ET en en-tête X-CSRF-TOKEN), dont le nom et la valeur sont embarqués
   dans la page d'accueil (variable JS ou champ caché selon les tenants). */
function extractVar(html, name) {
  const m = new RegExp(`${name}\\s*[:=]\\s*["']([^"']+)["']`).exec(html);
  return m ? m[1] : null;
}

async function login(client, baseUrl, username, password) {
  const accueilUrl = `${baseUrl}/accueil`;
  const page = await client.request(accueilUrl);
  const $ = cheerio.load(page.body);

  const csrfToken = extractVar(page.body, 'csrfToken') || $('input[name*="csrf"]').attr('value');
  const csrfParam = extractVar(page.body, 'csrfParameterName') || $('input[name*="csrf"]').attr('name') || '_csrf';
  let loginUrl = extractVar(page.body, 'localLoginURL');
  if (!loginUrl) {
    const form = $('form').filter((_, f) => $(f).find('input[name="j_username"]').length > 0).first();
    loginUrl = form.attr('action');
  }
  if (!csrfToken || !loginUrl) {
    throw new Error("Jeton CSRF ou URL de connexion introuvables sur la page d'accueil du portail — sa structure a peut-être changé (voir server/addons/README.md).");
  }
  loginUrl = new URL(loginUrl, accueilUrl).toString();

  const form = new URLSearchParams();
  form.set('j_username', username);
  form.set('j_password', password);
  form.set(csrfParam, csrfToken);

  const res = await client.request(loginUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-CSRF-TOKEN': csrfToken },
    body: form.toString(),
  });

  if (/name=["']j_username["']/.test(res.body)) {
    throw new Error('Connexion refusée par le portail — vérifiez l\'identifiant et le mot de passe. '
      + 'Si une double authentification (SMS, e-mail, application) est activée sur ce compte, elle ne peut pas être gérée automatiquement : '
      + 'désactivez-la pour ce compte si le portail le permet.');
  }
}

/* ───────────────────────── Réservations ─────────────────────────
   La page de planning embarque une fonction getEventsList() entière dans son HTML (pas un vrai
   appel JSON séparé) : elle remplit un tableau au fil d'instructions (`events.push(...)`) plutôt
   que de renvoyer un littéral [...] tout fait. On extrait donc le CODE de la fonction (en comptant
   les accolades pour trouver où elle se termine, le nom de la variable interne n'étant pas garanti),
   puis on l'exécute et on l'appelle (sans risque : c'est une page de notre propre session
   authentifiée, pas un contenu tiers non fiable). */
function extractFunctionSource(html, name) {
  const start = new RegExp(`function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`).exec(html);
  if (!start) return null;
  let i = start.index + start[0].length;
  let depth = 1;
  while (depth > 0 && i < html.length) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') depth--;
    i++;
  }
  return depth === 0 ? html.slice(start.index, i) : null;
}

// Exécute le getEventsList() embarqué dans le HTML d'une page de planning (voir ci-dessus).
function parseEventsList(html) {
  const src = extractFunctionSource(html, 'getEventsList');
  if (!src) {
    throw new Error("Fonction getEventsList() introuvable sur /activites/planning — la page a changé de structure (voir server/addons/README.md).");
  }
  let raw;
  try {
    const fn = new Function(`return (${src});`)();
    raw = fn();
  } catch (e) {
    throw new Error(`Le contenu de getEventsList() n'a pas pu être exécuté : ${e.message}`);
  }
  return Array.isArray(raw) ? raw : [];
}

async function fetchReservations(client, baseUrl) {
  const res = await client.request(`${baseUrl}/activites/planning`);
  return { events: parseEventsList(res.body), html: res.body };
}

/* Fenêtres plus lointaines. La page /activites/planning ne contient que ~6 semaines autour de la date
   affichée (formulaire « defaultDate », celui qu'utilise le calendrier du portail quand on navigue de
   semaine en semaine) — mais le portail ouvre les vacances (hiver, printemps, été…) bien plus tôt que
   ça. Sans regarder plus loin, on ne verrait l'ouverture que quelques semaines avant les vacances,
   donc très tard. On rejoue donc le formulaire de filtre du calendrier avec une autre date : c'est
   une simple consultation (aucune réservation n'est créée ni modifiée). */
const AHEAD_STEP_DAYS = 28;
const AHEAD_MAX_DAYS = 400;
const AHEAD_PAUSE_MS = 300;

function planningFormFields(html, baseUrl) {
  const $ = cheerio.load(html);
  const form = $('form').filter((_, f) => /\/activites\/planning\/?$/.test(($(f).attr('action') || '').split('?')[0])).first();
  if (!form.length) return null;
  const params = new URLSearchParams();
  form.find('input[name]').each((_, el) => {
    const type = ($(el).attr('type') || 'text').toLowerCase();
    if ((type === 'checkbox' || type === 'radio') && $(el).attr('checked') === undefined) return;
    params.append($(el).attr('name'), $(el).attr('value') || '');
  });
  if (!params.has('defaultDate')) return null;
  return { action: new URL(form.attr('action'), `${baseUrl}/activites/planning`).toString(), params };
}

const frFormDate = (d) => `${d.getDate()}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;

async function fetchAheadEvents(client, baseUrl, firstHtml, sleepMs = AHEAD_PAUSE_MS) {
  const base = planningFormFields(firstHtml, baseUrl);
  if (!base) throw new Error("Formulaire du calendrier introuvable sur /activites/planning (le portail a peut-être changé).");
  const csrf = base.params.get('_csrf') || '';
  const today = new Date(); today.setHours(12, 0, 0, 0);
  const events = [];
  for (let offset = AHEAD_STEP_DAYS; offset <= AHEAD_MAX_DAYS; offset += AHEAD_STEP_DAYS) {
    const day = new Date(today); day.setDate(day.getDate() + offset);
    const params = new URLSearchParams(base.params);
    params.set('defaultDate', frFormDate(day));
    const res = await client.request(base.action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(csrf ? { 'X-CSRF-TOKEN': csrf } : {}) },
      body: params.toString(),
    });
    if (res.status !== 200) throw new Error(`le portail a répondu ${res.status}`);
    const list = parseEventsList(res.body);
    // Fin de l'année scolaire du portail : plus rien au-delà, inutile de continuer à demander.
    if (!list.length) break;
    events.push(...list);
    await sleep(sleepMs);
  }
  return events;
}

// La page de planning liste TOUTES les activités auxquelles l'enfant est inscrit pour chaque
// créneau — y compris celles qu'on n'a pas réservées ce jour-là (visibles en gris, « Non réservé »)
// et une variante « ... HORS DELAI » de chaque activité (demande tardive), qu'on ait réservé ou
// non. Seul le champ etatPresence dit si CE jour précis a réellement été réservé :
//   - "RESERVATION_OK" (ou toute variante préfixée "RESERVATION") : réservé — coche verte sur le
//     portail.
//   - "INSCRIPTION_OK" : simplement inscrit à l'activité, mais rien réservé pour ce jour — ne doit
//     surtout pas remonter comme une réservation (c'était le bug : tout remontait, y compris les
//     dizaines de créneaux "Non réservé" de chaque semaine).
function isReserved(e) {
  return /^RESERVATION/i.test(String(e.etatPresence || e.statut || ''));
}

function normalizeReservation(e) {
  const start = String(e.start || '');
  const end = e.end ? String(e.end) : '';
  return {
    child: String(e.individu || e.individuNom || '').trim(),
    title: String(e.title || e.libelle || 'Réservation périscolaire').trim(),
    date: start.slice(0, 10),
    start_time: /T\d{2}:\d{2}/.test(start) ? start.slice(11, 16) : null,
    end_time: /T\d{2}:\d{2}/.test(end) ? end.slice(11, 16) : null,
    status: e.etatPresence || e.statut || null,
    source: 'eportail',
    external_id: String(e.id != null ? e.id : `${e.idActivite || ''}-${start}`),
  };
}

// Détection RÉELLE (pas une estimation) du moment où un créneau (vacances/ALSH en particulier)
// devient réservable : un créneau pas encore ouvert à la réservation n'apparaît PAS DU TOUT dans
// getEventsList() — il n'y a pas de champ "fermé", juste une absence totale — alors qu'un créneau
// déjà visible mais pas encore réservé (statut INSCRIPTION_OK) porte isOuvert=true. Vérifié en
// direct sur un vrai créneau de vacances (Toussaint) : voir server/addons/README.md. On remonte donc
// tous les créneaux actuellement "ouverts", pour que le serveur se souvienne de ceux déjà aperçus
// (table seen_open_slots) — la première apparition d'un créneau ALSH pour une date de vacances donnée
// EST l'ouverture des réservations pour cette période.
// Créneaux « ouverts » au sens du portail (isOuvert===true) : ils ne disent PAS que les réservations sont
// ouvertes — le portail affiche des créneaux ALSH pour toute l'année alors que seule la période annoncée
// par la commune est réservable (voir extractReservableWindows). Conservé pour les addons/imports qui
// fournissent openSlots, mais plus utilisé par la notification « vacances réservables ».
function extractOpenSlots(events) {
  return events.filter((e) => e.isOuvert === true).map((e) => ({
    child: String(e.individu || e.individuNom || '').trim(),
    title: String(e.title || e.libelle || '').trim(),
    date: String(e.start || '').slice(0, 10),
  })).filter((s) => s.child && s.title && s.date);
}

// La SEULE indication fiable de la période réellement réservable : quand une demande tombe en dehors, le
// portail la refuse automatiquement et écrit la période dans le commentaire du créneau
// (« Refus auto: la date demandée est en dehors de la période réservable (du 22-02-2027 au 05-03-2027) »).
// Rien dans le planning ne la donne avant qu'une demande ait été tentée (vérifié : un créneau d'avril,
// d'été et un créneau d'hiver réservable sont identiques dans getEventsList()).
function extractReservableWindows(events) {
  const seen = new Set();
  const out = [];
  for (const e of events) {
    const m = /p[ée]riode r[ée]servable\s*\(du (\d{2})-(\d{2})-(\d{4}) au (\d{2})-(\d{2})-(\d{4})\)/i.exec(String(e.commentaire || ''));
    if (!m) continue;
    const from = `${m[3]}-${m[2]}-${m[1]}`;
    const to = `${m[6]}-${m[5]}-${m[4]}`;
    if (from > to || seen.has(`${from}|${to}`)) continue;
    seen.add(`${from}|${to}`);
    out.push({ from, to });
  }
  return out;
}

function windowBounds() {
  const now = new Date(); now.setHours(0, 0, 0, 0);
  const min = new Date(now); min.setDate(min.getDate() - DAYS_BEFORE);
  const max = new Date(now); max.setDate(max.getDate() + DAYS_AFTER);
  const ymd = (d) => d.toISOString().slice(0, 10);
  return { min, max, from: ymd(min), to: ymd(max) };
}
function withinWindow(dateStr) {
  if (!dateStr) return false;
  const d = new Date(`${dateStr}T00:00:00`);
  const { min, max } = windowBounds();
  return d >= min && d <= max;
}

/* ───────────────────────── Factures ─────────────────────────
   Tableau HTML classique, paginé. On repère les colonnes par leur intitulé plutôt que par leur
   position, pour tenir si l'ordre des colonnes diffère d'une commune à l'autre. */
function parseFrDate(s) {
  const m = /(\d{2})\/(\d{2})\/(\d{4})/.exec(s || '');
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}
function parseAmount(s) {
  const m = /([\d\s]+[.,]\d{2})/.exec(s || '');
  return m ? Number(m[1].replace(/\s/g, '').replace(',', '.')) : null;
}

// Ignore les accents pour comparer les intitulés de colonnes ("Echéance" sans accent sur le E
// mais avec un accent sur le é, par exemple) plutôt que de devoir lister toutes les variantes.
const stripAccents = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

async function fetchInvoices(client, baseUrl, circleId) {
  const items = [];
  for (let page = 0; page < 50; page++) {
    // pageNumber est 0-indexé (observé sur un portail réel) ; pageSize élevé pour limiter le nombre de requêtes.
    const url = `${baseUrl}/espace_facturation/historique?pageNumber=${page}&pageSize=50`;
    const res = await client.request(url);
    const $ = cheerio.load(res.body);
    const table = $('table').first();
    if (!table.length) break;

    const headerCells = table.find('thead th').length ? table.find('thead th') : table.find('tr').first().find('th,td');
    const headers = headerCells.map((_, th) => stripAccents($(th).text().trim())).get();
    const col = (names) => headers.findIndex((h) => names.some((n) => h.includes(stripAccents(n))));
    const idx = { date: col(['date']), number: col(['numero', 'n°', 'facture']), due: col(['echeance']), amount: col(['montant']), status: col(['statut', 'etat']) };

    const rows = table.find('tbody tr').toArray();
    if (!rows.length) break;
    for (const tr of rows) {
      const cells = $(tr).find('td').map((_, td) => $(td).text().trim()).get();
      if (!cells.length) continue;
      // Lien « Voir/Télécharger » de la ligne : /espace_facturation/downloadFacture?idfact=… (redirige
      // vers un stockage externe qui sert le PDF — voir fetchInvoiceFile).
      const href = $(tr).find('a[href*="downloadFacture"]').first().attr('href');
      let downloadUrl = null;
      try { downloadUrl = href ? new URL(href, url).toString() : null; } catch { downloadUrl = null; }
      items.push({
        download_url: downloadUrl,
        label: 'Facture périscolaire',
        number: idx.number >= 0 ? cells[idx.number] : '',
        date: idx.date >= 0 ? parseFrDate(cells[idx.date]) : null,
        due_date: idx.due >= 0 ? parseFrDate(cells[idx.due]) : null,
        amount: idx.amount >= 0 ? parseAmount(cells[idx.amount]) : null,
        status: idx.status >= 0 ? cells[idx.status] : null,
        source: 'eportail',
        external_id: (idx.number >= 0 && cells[idx.number]) || null,
        ...(circleId ? { circle_id: Number(circleId) } : {}),
      });
    }
  }
  return items;
}

const INVOICE_MAX_BYTES = 25 * 1024 * 1024;
const MAX_INVOICE_DOWNLOADS = 15; // par synchronisation : le reste suit à la suivante, sans surcharger le portail
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Télécharge le PDF d'une facture avec la session ouverte. Le lien du portail redirige vers un stockage
// externe (adresse signée) : les cookies de session ne lui sont pas envoyés. On vérifie que c'est bien
// un PDF (en-tête %PDF-) ; sinon on renvoie null — une facture sans PDF reste utilisable, on réessaiera.
async function fetchInvoiceFile(client, downloadUrl) {
  const res = await client.request(downloadUrl, { asBuffer: true, maxBytes: INVOICE_MAX_BYTES });
  if (res.status !== 200 || !Buffer.isBuffer(res.body) || res.body.slice(0, 5).toString() !== '%PDF-') return null;
  return res.body;
}

/* ───────────────────────── Historique profond des réservations ─────────────────────────
   La page de planning (fetchReservations ci-dessus) ne remonte que quelques semaines — c'est une
   limite du portail, pas de Mosaïque (voir server/addons/README.md). « Mes demandes » (menu Mon
   espace citoyen), elle, garde la trace de CHAQUE demande de réservation jamais faite, avec son
   statut final — vérifié en direct : remonte à plusieurs années. C'est un parcours volontairement
   séparé de sync() : une requête par demande acceptée (donc potentiellement des centaines au premier
   passage), réservé au déclenchement manuel et toujours en tâche de fond (voir runAddonHistory dans
   server/index.js), avec une pause entre chaque requête pour rester correct avec le serveur de la
   mairie. sinceRef permet de ne reprendre que ce qui est nouveau depuis le dernier parcours complet
   (la liste est triée du plus récent au plus ancien : on s'arrête dès qu'on retombe sur une référence
   déjà couverte). */
function addDaysISO(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

// « BOURY Léopold » → « Léopold » : le nom de famille est le ou les mots tout en majuscules
// (accents compris), le reste est le prénom — pas besoin de connaître l'ordre des enfants,
// Mosaïque ne retient que le prénom (voir child dans normalizeReservation ci-dessus).
function childGivenNameFromLegend(legend) {
  const m = /:\s*(.+)$/.exec(legend || '');
  const full = (m ? m[1] : legend || '').trim();
  const tokens = full.split(/\s+/).filter(Boolean);
  const given = tokens.filter((t) => !/^[A-ZÀÂÄÇÉÈÊËÎÏÔŒÙÛÜŸ-]+$/.test(t));
  return (given.length ? given : tokens).join(' ').trim();
}

// Page détail d'une demande (/demandeDetail/:ref) : structure stable (champs « Structure »,
// « Activité », « Date de début », « Date de fin » dans des .form-group, et une frise d'étapes dont
// la DERNIÈRE (dans l'ordre du DOM, qu'elle soit affichée à gauche ou à droite) donne le statut final
// — une demande acceptée puis annulée plus tard porterait par exemple une 3e étape). Une demande peut
// couvrir plusieurs jours d'affilée (ex. une semaine de vacances réservée en une fois) : on crée alors
// une entrée par jour, comme le ferait une suite de réservations individuelles.
function parseDemandeDetail(html, ref) {
  const $ = cheerio.load(html);
  const legend = $('legend.alpacaBL').first().text().trim();
  const child = childGivenNameFromLegend(legend);
  const fields = {};
  $('.alpaca-container-item .form-group').each((_, el) => {
    const label = stripAccents($(el).find('.control-label').first().text().trim());
    const value = $(el).children('div').first().text().trim();
    if (label) fields[label] = value;
  });
  const statutBlocks = $('.containerH h4 i').toArray().map((el) => $(el).text().trim());
  const lastStatut = statutBlocks.length ? statutBlocks[statutBlocks.length - 1] : '';
  if (!/accept/i.test(lastStatut)) return []; // refusée/annulée/encore en cours : pas une réservation confirmée
  const activite = fields['activite'];
  const dateDebut = parseFrDate(fields['date de debut']);
  const dateFin = parseFrDate(fields['date de fin']) || dateDebut;
  if (!child || !activite || !dateDebut) return [];
  const items = [];
  for (let d = dateDebut; d <= dateFin; d = addDaysISO(d, 1)) {
    items.push({
      child, title: activite, date: d, start_time: null, end_time: null,
      status: 'RESERVATION_OK', source: 'eportail_demande', external_id: `${ref}-${d}`,
    });
  }
  return items;
}

async function syncHistory(config, { sinceRef = 0, onProgress, onBatch, sleepMs = 500 } = {}) {
  const baseUrl = String(config.url || '').trim().replace(/\/+$/, '');
  if (!baseUrl || !config.username || !config.password) {
    throw new Error('Adresse du portail, identifiant et mot de passe requis.');
  }
  const client = makeClient();
  await login(client, baseUrl, config.username, config.password);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let page = 0;
  let processed = 0;
  let total = null;
  let newestRef = 0;
  let reachedEnd = false;
  while (true) {
    const url = `${baseUrl}/demandes?typeDemande=resa&pageNumber=${page}&sortField=d.dateDemande&sortDirection=Desc`;
    const res = await client.request(url);
    const $ = cheerio.load(res.body);
    if (total == null) {
      const m = /\(([\d\s]+)\s*R[ée]sultats\)/.exec($('body').text());
      if (m) total = Number(m[1].replace(/\s/g, ''));
    }
    const rows = $('table tbody tr').toArray();
    if (!rows.length) { reachedEnd = true; break; }

    let hitKnown = false;
    const batch = [];
    for (const tr of rows) {
      const href = $(tr).find('a[href*="/demandeDetail/"]').attr('href') || '';
      const ref = Number((/\/demandeDetail\/(\d+)/.exec(href) || [])[1]);
      if (!ref) continue;
      if (ref <= sinceRef) { hitKnown = true; break; }
      if (!newestRef) newestRef = ref; // la 1re ligne rencontrée est forcément la plus récente (tri desc)
      processed++;
      const statut = $(tr).find('td[data-name="Statut"]').text().trim();
      if (/accept/i.test(statut)) {
        await sleep(sleepMs);
        const detail = await client.request(`${baseUrl}/demandeDetail/${ref}`);
        batch.push(...parseDemandeDetail(detail.body, ref));
      }
      if (onProgress) onProgress({ processed, total });
    }
    if (batch.length && onBatch) onBatch(batch);
    if (hitKnown) break;
    page++;
    await sleep(sleepMs);
  }
  return { newestRef, totalApprox: total, processed, reachedEnd };
}

module.exports = {
  id: 'eportail',
  label: 'e-portail (Berger-Levrault) — garderie, cantine, ALSH',
  fields: [
    { key: 'url', label: 'Adresse du portail', type: 'text', placeholder: 'https://portail.exemple.fr/VotreCommune' },
    { key: 'username', label: 'Identifiant', type: 'text' },
    { key: 'password', label: 'Mot de passe', type: 'password' },
    { key: 'circle', label: 'Cercle pour les factures (facultatif si un seul cercle)', type: 'circle' },
  ],
  // ctx.needsInvoiceFile(facture) (fourni par Mosaïque, facultatif) : dit si le PDF de cette facture
  // manque encore, pour ne télécharger que ce qu'on n'a pas déjà.
  async sync(config, ctx = {}) {
    const baseUrl = String(config.url || '').trim().replace(/\/+$/, '');
    if (!baseUrl || !config.username || !config.password) {
      throw new Error('Adresse du portail, identifiant et mot de passe requis.');
    }
    const client = makeClient();
    await login(client, baseUrl, config.username, config.password);
    const { events: rawEvents, html: planningHtml } = await fetchReservations(client, baseUrl);
    const reservations = rawEvents.filter(isReserved).map(normalizeReservation)
      .filter((r) => r.child && r.date && withinWindow(r.date));
    // Période réellement réservable (annoncée dans les refus automatiques) : on la cherche aussi dans les
    // fenêtres lointaines du planning, une demande refusée pouvant porter sur avril ou l'été. Si le
    // balayage lointain échoue, on garde au moins la fenêtre par défaut plutôt que de tout perdre.
    let aheadEvents = [];
    try { aheadEvents = await fetchAheadEvents(client, baseUrl, planningHtml); }
    catch (e) { console.warn(`[e-portail] créneaux lointains non lus (${e.message})`); }
    const reservableWindows = extractReservableWindows([...rawEvents, ...aheadEvents]);
    const invoices = (await fetchInvoices(client, baseUrl, config.circle)).filter((i) => i.date && i.number && i.amount != null);
    if (typeof ctx.needsInvoiceFile === 'function') {
      let done = 0;
      for (const inv of invoices) {
        if (done >= MAX_INVOICE_DOWNLOADS) break;
        if (!inv.download_url || !ctx.needsInvoiceFile(inv)) continue;
        done++;
        try {
          const data = await fetchInvoiceFile(client, inv.download_url);
          if (data) inv.file_data = data;
          else console.warn(`[e-portail] facture ${inv.number} : le lien n'a pas renvoyé de PDF`);
        } catch (e) { console.warn(`[e-portail] facture ${inv.number} : téléchargement impossible (${e.message})`); }
        await sleep(500);
      }
    }
    // Fenêtre couverte par cette synchronisation : permet au serveur de supprimer les réservations
    // devenues obsolètes (annulées depuis, ou — avant la correction du filtre ci-dessus —
    // importées par erreur alors qu'elles n'étaient en fait pas réservées).
    const { from, to } = windowBounds();
    return { reservations, invoices, reservableWindows, reservationsWindow: { source: 'eportail', from, to } };
  },
  syncHistory,
  // Exports supplémentaires réservés aux tests (voir test/smoke.js, même convention que _parseRows
  // dans server/holidays.js) : permettent de vérifier l'analyse du HTML sans dépendre du réseau.
  _parseDemandeDetail: parseDemandeDetail,
  _childGivenNameFromLegend: childGivenNameFromLegend,
  _extractOpenSlots: extractOpenSlots,
  _extractReservableWindows: extractReservableWindows,
  _planningFormFields: planningFormFields,
  _fetchAheadEvents: fetchAheadEvents,
  _makeClient: makeClient,
  _fetchInvoiceFile: fetchInvoiceFile,
};
