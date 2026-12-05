// Congés des adultes (bêta) : calendrier en couches (vacances scolaires, garde des enfants partagés, congés)
// et saisie des congés avec statut, type, congé imposé et visibilité. Voir server/leaves.js pour les règles
// de visibilité et le cloisonnement de la bêta.
import { h, icon, state, get, post, put, del, act, toast, formModal, confirmBox, opt, onRefresh, pageHead, emptyState, today, ymd, addDays, toDate, fmtDayY, fmtMonth, userById, userName, mount, append, modal } from './core.js';
import { publicHolidaysBetween, isWorkDay, workDaysIn } from './feries.js';

export const STATUS_LABELS = { wish: 'Souhaité', requested: 'Demandé', approved: 'Validé', refused: 'Refusé' };
export const KIND_LABELS = { cp: 'CP', rtt: 'RTT', other: 'Autre' };
const STATUS_RANK = { approved: 3, requested: 2, wish: 1, refused: 0 };
const DOW = ['D', 'L', 'M', 'M', 'J', 'V', 'S'];
const DOW_LONG = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];
const DEFAULT_PROFILE = { work_days: [1, 2, 3, 4, 5], works_public_holidays: false };

let year = null;
let view = null; // 'holidays' (vacances scolaires seulement) | 'year'
let showCustody = true;

const isNarrow = () => window.matchMedia && window.matchMedia('(max-width: 720px)').matches;
const lastDay = (p) => addDays(p.end, -1); // dans les données de vacances, `end` est le jour de la reprise
const periodLabel = (a, b) => (a === b ? fmtDayY(a) : `du ${fmtDayY(a)} au ${fmtDayY(b)}`);

export async function conges(root) {
  if (year === null) { const now = new Date(); year = now.getMonth() === 11 ? now.getFullYear() + 1 : now.getFullYear(); }
  if (view === null) view = isNarrow() ? 'holidays' : 'year';
  let leaves = []; let nights = []; let holidays = []; let people = []; let kidsNS = []; let kidsShared = []; let feries = []; let ferieSet = new Set();

  const betaBox = h('div');
  const controls = h('div', { class: 'stack' });
  const calBox = h('div', { class: 'stack big' });
  const listBox = h('section', { class: 'card' });
  const workBox = h('section', { class: 'card' });
  const kidsBox = h('section', { class: 'card' });
  append(root, pageHead('Congés', h('button', { class: 'btn primary', onclick: () => leaveForm(null) }, icon('plus', 16), 'Ajouter un congé')),
    betaBox, controls, calBox, listBox, kidsBox, workBox);

  const zones = () => { const z = [...new Set(state.children.map((c) => c.zone).filter(Boolean))].sort(); return z.length ? z : ['B']; };
  const gardeKids = () => state.children.filter((c) => c.shared_custody);

  let seq = 0;
  async function load() {
    const my = ++seq;
    // Les vacances de Noël débordent sur l'année voisine : on charge aussi quelques jours avant et après.
    const from = addDays(`${year}-01-01`, -20); const to = addDays(`${year}-12-31`, 12);
    const [l, n, p, k, ...hol] = await Promise.all([
      get(`/leaves?from=${from}&to=${to}`), get(`/custody?from=${from}&to=${to}`), get('/leaves/people'), get(`/leaves/children?from=${from}&to=${to}`),
      ...zones().map((z) => get(`/holidays?zone=${z}`)),
    ]);
    if (my !== seq) return;
    leaves = l; nights = n; people = p; kidsNS = k.filter((x) => !x.shared); kidsShared = k.filter((x) => x.shared);
    // Une même période de vacances commune à plusieurs zones n'apparaît qu'une fois.
    const seen = new Map();
    for (const r of hol) {
      for (const per of r.periods) {
        if (lastDay(per) < `${year}-01-01` || per.start > `${year}-12-31`) continue;
        const key = `${per.name}|${per.start}|${per.end}`;
        if (!seen.has(key)) seen.set(key, { ...per, zones: [] });
        seen.get(key).zones.push(r.zone);
      }
    }
    holidays = [...seen.values()].sort((a, b) => a.start.localeCompare(b.start));
    feries = publicHolidaysBetween(from, to);
    ferieSet = new Set(feries.map((f) => f.date));
    draw();
  }

  // Adultes affichés : moi, mon foyer, les personnes pour qui je peux saisir, puis toute personne dont un
  // congé m'est visible.
  function adults() {
    const ids = [];
    const add = (id) => { if (id && !ids.includes(id)) ids.push(id); };
    people.forEach((p) => add(p.id));
    leaves.forEach((l) => add(l.owner_id));
    return ids.map((id) => userById(id) || { id, name: userName(id), color: '#9AA1B2' });
  }

  function draw() {
    mount(betaBox, state.settings.leaves && state.settings.leaves.beta ? h('section', { class: 'card lv-beta' },
      h('div', { class: 'row between center wrap gap' },
        h('div', null, h('span', { class: 'tag pending' }, 'Bêta'), ' ',
          h('span', { class: 'muted' }, "Seules les personnes choisies par l'administrateur voient cette page. Vos essais n'apparaissent nulle part ailleurs.")),
        h('button', { class: 'btn small', onclick: async () => {
          if (!(await confirmBox('Supprimer tous les congés que vous avez saisis vous-même (pour vous ou pour quelqu\'un d\'autre) ?', 'Tout effacer'))) return;
          act(async () => { const r = await post('/leaves/clear-mine'); toast(`${r.deleted} congé(s) supprimé(s)`); load(); });
        } }, 'Effacer mes données de test'))) : null);

    mount(controls,
      h('div', { class: 'cal-nav' },
        h('button', { class: 'icon-btn', 'aria-label': 'Année précédente', onclick: () => { year--; load(); } }, icon('left')),
        h('h2', { class: 'cal-title' }, String(year)),
        h('button', { class: 'icon-btn', 'aria-label': 'Année suivante', onclick: () => { year++; load(); } }, icon('right'))),
      h('div', { class: 'chips', role: 'group', 'aria-label': 'Affichage' },
        [['holidays', 'Vacances scolaires'], ['year', "Toute l'année"]].map(([v, label]) => h('button', {
          type: 'button', class: 'chip' + (view === v ? ' on' : ''), 'aria-pressed': view === v, onclick: () => { view = v; draw(); },
        }, label)),
        gardeKids().length ? h('button', { type: 'button', class: 'chip' + (showCustody ? ' on' : ''), 'aria-pressed': showCustody, onclick: () => { showCustody = !showCustody; draw(); } }, 'Garde') : null),
      legend());

    const blocks = view === 'holidays'
      ? [...holidays.map((p) => ({ title: `${p.name}${zones().length > 1 ? ` (zone ${p.zones.join(', ')})` : ''}`, sub: periodLabel(p.start, lastDay(p)), from: p.start, to: lastDay(p) })), ...ferieBlocks()]
        .sort((a, b) => a.from.localeCompare(b.from))
      : Array.from({ length: 12 }, (_, m) => ({ title: fmtMonth(year, m).replace(/^./, (c) => c.toUpperCase()), from: ymd(new Date(year, m, 1)), to: ymd(new Date(year, m + 1, 0)) }));
    mount(calBox, blocks.length ? blocks.map(block) : emptyState(`Aucune période de vacances scolaires connue pour ${year}.`));
    drawList();
    drawKids();
    drawWork();
  }

  function legend() {
    const sw = (cls, label) => h('span', { class: 'lv-legend-item' }, h('span', { class: `lv-swatch ${cls}`, style: { '--c': state.me.user.color } }), label);
    return h('div', { class: 'lv-legend' }, sw('approved', 'Validé'), sw('requested', 'Demandé'), sw('wish', 'Souhaité'),
      sw('approved imposed', 'Imposé'), h('span', { class: 'lv-legend-item' }, h('span', { class: 'lv-swatch hol' }), 'Vacances scolaires et jours fériés'),
      h('span', { class: 'lv-legend-item' }, h('span', { class: 'lv-swatch off' }), 'Non travaillé'),
      kidsNS.length || kidsShared.length ? [
        h('span', { class: 'lv-legend-item' }, h('span', { class: 'lv-swatch kidsw ok' }), 'Enfant couvert'),
        h('span', { class: 'lv-legend-item' }, h('span', { class: 'lv-swatch kidsw maybe' }), 'À confirmer'),
        h('span', { class: 'lv-legend-item' }, h('span', { class: 'lv-swatch kidsw gap' }), 'Sans solution'),
        h('span', { class: 'lv-legend-item' }, h('span', { class: 'lv-swatch kidsw unknown' }), "Chez l'autre foyer, pas d'info"),
      ] : null);
  }

  const isSchoolHoliday = (d) => holidays.some((p) => d >= p.start && d < p.end);
  // Pas d'école les jours fériés : ils s'affichent comme des vacances scolaires.
  const isHoliday = (d) => ferieSet.has(d) || isSchoolHoliday(d);
  const ferieName = (d) => (feries.find((f) => f.date === d) || {}).name;
  // Vue « vacances scolaires » : chaque jour férié hors vacances apparaît avec sa semaine (pour voir les ponts).
  function ferieBlocks() {
    const weeks = new Map();
    for (const f of feries) {
      if (isSchoolHoliday(f.date) || f.date < `${year}-01-01` || f.date > `${year}-12-31`) continue;
      const monday = addDays(f.date, -((toDate(f.date).getDay() + 6) % 7));
      (weeks.get(monday) || weeks.set(monday, []).get(monday)).push(f);
    }
    return [...weeks.entries()].map(([monday, fs]) => ({ title: fs.map((f) => f.name).join(' et '), sub: fs.map((f) => fmtDayY(f.date)).join(', '), from: addDays(monday, -2), to: addDays(monday, 6) }));
  }
  const profileFor = (uid) => (people.find((p) => p.id === uid) || {}).profile || DEFAULT_PROFILE;

  function block(b) {
    const days = [];
    for (let d = b.from; d <= b.to; d = addDays(d, 1)) days.push(d);
    const t = today();
    const dayCls = (d) => {
      const dow = toDate(d).getDay();
      return (dow === 0 || dow === 6 ? ' we' : '') + (isHoliday(d) ? ' hol' : '') + (d === t ? ' today' : '');
    };
    const cells = [];
    // En-tête : jour de la semaine et numéro du jour.
    cells.push(h('div', { class: 'lv-label lv-head' }));
    for (const d of days) cells.push(h('div', { class: 'lv-head' + dayCls(d) + (ferieSet.has(d) ? ' ferie' : ''), title: ferieName(d) || null }, h('small', null, ferieSet.has(d) ? 'F' : DOW[toDate(d).getDay()]), h('span', null, Number(d.slice(8)))));
    // Garde des enfants partagés : couleur du parent qui a l'enfant cette nuit-là.
    if (showCustody) {
      for (const c of gardeKids()) {
        cells.push(h('div', { class: 'lv-label', title: c.name }, h('span', { class: 'dot', style: { background: c.color } }), h('span', null, c.name)));
        for (const d of days) {
          const n = nights.find((x) => x.child_id === c.id && x.date === d);
          const p = n && userById(n.parent_id);
          const st = sharedStatus(c, d, n);
          const sk = kidsShared.find((x) => x.id === c.id);
          cells.push(h(st.cls && sk && sk.can_add ? 'button' : 'div', {
            type: st.cls && sk && sk.can_add ? 'button' : null,
            class: 'lv-cell custody' + (st.cls ? ` st-${st.cls}` : '') + dayCls(d), style: p ? { '--c': p.color } : null,
            title: `${c.name} — ${d.split('-').reverse().join('/')}${p ? ` : chez ${p.name}` : ''}${st.text ? ` — ${st.text}` : ''}`,
            onclick: st.cls && sk && sk.can_add ? () => (st.period && st.period.can_edit ? periodForm(st.period) : periodForm(null, { child_id: c.id, date: d })) : null,
          }));
        }
      }
    }
    // Enfants hors garde partagée : jours sans mode de garde, et qui (ou quoi) les couvre.
    for (const k of kidsNS) {
      cells.push(h('div', { class: 'lv-label', title: k.name }, h('span', { class: 'dot', style: { background: k.color } }), h('span', null, k.name)));
      for (const d of days) {
        const st = kidStatus(k, d);
        cells.push(h(st.cls ? 'button' : 'div', {
          type: st.cls ? 'button' : null,
          class: `lv-cell kid${st.cls ? ` ${st.cls}` : ''}${dayCls(d)}`,
          title: st.text ? `${k.name} — ${d.split('-').reverse().join('/')} : ${st.text}` : null,
          onclick: st.cls ? () => (st.period && st.period.can_edit ? periodForm(st.period) : kidDetail(k)) : null,
        }));
      }
    }
    // Une ligne par adulte, avec ses congés.
    for (const u of adults()) {
      cells.push(h('div', { class: 'lv-label', title: u.name }, h('span', { class: 'dot', style: { background: u.color } }), h('span', null, u.name)));
      const mine = leaves.filter((l) => l.owner_id === u.id && l.status !== 'refused');
      const prof = profileFor(u.id);
      const off = (d) => (isWorkDay(d, prof, ferieSet) ? '' : ' off');
      for (const d of days) {
        const here = mine.filter((l) => l.start_date <= d && l.end_date >= d).sort((a, b) => STATUS_RANK[b.status] - STATUS_RANK[a.status] || b.imposed - a.imposed);
        const l = here[0];
        if (!l) { cells.push(h('div', { class: 'lv-cell' + dayCls(d) + off(d), title: off(d) ? `${u.name} ne travaille pas ce jour-là` : null })); continue; }
        const prevSame = d > b.from && l.start_date < d; const nextSame = d < b.to && l.end_date > d;
        cells.push(h('button', {
          type: 'button',
          class: `lv-cell leave ${l.status}${l.imposed ? ' imposed' : ''}${prevSame ? '' : ' first'}${nextSame ? '' : ' last'}${dayCls(d)}${off(d)}`,
          style: { '--c': u.color },
          title: `${u.name} — ${STATUS_LABELS[l.status]}${l.imposed ? ' (imposé)' : ''} ${periodLabel(l.start_date, l.end_date)}`,
          onclick: () => (l.can_edit ? leaveForm(l) : leaveDetail(l)),
        }));
      }
    }
    return h('section', { class: 'card lv-block' },
      h('div', { class: 'row between center wrap' }, h('h3', { class: 'lv-title' }, b.title), b.sub ? h('span', { class: 'muted' }, b.sub) : null),
      h('div', { class: 'lv-scroll' }, h('div', { class: 'lv-grid', style: { '--n': days.length } }, cells)));
  }

  function leaveLine(l) {
    const owner = userById(l.owner_id);
    return h('li', { class: 'lv-row' + (l.status === 'refused' ? ' refused' : '') },
      h('span', { class: 'lv-swatch ' + l.status + (l.imposed ? ' imposed' : ''), style: { '--c': owner ? owner.color : '#9AA1B2' } }),
      h('div', { class: 'lv-row-main' },
        h('strong', null, periodLabel(l.start_date, l.end_date)),
        h('span', { class: 'muted lv-by' }, (() => { const n = workDaysIn(l.start_date, l.end_date, profileFor(l.owner_id)); return `${n} jour${n > 1 ? 's' : ''} travaillé${n > 1 ? 's' : ''} posé${n > 1 ? 's' : ''}`; })()),
        h('div', { class: 'row gap wrap' },
          h('span', { class: 'tag' }, STATUS_LABELS[l.status]), h('span', { class: 'tag' }, KIND_LABELS[l.kind]),
          l.imposed ? h('span', { class: 'tag' }, icon('lock', 12), ' Imposé') : null,
          l.visibility === 'private' ? h('span', { class: 'tag', title: "Masqué pour l'autre parent" }, icon('eyeOff', 12), ' Masqué') : null,
          l.entered_by_other ? h('span', { class: 'muted lv-by' }, `saisi par ${userName(l.created_by)}`) : null),
        l.note ? h('div', { class: 'muted' }, l.note) : null),
      l.can_edit ? h('button', { class: 'icon-btn', 'aria-label': 'Modifier', onclick: () => leaveForm(l) }, icon('edit', 18)) : null);
  }

  function drawList() {
    const byOwner = adults().map((u) => ({ u, items: leaves.filter((l) => l.owner_id === u.id) })).filter((g) => g.items.length);
    mount(listBox, h('h2', null, `Congés ${year}`),
      byOwner.length ? byOwner.map((g) => h('div', { class: 'lv-group' }, h('h3', null, g.u.name), h('ul', { class: 'lv-list' }, g.items.map(leaveLine))))
        : emptyState("Aucun congé saisi pour cette année.", h('button', { class: 'btn small', onclick: () => leaveForm(null) }, icon('plus', 14), 'Ajouter un congé')));
  }

  // Jours travaillés de chacun : servent à griser les jours non travaillés et à compter les jours posés.
  const profileText = (p) => {
    const days = [1, 2, 3, 4, 5, 6, 0].filter((d) => p.work_days.includes(d));
    const contiguous = days.length > 1 && days.every((d, i) => i === 0 || [1, 2, 3, 4, 5, 6, 0].indexOf(d) === [1, 2, 3, 4, 5, 6, 0].indexOf(days[i - 1]) + 1);
    const span = !days.length ? 'aucun jour' : contiguous ? `du ${DOW_LONG[days[0]].toLowerCase()} au ${DOW_LONG[days[days.length - 1]].toLowerCase()}` : days.map((d) => DOW_LONG[d].toLowerCase()).join(', ');
    return `Travaille ${span}, ${p.works_public_holidays ? 'y compris' : 'sauf'} les jours fériés`;
  };
  // Couverture d'un jour pour un enfant hors garde partagée. Pour un enfant de l'autre foyer (lecture seule),
  // on montre seulement les périodes qu'il a partagées, sans calculer qui le garde (ses congés masqués ne
  // doivent pas se deviner).
  // Enfant en garde partagée, un jour sans école (vacances scolaires, jour férié) ou un week-end où le parent
  // qui l'a travaille : est-il gardé ? Par le foyer du parent qui a sa nuit (ne travaille pas, ou congé), ou par
  // une solution renseignée (centre de loisirs, grands-parents…). Pour les jours chez l'autre foyer, on ne
  // connaît que ce qu'il rend visible : pas de rouge, seulement « pas d'information ».
  const myHouse = () => new Set(people.filter((p) => p.relation === 'self' || p.relation === 'partner').map((p) => p.id));
  const otherHouse = () => people.filter((p) => p.relation === 'other_parent' || p.relation === 'other_side').map((p) => p.id);
  function sharedStatus(c, d, night) {
    const dow = toDate(d).getDay();
    const noSchool = isHoliday(d);
    const parent = night && night.parent_id;
    if (!noSchool) {
      // Week-end : seulement si le parent qui a l'enfant travaille ce jour-là (sinon rien à signaler).
      if (!(dow === 0 || dow === 6) || !parent || !isWorkDay(d, profileFor(parent), ferieSet)) return {};
    }
    if (!parent) return { cls: 'unknown', text: 'garde non renseignée' };
    const mine = myHouse().has(parent);
    const house = mine ? [...myHouse()] : [parent, ...otherHouse().filter((x) => x !== parent)];
    const sure = []; const maybe = [];
    const sk = kidsShared.find((x) => x.id === c.id);
    const sols = sk ? sk.periods.filter((p) => p.kind === 'solution' && p.start_date <= d && p.end_date >= d) : [];
    for (const sp of sols) (sp.certainty === 'confirmed' ? sure : maybe).push(sp.label || 'solution extérieure');
    for (const pid of house) {
      const name = userName(pid);
      if (!isWorkDay(d, profileFor(pid), ferieSet)) { sure.push(`${name} (ne travaille pas)`); continue; }
      const lv = leaves.find((l) => l.owner_id === pid && l.start_date <= d && l.end_date >= d && l.status !== 'refused');
      if (lv) (lv.status === 'approved' ? sure : maybe).push(`${name} (congé ${STATUS_LABELS[lv.status].toLowerCase()})`);
    }
    const period = sols[0];
    if (sure.length) return { cls: 'ok', text: `gardé : ${sure.join(', ')}`, period };
    if (maybe.length) return { cls: 'maybe', text: `à confirmer : ${maybe.join(', ')}`, period };
    if (!mine) return { cls: 'unknown', text: "chez l'autre foyer : pas d'information visible", period };
    return { cls: 'gap', text: 'aucune solution de garde', period };
  }

  function kidStatus(k, d) {
    const here = k.periods.filter((p) => p.start_date <= d && p.end_date >= d);
    const closure = here.filter((p) => p.kind === 'closure').sort((a, b) => (a.certainty === 'confirmed' ? -1 : 1))[0];
    const solutions = here.filter((p) => p.kind === 'solution');
    if (!closure) return solutions.length ? { cls: 'sol', text: `solution : ${solutions.map((x) => x.label || 'solution extérieure').join(', ')}`, period: solutions[0] } : {};
    const why = closure.label || 'sans mode de garde';
    if (!k.can_edit) return { cls: 'closure', text: why, period: closure };
    const sure = []; const maybe = [];
    for (const sp of solutions) (sp.certainty === 'confirmed' ? sure : maybe).push(sp.label || 'solution extérieure');
    const parents = k.parent_ids.length ? k.parent_ids : [state.me.user.id];
    for (const pid of parents) {
      const name = userName(pid);
      if (!isWorkDay(d, profileFor(pid), ferieSet)) { sure.push(`${name} (ne travaille pas)`); continue; }
      const lv = leaves.find((l) => l.owner_id === pid && l.start_date <= d && l.end_date >= d && l.status !== 'refused');
      if (lv) (lv.status === 'approved' ? sure : maybe).push(`${name} (congé ${STATUS_LABELS[lv.status].toLowerCase()})`);
    }
    if (sure.length) return { cls: 'ok', text: `${why} — couvert : ${sure.join(', ')}`, period: closure };
    if (maybe.length) return { cls: 'maybe', text: `${why} — à confirmer : ${maybe.join(', ')}`, period: closure };
    return { cls: `gap${closure.certainty === 'probable' ? ' probable' : ''}`, text: `${why}${closure.certainty === 'probable' ? ' (probable)' : ''} — aucune solution`, period: closure };
  }

  const KIND_TEXT = { closure: 'Sans mode de garde', solution: 'Solution trouvée' };
  function periodLine(p) {
    return h('li', { class: 'lv-row' },
      h('span', { class: `lv-swatch kidsw ${p.kind === 'closure' ? 'gap' : 'ok'}${p.certainty === 'probable' ? ' probable' : ''}` }),
      h('div', { class: 'lv-row-main' },
        h('strong', null, periodLabel(p.start_date, p.end_date)),
        h('div', { class: 'row gap wrap' },
          h('span', { class: 'tag' }, KIND_TEXT[p.kind]), p.label ? h('span', { class: 'tag' }, p.label) : null,
          p.certainty === 'probable' ? h('span', { class: 'tag pending' }, 'Probable') : null,
          p.impact === 'shared' ? h('span', { class: 'tag', title: 'Visible par l\'autre foyer' }, 'Impact sur la garde partagée') : h('span', { class: 'tag' }, icon('eyeOff', 12), ' Mon foyer seulement')),
        p.note ? h('div', { class: 'muted' }, p.note) : null),
      p.can_edit ? h('button', { class: 'icon-btn', 'aria-label': 'Modifier', onclick: () => periodForm(p) }, icon('edit', 18)) : null);
  }
  function kidDetail(k) { modal(k.name, h('ul', { class: 'lv-list' }, k.periods.map(periodLine))); }
  function drawKids() {
    const all = [...kidsShared, ...kidsNS];
    const editable = all.filter((k) => k.can_add);
    if (!all.length) { mount(kidsBox); kidsBox.hidden = true; return; }
    kidsBox.hidden = false;
    mount(kidsBox, h('div', { class: 'row between center wrap gap' }, h('h2', null, 'Solutions de garde des enfants'),
      editable.length ? h('button', { class: 'btn small', onclick: () => periodForm(null) }, icon('plus', 14), 'Ajouter une période') : null),
      h('p', { class: 'muted' }, "Enfant hors garde partagée : renseignez ses jours sans mode de garde (nounou en congé, crèche ou centre fermé…) et les solutions trouvées. Enfant en garde partagée : ses jours sans école (vacances, jours fériés) sont vérifiés d'après la garde, et vous pouvez ajouter des solutions (centre de loisirs, grands-parents…). Dans le calendrier : vert = gardé (quelqu'un du foyer ne travaille pas ou a un congé validé, ou solution confirmée), orange = à confirmer, rouge = aucune solution, gris = chez l'autre foyer, pas d'information visible."),
      all.map((k) => h('div', { class: 'lv-group' },
        h('div', { class: 'row between center wrap gap' }, h('h3', null, k.name, k.shared ? h('span', { class: 'muted lv-by' }, ' (garde partagée)') : k.can_edit ? null : h('span', { class: 'muted lv-by' }, " (autre foyer : ce qu'il partage et ce que vous saisissez)")),
          k.can_edit && !k.shared ? h('button', { class: 'btn small ghost', onclick: () => act(async () => {
            if (!(await confirmBox(`Recopier les périodes sans mode de garde de ${year - 1} sur ${year}, en « probable » (mêmes jours de la semaine) ? Pratique pour le centre de loisirs, dont les dates ne sont connues qu'au dernier moment.`, 'Recopier'))) return;
            const r = await post('/leaves/child-periods/copy-year', { child_id: k.id, from_year: year - 1 });
            toast(`${r.copied} période(s) recopiée(s)`); load();
          }) }, `Recopier ${year - 1} en probable`) : null),
        k.periods.length ? h('ul', { class: 'lv-list' }, k.periods.map(periodLine)) : h('p', { class: 'muted' }, 'Rien de renseigné pour cette année.'))));
  }
  function periodForm(p, preset = {}) {
    const editing = !!p;
    const all = [...kidsShared, ...kidsNS];
    const editable = all.filter((k) => k.can_add);
    const presetKid = preset.child_id ? all.find((k) => k.id === preset.child_id) : null;
    const specs = [];
    if (!editing && !presetKid && editable.length > 1) specs.push({ name: 'child_id', label: 'Enfant', type: 'select', value: editable[0].id, options: editable.map((k) => opt(k.id, `${k.name}${k.shared ? ' (garde partagée : solution seulement)' : ''}`)) });
    const isShared = (p && (all.find((k) => k.id === p.child_id) || {}).shared) || (presetKid && presetKid.shared);
    specs.push(
      { name: 'kind', label: 'Type', type: 'select', value: p ? p.kind : (isShared ? 'solution' : 'closure'),
        options: isShared ? [opt('solution', 'Solution trouvée (centre de loisirs, grands-parents, stage…)')] : [opt('closure', 'Sans mode de garde (nounou, crèche, centre fermé…)'), opt('solution', 'Solution trouvée (grands-parents, stage, camp…)')] },
      { name: 'label', label: 'Précision (facultatif)', value: p ? p.label || '' : '', maxlength: 80, placeholder: 'Nounou en congé, centre fermé, chez mamie…' },
      { name: 'start_date', label: 'Premier jour', type: 'date', value: p ? p.start_date : preset.date || '', required: true },
      { name: 'end_date', label: 'Dernier jour (inclus)', type: 'date', value: p ? p.end_date : preset.date || '', required: true },
      { name: 'certainty', label: 'Certitude', type: 'select', value: p ? p.certainty : 'confirmed', options: [opt('confirmed', 'Confirmé'), opt('probable', 'Probable (à confirmer)')] },
      { name: 'impact', label: 'Impact sur la garde partagée ?', type: 'select', required: true, value: p ? p.impact : '',
        options: [opt('', '— À choisir —'), opt('shared', "Oui : l'autre foyer la voit, elle peut peser sur l'organisation"), opt('private', 'Non : reste dans mon foyer')],
        hint: "Votre foyer voit toujours tout. Ce choix ne concerne que l'autre foyer de la garde partagée." },
      { name: 'note', label: 'Note (facultatif)', type: 'textarea', value: p ? p.note || '' : '', maxlength: 300 },
    );
    const kidName = p ? (all.find((k) => k.id === p.child_id) || {}).name : presetKid ? presetKid.name : null;
    formModal(editing ? `Période de ${kidName}` : presetKid ? `Solution de garde pour ${presetKid.name}` : 'Ajouter une période', specs, {
      submit: editing ? 'Enregistrer' : 'Ajouter',
      extra: editing ? h('button', { class: 'btn danger', type: 'button', onclick: async () => {
        if (!(await confirmBox('Supprimer cette période ?'))) return;
        act(async () => { await del(`/leaves/child-periods/${p.id}`); document.querySelectorAll('dialog[open]').forEach((x) => x.close()); toast('Période supprimée'); load(); });
      } }, 'Supprimer') : null,
      onSubmit: async (v, close) => {
        if (!v.impact) throw new Error('Indiquez si cette période a un impact sur la garde partagée.');
        const body = { kind: v.kind, label: v.label, start_date: v.start_date, end_date: v.end_date, certainty: v.certainty, impact: v.impact, note: v.note };
        if (editing) await put(`/leaves/child-periods/${p.id}`, body);
        else await post('/leaves/child-periods', { ...body, child_id: Number(v.child_id || (presetKid ? presetKid.id : editable[0].id)) });
        close(); toast(editing ? 'Période mise à jour' : 'Période ajoutée'); load();
      },
    });
  }

  function drawWork() {
    mount(workBox, h('h2', null, 'Jours travaillés'),
      h('p', { class: 'muted' }, 'Les jours non travaillés de chacun sont grisés dans le calendrier, et seuls les jours travaillés comptent dans les jours de congé posés.'),
      h('ul', { class: 'lv-list' }, people.map((p) => h('li', { class: 'lv-row' },
        h('span', { class: 'dot big', style: { background: p.color } }),
        h('div', { class: 'lv-row-main' }, h('strong', null, p.name), h('span', { class: 'muted' }, profileText(p.profile))),
        p.can_enter ? h('button', { class: 'icon-btn', 'aria-label': `Régler les jours travaillés de ${p.name}`, onclick: () => profileForm(p) }, icon('edit', 18)) : null))));
  }
  function profileForm(p) {
    formModal(`Jours travaillés de ${p.name}`, [
      { name: 'work_days', label: 'Jours travaillés', type: 'checkboxes', value: p.profile.work_days, options: [1, 2, 3, 4, 5, 6, 0].map((d) => opt(d, DOW_LONG[d])) },
      { name: 'works_public_holidays', label: 'Travaille aussi les jours fériés', type: 'checkbox', value: p.profile.works_public_holidays },
    ], {
      onSubmit: async (v, close) => {
        await put(`/leaves/profile/${p.id}`, { work_days: v.work_days.map(Number), works_public_holidays: v.works_public_holidays });
        close(); toast('Jours travaillés enregistrés'); load();
      },
    });
  }

  function leaveDetail(l) {
    modal(`Congé de ${userName(l.owner_id)}`, h('ul', { class: 'lv-list' }, leaveLine(l)));
  }

  function leaveForm(l) {
    const editing = !!l;
    const enterable = people.filter((p) => p.can_enter);
    const who = enterable.length ? enterable : [{ id: state.me.user.id, name: state.me.user.name, relation: 'self' }];
    const relLabel = { self: 'moi', partner: 'mon foyer', other_parent: 'autre parent', other_side: "foyer de l'autre parent" };
    const specs = [];
    if (!editing && who.length > 1) specs.push({ name: 'owner_id', label: 'Congé de', type: 'select', value: state.me.user.id, options: who.map((p) => opt(p.id, `${p.name} (${relLabel[p.relation]})`)) });
    specs.push(
      { name: 'start_date', label: 'Premier jour', type: 'date', value: l ? l.start_date : '', required: true },
      { name: 'end_date', label: 'Dernier jour (inclus)', type: 'date', value: l ? l.end_date : '', required: true },
      { name: 'imposed', label: "Imposé par l'entreprise (ne peut pas bouger)", type: 'checkbox', value: l ? l.imposed : false, hint: 'Un congé imposé est considéré comme validé, et ne sera jamais proposé au déplacement.' },
      { name: 'status', label: 'Statut', type: 'select', value: l ? l.status : 'wish', options: Object.entries(STATUS_LABELS).map(([v, t]) => opt(v, t)) },
      { name: 'kind', label: 'Type', type: 'select', value: l ? l.kind : 'cp', options: Object.entries(KIND_LABELS).map(([v, t]) => opt(v, t)) },
      { name: 'visibility', label: "Visible par l'autre parent de l'enfant en garde partagée ?", type: 'select', required: true, value: l ? l.visibility : '',
        options: [opt('', '— À choisir —'), opt('shared', 'Oui, visible (utile pour organiser la garde)'), opt('private', 'Non, masqué')],
        hint: 'Votre foyer voit toujours tous vos congés. Ce choix ne concerne que l\'autre côté de la garde partagée.' },
      { name: 'note', label: 'Note (facultatif)', type: 'textarea', value: l ? l.note || '' : '', maxlength: 300 },
    );
    formModal(editing ? `Congé de ${userName(l.owner_id)}` : 'Ajouter un congé', specs, {
      submit: editing ? 'Enregistrer' : 'Ajouter',
      extra: editing ? h('button', { class: 'btn danger', type: 'button', onclick: async () => {
        if (!(await confirmBox('Supprimer ce congé ?'))) return;
        act(async () => { await del(`/leaves/${l.id}`); document.querySelectorAll('dialog[open]').forEach((d) => d.close()); toast('Congé supprimé'); load(); });
      } }, 'Supprimer') : null,
      onSubmit: async (v, close) => {
        if (!v.visibility) throw new Error("Choisissez si ce congé est visible ou non par l'autre parent.");
        const body = { start_date: v.start_date, end_date: v.end_date, imposed: v.imposed, status: v.status, kind: v.kind, visibility: v.visibility, note: v.note };
        if (!editing && v.owner_id) body.owner_id = Number(v.owner_id);
        if (editing) await put(`/leaves/${l.id}`, body); else await post('/leaves', body);
        close(); toast(editing ? 'Congé mis à jour' : 'Congé ajouté'); load();
      },
    });
  }

  onRefresh(['leaves'], function refreshLeaves() { load(); });
  await load();
}

/* ───── Réglages (administration) ───── */
let adminCfg; // chargé à la demande
let adminLinks = null; // liens de foyer en cours de modification (envoyés avec « Enregistrer »)

export function leavesAdminSection({ redraw, refresh }) {
  if (adminCfg === undefined) { adminCfg = 'loading'; get('/settings/leaves').then((c) => { adminCfg = c; redraw(); }).catch(() => { adminCfg = undefined; }); }
  const title = h('h2', null, 'Congés (bêta)');
  if (adminCfg === 'loading' || adminCfg === undefined) return h('section', { class: 'card' }, title, h('p', { class: 'muted' }, 'Chargement…'));
  const c = adminCfg;
  if (!adminLinks) adminLinks = c.links.map((l) => [...l]);
  const nameOf = (id) => userName(id);
  const linksBox = h('div', { class: 'stack' });
  const drawLinks = () => {
    const pickA = h('select', { 'aria-label': 'Première personne' }, state.users.map((u) => h('option', { value: u.id }, u.name)));
    const pickB = h('select', { 'aria-label': 'Seconde personne' }, state.users.map((u, i) => h('option', { value: u.id, selected: i === 1 }, u.name)));
    mount(linksBox,
      adminLinks.length ? h('ul', { class: 'lv-list' }, adminLinks.map(([a, b], i) => h('li', { class: 'lv-row' },
        h('span', { class: 'lv-row-main' }, `${nameOf(a)} et ${nameOf(b)}`),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Retirer ce lien', onclick: () => { adminLinks.splice(i, 1); drawLinks(); } }, icon('x', 16))))) : null,
      h('div', { class: 'row gap wrap lv-link-row' }, pickA, h('span', null, 'vit avec'), pickB,
        h('button', { class: 'btn small', type: 'button', onclick: () => {
          const a = Number(pickA.value); const b = Number(pickB.value);
          if (a === b) { toast('Choisissez deux personnes différentes', true); return; }
          adminLinks.push([a, b]); drawLinks();
        } }, icon('plus', 14), 'Ajouter')));
  };
  drawLinks();
  return h('section', { class: 'card' }, title,
    h('p', { class: 'muted' }, "Congés des parents et co-parents avec statut (souhaité, demandé, validé), congés imposés, visibilité choisie congé par congé, et calendrier des vacances. En bêta, seules les personnes cochées voient la page et reçoivent ses notifications : vous pouvez tester sans que le reste de la famille ne voie vos essais."),
    h('form', { class: 'stack', onsubmit: (e) => { e.preventDefault(); act(async () => {
      const f = e.target.elements;
      adminCfg = await put('/settings/leaves', {
        mode: f.leaves_mode.value,
        notify: f.leaves_notify.checked,
        testers: [...e.target.querySelectorAll('input[name=leaves_tester]:checked')].map((x) => Number(x.value)),
        links: adminLinks,
      });
      adminLinks = null;
      toast('Réglages des congés enregistrés');
      await refresh();
      window.dispatchEvent(new Event('mq:nav'));
    }); } },
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'État'),
        h('select', { name: 'leaves_mode' },
          h('option', { value: 'off', selected: c.mode === 'off' }, 'Désactivée'),
          h('option', { value: 'beta', selected: c.mode === 'beta' }, 'Bêta : seulement les testeurs ci-dessous'),
          h('option', { value: 'all', selected: c.mode === 'all' }, 'Activée pour tout le monde'))),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Testeurs (en bêta)'),
        h('div', { class: 'checks' }, state.users.map((u) => h('label', { class: 'check-chip' },
          h('input', { type: 'checkbox', name: 'leaves_tester', value: u.id, checked: c.testers.includes(u.id) }), h('span', null, u.name))))),
      h('label', { class: 'check-field' }, h('input', { type: 'checkbox', name: 'leaves_notify', checked: c.notify }),
        h('span', null, 'Envoyer les notifications des congés (en bêta : aux testeurs seulement)')),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Foyers'),
        h('p', { class: 'hint' }, c.households.length
          ? `Reconnus actuellement : ${c.households.map((hh) => hh.map(nameOf).join(' + ')).join(' ; ')}.`
          : 'Aucun foyer reconnu pour l\'instant.'),
        h('p', { class: 'hint' }, "Mosaïque reconnaît un foyer grâce au réglage « conjoint·e » de Mon compte, ou à un lecteur de l'enfant qui partage avec un parent un cercle sans l'autre parent. Si ce n'est pas le cas, déclarez ici qui vit avec qui : ce lien ne sert qu'aux congés (il ne change pas les notifications)."),
        linksBox),
      h('p', { class: 'hint' }, `${c.count} congé(s) enregistré(s). Les données restent en place quand vous changez d'état : passer à « Activée pour tout le monde » garde tout ce qui a été saisi pendant la bêta.`),
      h('div', { class: 'row end' }, h('button', { class: 'btn primary', type: 'submit' }, 'Enregistrer'))));
}

