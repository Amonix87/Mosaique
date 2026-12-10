'use strict';
/* Aides pures de la notification « vacances réservables » (voir maybeSendHolidayNotices dans index.js),
   isolées pour pouvoir être testées sans serveur ni base. */

// Toutes les périodes de vacances à venir pour une zone — pas seulement la prochaine : les réservations
// d'une période (Hiver) ouvrent bien avant que la précédente (Noël) ne commence, et c'est à ce moment-là
// qu'on veut prévenir. L'été est inclus, découpé en juillet et août. On ne regarde pas au-delà d'un an.
function upcomingPeriods(periods, zone, todayStr, maxDays = 400) {
  const limit = new Date(Date.parse(`${todayStr}T00:00:00Z`) + maxDays * 86400000).toISOString().slice(0, 10);
  const out = [];
  for (const p of periods) {
    if (!p.zones.includes(zone) || p.start <= todayStr || p.start > limit) continue;
    if (p.name === 'Été') out.push(...summerParts(p)); else out.push(p);
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

// L'été dure deux mois et le centre de loisirs n'ouvre pas forcément tout d'un coup : on le surveille mois par
// mois (« Été (juillet) », « Été (août) »), pour prévenir aussi quand août ouvre après juillet. La fin de
// période est exclusive, comme dans le calendrier des vacances.
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
function summerParts(p) {
  const parts = [];
  let start = p.start;
  while (start < p.end) {
    const [y, m] = start.split('-').map(Number);
    const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const end = nextMonth < p.end ? nextMonth : p.end;
    parts.push({ ...p, name: `Été (${MONTHS[m - 1]})`, start, end });
    start = end;
  }
  return parts;
}

// « Vacances de Noël », « Vacances d'hiver », « Vacances de la Toussaint », « Vacances de printemps ».
function vacancesLabel(name) {
  const n = String(name || '').trim();
  if (/^toussaint$/i.test(n)) return 'Vacances de la Toussaint';
  if (/^noël$|^noel$/i.test(n)) return 'Vacances de Noël';
  if (/^[aeiouyéèh]/i.test(n)) return `Vacances d'${n.charAt(0).toLowerCase()}${n.slice(1)}`;
  return `Vacances de ${n.charAt(0).toLowerCase()}${n.slice(1)}`;
}

// Première et dernière date où un créneau de centre de loisirs est ouvert, pour dire « de telle date à
// telle date » (ce que le portail propose réellement, qui peut être plus court que la période entière).
const ALSH_TITLE = /alsh|loisirs|journee|journée/i;
function openWindow(slots) {
  const dates = slots.filter((s) => ALSH_TITLE.test(s.title)).map((s) => s.date).sort();
  return dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null;
}

// Portion d'une période de vacances (fin exclusive) couverte par les périodes réservables annoncées par le
// portail ([{from,to}], fins incluses) : « de telle date à telle date ». null si aucune ne la touche.
function reservableWithin(windows, period) {
  const lastDay = new Date(Date.parse(`${period.end}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const hits = (windows || []).filter((w) => w.from <= lastDay && w.to >= period.start);
  if (!hits.length) return null;
  const from = hits.map((w) => (w.from > period.start ? w.from : period.start)).sort()[0];
  const to = hits.map((w) => (w.to < lastDay ? w.to : lastDay)).sort().pop();
  return { from, to };
}

module.exports = { upcomingPeriods, vacancesLabel, openWindow, reservableWithin, ALSH_TITLE };
