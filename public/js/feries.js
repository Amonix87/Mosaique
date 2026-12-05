// Jours fériés en France métropolitaine (fonctions pures, sans dépendance) : les 11 jours fériés légaux,
// dont ceux qui dépendent de Pâques. Il n'y a pas d'école ces jours-là.

const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

// Dimanche de Pâques (calendrier grégorien, algorithme dit « anonyme » de Meeus/Jones/Butcher).
export function easterSunday(y) {
  const a = y % 19; const b = Math.floor(y / 100); const c = y % 100;
  const d = Math.floor(b / 4); const e = b % 4; const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3); const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4); const k = c % 4; const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return iso(y, month, day);
}

function plusDays(s, n) {
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return iso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function publicHolidays(y) {
  const easter = easterSunday(y);
  return [
    { date: iso(y, 1, 1), name: "Jour de l'an" },
    { date: plusDays(easter, 1), name: 'Lundi de Pâques' },
    { date: iso(y, 5, 1), name: 'Fête du travail' },
    { date: iso(y, 5, 8), name: 'Victoire 1945' },
    { date: plusDays(easter, 39), name: 'Ascension' },
    { date: plusDays(easter, 50), name: 'Lundi de Pentecôte' },
    { date: iso(y, 7, 14), name: 'Fête nationale' },
    { date: iso(y, 8, 15), name: 'Assomption' },
    { date: iso(y, 11, 1), name: 'Toussaint' },
    { date: iso(y, 11, 11), name: 'Armistice 1918' },
    { date: iso(y, 12, 25), name: 'Noël' },
  ].sort((a, b) => a.date.localeCompare(b.date));
}

// Jours fériés entre deux dates incluses (AAAA-MM-JJ), sur une ou plusieurs années.
export function publicHolidaysBetween(from, to) {
  const out = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) {
    for (const p of publicHolidays(y)) if (p.date >= from && p.date <= to) out.push(p);
  }
  return out;
}

// Jour travaillé pour une personne, selon ses réglages (jours de la semaine : 0 = dimanche … 6 = samedi).
export function isWorkDay(date, profile, holidayDates) {
  const [y, m, d] = date.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  if (!profile.work_days.includes(dow)) return false;
  if (!profile.works_public_holidays && holidayDates.has(date)) return false;
  return true;
}

// Nombre de jours travaillés couverts par un congé (dates incluses).
export function workDaysIn(from, to, profile) {
  const hol = new Set(publicHolidaysBetween(from, to).map((p) => p.date));
  let n = 0;
  for (let d = from; d <= to; d = plusDays(d, 1)) if (isWorkDay(d, profile, hol)) n++;
  return n;
}
