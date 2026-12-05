'use strict';
// Congés des adultes (fonctionnalité en bêta) : souhaités → demandés → validés (ou refusés), CP / RTT,
// congés imposés par l'entreprise, visibilité choisie congé par congé.
//
// Cloisonnement : tout est rangé dans les tables leave_entries et leave_profiles et dans trois réglages (leaves_mode,
// leaves_testers, leaves_notify). Aucune table existante n'est modifiée, et rien n'est écrit dans le
// journal d'audit. Tant que la fonctionnalité est désactivée ou en bêta, une personne qui n'en fait pas
// partie ne voit rien : les routes lui répondent « route inconnue », /me ne lui annonce rien et elle ne
// reçoit aucune notification. Pour tout retirer : DROP TABLE leave_entries, leave_profiles, leave_child_periods et supprimer ces réglages.
//
// Qui voit un congé :
//   - son titulaire et son foyer (voir graph() : lien « conjoint·e » de Mon compte, ou lecteur d'un enfant en
//     garde partagée rattaché à un parent par un cercle commun) ;
//   - la personne qui l'a saisi ;
//   - s'il est « visible » : l'autre côté de la garde partagée, c'est-à-dire les autres parents désignés
//     d'un enfant en garde partagée avec quelqu'un du foyer du titulaire, et leur propre foyer.
// Qui peut saisir pour quelqu'un (et régler ses jours travaillés) : soi-même et son foyer ; un parent désigné
// peut aussi saisir pour l'autre côté (l'autre parent et son foyer), par ex. pour renseigner les vacances
// déjà connues de l'ex. Le titulaire peut toujours modifier, masquer ou supprimer un congé saisi pour lui ;
// il n'est pas prévenu de la saisie.

const STATUSES = ['wish', 'requested', 'approved', 'refused'];
const KINDS = ['cp', 'rtt', 'other'];
const VISIBILITIES = ['shared', 'private'];
const MODES = ['off', 'beta', 'all'];
const STATUS_LABEL = { wish: 'souhaité', requested: 'demandé', approved: 'validé', refused: 'refusé' };

function setup(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS leave_entries (
      id INTEGER PRIMARY KEY,
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('wish','requested','approved','refused')),
      kind TEXT NOT NULL DEFAULT 'cp' CHECK (kind IN ('cp','rtt','other')),
      imposed INTEGER NOT NULL DEFAULT 0,
      visibility TEXT NOT NULL CHECK (visibility IN ('shared','private')),
      note TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_leave_entries_dates ON leave_entries(start_date, end_date);
    -- Phase 2 : périodes sans mode de garde (nounou, crèche, centre fermé…) et solutions trouvées
    -- (grands-parents, stage…) pour les enfants hors garde partagée.
    CREATE TABLE IF NOT EXISTS leave_child_periods (
      id INTEGER PRIMARY KEY,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('closure','solution')),
      label TEXT,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      certainty TEXT NOT NULL DEFAULT 'confirmed' CHECK (certainty IN ('probable','confirmed')),
      impact TEXT NOT NULL CHECK (impact IN ('shared','private')),
      note TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_leave_child_periods ON leave_child_periods(child_id, start_date);
    CREATE TABLE IF NOT EXISTS leave_profiles (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      work_days TEXT NOT NULL DEFAULT '[1,2,3,4,5]',
      works_public_holidays INTEGER NOT NULL DEFAULT 0
    );
  `);
}

function mount(api, deps) {
  const { db, getSetting, setSetting, HttpError, bad, validDate, parseD, parseJ, placeholders, notify, emitTo, requireAdmin } = deps;
  setup(db);

  /* ───── Réglages de la fonctionnalité ───── */
  const mode = () => { const m = getSetting('leaves_mode', 'off'); return MODES.includes(m) ? m : 'off'; };
  const testers = () => { const t = parseJ(getSetting('leaves_testers', '[]'), []); return Array.isArray(t) ? t.map(Number).filter(Number.isInteger) : []; };
  const links = () => { const l = parseJ(getSetting('leaves_links', '[]'), []); return Array.isArray(l) ? l.filter((x) => Array.isArray(x) && x.length === 2 && x.every(Number.isInteger)) : []; };
  const notifyEnabled = () => getSetting('leaves_notify', 'false') === 'true';
  const hasAccess = (userId) => mode() === 'all' || (mode() === 'beta' && testers().includes(userId));

  /* ───── Liens entre adultes ───── */
  // Foyers : qui vit avec qui. Deux sources, combinées :
  //   - le lien « conjoint·e » de Mon compte (dans un sens ou dans l'autre) ;
  //   - les lecteurs d'un enfant en garde partagée (typiquement le compagnon ou la compagne d'un parent) :
  //     un lecteur est rattaché au parent avec qui il partage un cercle dont aucun autre parent de l'enfant
  //     ne fait partie (ex. le « cercle de la mère » : elle et son compagnon). S'il est rattachable à
  //     plusieurs parents, ou à aucun, il n'est rattaché à personne.
  // Le graphe est calculé une fois par requête (voir gate, qui le remet à zéro) : une page en fait de
  // nombreux appels, mais un changement de cercle ou de lecteur doit être pris en compte immédiatement.
  let graphCache = { adj: null, sharedKids: null };
  function graph() {
    if (graphCache.adj) return graphCache;
    const adj = new Map();
    const link = (a, b) => { if (a === b) return; (adj.get(a) || adj.set(a, new Set()).get(a)).add(b); (adj.get(b) || adj.set(b, new Set()).get(b)).add(a); };
    for (const u of db.prepare('SELECT id, partner_id FROM users WHERE partner_id IS NOT NULL').all()) link(u.id, u.partner_id);
    // Liens déclarés par un administrateur (Réglages > Congés : « Foyers »), utiles quand personne n'a
    // renseigné son ou sa conjoint·e : ils ne servent qu'aux congés, rien d'autre (pas aux notifications).
    for (const [a, b] of links()) link(a, b);
    const circles = new Map();
    for (const m of db.prepare('SELECT circle_id, user_id FROM circle_members').all()) (circles.get(m.circle_id) || circles.set(m.circle_id, new Set()).get(m.circle_id)).add(m.user_id);
    const sharedKids = db.prepare('SELECT parent_ids, viewer_ids FROM children WHERE shared_custody=1').all()
      .map((c) => ({ parents: parseJ(c.parent_ids, []), viewers: parseJ(c.viewer_ids, []) }));
    // Garde-fou : un rattachement qui mettrait dans le même foyer deux parents d'un même enfant en garde
    // partagée (par ex. un lecteur relié à la fois aux deux côtés) est ignoré.
    const component = (start) => { const seen = new Set([start]); const todo = [start]; while (todo.length) for (const n of adj.get(todo.pop()) || []) if (!seen.has(n)) { seen.add(n); todo.push(n); } return seen; };
    const mergesSides = (a, b) => {
      const all = new Set([...component(a), ...component(b)]);
      return sharedKids.some((k) => k.parents.filter((p) => all.has(p)).length > 1);
    };
    for (const k of sharedKids) {
      for (const v of k.viewers) {
        const cands = k.parents.filter((p) => [...circles.values()].some((m) => m.has(v) && m.has(p) && !k.parents.some((o) => o !== p && m.has(o))));
        if (cands.length === 1 && !mergesSides(v, cands[0])) link(v, cands[0]);
      }
    }
    graphCache = { adj, sharedKids };
    return graphCache;
  }
  function household(uid) {
    const { adj } = graph();
    const seen = new Set([uid]); const todo = [uid];
    while (todo.length) for (const n of adj.get(todo.pop()) || []) if (!seen.has(n)) { seen.add(n); todo.push(n); }
    return seen;
  }
  // Autres parents désignés des enfants en garde partagée dont `uid` est parent désigné.
  function otherParentsOf(uid) {
    const out = new Set();
    for (const k of graph().sharedKids) if (k.parents.includes(uid)) for (const p of k.parents) if (p !== uid) out.add(p);
    return [...out];
  }
  // L'autre côté de la garde, vu depuis le foyer de `uid` : autres parents et leur foyer.
  function otherSide(uid) {
    const mine = household(uid);
    const out = new Set();
    for (const m of mine) for (const p of otherParentsOf(m)) for (const x of household(p)) if (!mine.has(x)) out.add(x);
    return out;
  }
  // Saisir pour quelqu'un : soi et son foyer ; un parent désigné peut aussi saisir pour l'autre côté
  // (l'autre parent et son foyer), par exemple pour renseigner des vacances déjà connues.
  const canEnterFor = (actorId, ownerId) => household(actorId).has(ownerId) || (otherParentsOf(actorId).length > 0 && otherSide(actorId).has(ownerId));
  function canSee(viewerId, row) {
    if (household(row.owner_id).has(viewerId) || row.created_by === viewerId) return true;
    return row.visibility === 'shared' && otherSide(row.owner_id).has(viewerId);
  }
  const canEdit = (viewerId, row) => household(row.owner_id).has(viewerId) || row.created_by === viewerId;

  /* ───── Garde-fou d'accès ───── */
  // Une personne hors bêta ne doit même pas apprendre que la fonctionnalité existe : « route inconnue ».
  function gate(req, _res, next) {
    graphCache = { adj: null, sharedKids: null };
    if (!req.user || !hasAccess(req.user.id)) return next(new HttpError(404, 'Route inconnue.'));
    next();
  }

  function decode(row, viewerId) {
    return {
      id: row.id, owner_id: row.owner_id, created_by: row.created_by,
      start_date: row.start_date, end_date: row.end_date, status: row.status, kind: row.kind,
      imposed: !!row.imposed, visibility: row.visibility, note: row.note,
      entered_by_other: row.created_by !== null && row.created_by !== row.owner_id,
      can_edit: canEdit(viewerId, row),
    };
  }

  function readBody(b, current) {
    const v = { ...(current || {}) };
    if (b.owner_id !== undefined) v.owner_id = Number(b.owner_id);
    if (b.start_date !== undefined) v.start_date = b.start_date;
    if (b.end_date !== undefined) v.end_date = b.end_date;
    if (b.status !== undefined) v.status = b.status;
    if (b.kind !== undefined) v.kind = b.kind;
    if (b.imposed !== undefined) v.imposed = b.imposed ? 1 : 0;
    if (b.visibility !== undefined) v.visibility = b.visibility;
    if (b.note !== undefined) v.note = b.note === null ? null : String(b.note).trim().slice(0, 300) || null;
    if (!Number.isInteger(v.owner_id) || !db.prepare('SELECT 1 FROM users WHERE id=?').get(v.owner_id)) throw bad('Personne introuvable.');
    if (!validDate(v.start_date) || !validDate(v.end_date)) throw bad('Dates invalides.');
    if (v.end_date < v.start_date) throw bad('La date de fin doit être après la date de début.');
    if (parseD(v.end_date) - parseD(v.start_date) > 366 * 86400000) throw bad('Période trop longue (un an maximum).');
    if (!VISIBILITIES.includes(v.visibility)) throw bad('Choisissez si ce congé est visible ou non par l\'autre parent.');
    if (!KINDS.includes(v.kind || 'cp')) throw bad('Type de congé inconnu.');
    v.kind = v.kind || 'cp';
    v.imposed = v.imposed ? 1 : 0;
    // Un congé imposé par l'entreprise n'est pas négociable : il est forcément acquis.
    if (v.imposed) v.status = 'approved';
    if (!STATUSES.includes(v.status)) throw bad('Statut inconnu.');
    return v;
  }

  const userName = (id) => (db.prepare('SELECT name FROM users WHERE id=?').get(id) || {}).name || 'Ancien membre';
  const frDate = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;

  // Prévenir l'autre côté (seulement pour un congé visible, et seulement si l'administrateur a activé les
  // notifications de la fonctionnalité). Jamais le titulaire : un congé saisi pour lui ne lui envoie rien.
  function announce(actor, row, what) {
    if (!notifyEnabled() || row.visibility !== 'shared') return;
    const targets = [...otherSide(row.owner_id)].filter((id) => id !== actor.id && hasAccess(id));
    if (!targets.length) return;
    const who = userName(row.owner_id);
    const period = row.start_date === row.end_date ? `le ${frDate(row.start_date)}` : `du ${frDate(row.start_date)} au ${frDate(row.end_date)}`;
    const titles = {
      created: `Congé de ${who} ajouté (${STATUS_LABEL[row.status]})`,
      updated: `Congé de ${who} : ${STATUS_LABEL[row.status]}`,
      deleted: `Congé de ${who} retiré`,
    };
    notify(targets, { kind: 'leave', title: titles[what], body: `${period}${row.imposed ? ' — imposé par l\'entreprise' : ''}`, link: '#/conges' }, actor.id, { only: hasAccess });
  }
  function refreshAll() {
    const ids = db.prepare('SELECT id FROM users').all().map((u) => u.id).filter(hasAccess);
    emitTo(ids, { type: 'refresh', what: 'leaves' });
  }

  /* ───── Routes ───── */
  api.get('/leaves', gate, (req, res) => {
    const { from, to } = req.query;
    if (!validDate(from) || !validDate(to) || to < from) throw bad('Période invalide.');
    if (parseD(to) - parseD(from) > 400 * 86400000) throw bad('Période trop longue.');
    const rows = db.prepare('SELECT * FROM leave_entries WHERE start_date<=? AND end_date>=? ORDER BY start_date, id').all(to, from);
    res.json(rows.filter((r) => canSee(req.user.id, r)).map((r) => decode(r, req.user.id)));
  });

  // Jours travaillés de chacun (réglables dans la page Congés) : jours de la semaine (0 = dimanche … 6 =
  // samedi) et travail ou non les jours fériés. Par défaut : du lundi au vendredi, jours fériés chômés.
  const DEFAULT_PROFILE = { work_days: [1, 2, 3, 4, 5], works_public_holidays: false };
  function profileOf(uid) {
    const r = db.prepare('SELECT work_days, works_public_holidays FROM leave_profiles WHERE user_id=?').get(uid);
    if (!r) return { ...DEFAULT_PROFILE };
    const days = parseJ(r.work_days, DEFAULT_PROFILE.work_days);
    return { work_days: Array.isArray(days) ? days : DEFAULT_PROFILE.work_days, works_public_holidays: !!r.works_public_holidays };
  }

  // Personnes affichées dans la page : soi, son foyer, et l'autre côté de la garde partagée (autre parent et
  // son foyer). `can_enter` : on peut saisir ses congés et régler ses jours travaillés.
  api.get('/leaves/people', gate, (req, res) => {
    const me = req.user.id;
    const mine = household(me);
    const other = otherSide(me);
    const others = new Set(otherParentsOf(me));
    for (const m of mine) for (const p of otherParentsOf(m)) others.add(p);
    const ids = [...new Set([...mine, ...other])];
    const rows = db.prepare(`SELECT id,name,color FROM users WHERE id IN (${placeholders(ids)})`).all(...ids);
    const rel = (id) => (id === me ? 'self' : mine.has(id) ? 'partner' : others.has(id) ? 'other_parent' : 'other_side');
    const order = { self: 0, partner: 1, other_parent: 2, other_side: 3 };
    res.json(rows.map((u) => ({ ...u, relation: rel(u.id), can_enter: canEnterFor(me, u.id), profile: profileOf(u.id) }))
      .sort((a, b) => order[a.relation] - order[b.relation] || a.name.localeCompare(b.name)));
  });

  api.put('/leaves/profile/:userId', gate, (req, res) => {
    const uid = Number(req.params.userId);
    if (!Number.isInteger(uid) || !db.prepare('SELECT 1 FROM users WHERE id=?').get(uid)) throw new HttpError(404, 'Personne introuvable.');
    if (!canEnterFor(req.user.id, uid)) throw new HttpError(403, 'Vous ne pouvez pas régler les jours travaillés de cette personne.');
    const b = req.body || {};
    const cur = profileOf(uid);
    let days = cur.work_days;
    if (b.work_days !== undefined) {
      if (!Array.isArray(b.work_days) || !b.work_days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) throw bad('Jours travaillés invalides.');
      days = [...new Set(b.work_days)].sort();
    }
    const holidays = b.works_public_holidays !== undefined ? !!b.works_public_holidays : cur.works_public_holidays;
    db.prepare(`INSERT INTO leave_profiles(user_id, work_days, works_public_holidays) VALUES(?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET work_days=excluded.work_days, works_public_holidays=excluded.works_public_holidays`)
      .run(uid, JSON.stringify(days), holidays ? 1 : 0);
    refreshAll();
    res.json(profileOf(uid));
  });

  api.post('/leaves', gate, (req, res) => {
    const b = req.body || {};
    const v = readBody({ status: 'wish', ...b, owner_id: b.owner_id ?? req.user.id });
    if (!canEnterFor(req.user.id, v.owner_id)) throw new HttpError(403, 'Vous ne pouvez pas saisir de congés pour cette personne.');
    const r = db.prepare(`INSERT INTO leave_entries(owner_id,created_by,start_date,end_date,status,kind,imposed,visibility,note)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(v.owner_id, req.user.id, v.start_date, v.end_date, v.status, v.kind, v.imposed, v.visibility, v.note ?? null);
    const row = db.prepare('SELECT * FROM leave_entries WHERE id=?').get(r.lastInsertRowid);
    announce(req.user, row, 'created');
    refreshAll();
    res.json(decode(row, req.user.id));
  });

  api.put('/leaves/:id', gate, (req, res) => {
    const row = db.prepare('SELECT * FROM leave_entries WHERE id=?').get(Number(req.params.id));
    if (!row || !canSee(req.user.id, row)) throw new HttpError(404, 'Congé introuvable.');
    if (!canEdit(req.user.id, row)) throw new HttpError(403, 'Seuls le titulaire de ce congé, son foyer et la personne qui l\'a saisi peuvent le modifier.');
    const b = { ...(req.body || {}) };
    delete b.owner_id; // on ne transfère pas un congé à quelqu'un d'autre : on le supprime et on en crée un
    const v = readBody(b, row);
    db.prepare(`UPDATE leave_entries SET start_date=?,end_date=?,status=?,kind=?,imposed=?,visibility=?,note=?,updated_at=datetime('now') WHERE id=?`)
      .run(v.start_date, v.end_date, v.status, v.kind, v.imposed, v.visibility, v.note ?? null, row.id);
    const after = db.prepare('SELECT * FROM leave_entries WHERE id=?').get(row.id);
    const changedForOtherSide = after.visibility === 'shared'
      && (row.visibility !== 'shared' || row.status !== after.status || row.start_date !== after.start_date || row.end_date !== after.end_date);
    if (changedForOtherSide) announce(req.user, after, row.visibility === 'shared' ? 'updated' : 'created');
    else if (row.visibility === 'shared' && after.visibility === 'private') announce(req.user, row, 'deleted'); // masqué : pour l'autre côté, il disparaît
    refreshAll();
    res.json(decode(after, req.user.id));
  });

  api.delete('/leaves/:id', gate, (req, res) => {
    const row = db.prepare('SELECT * FROM leave_entries WHERE id=?').get(Number(req.params.id));
    if (!row || !canSee(req.user.id, row)) throw new HttpError(404, 'Congé introuvable.');
    if (!canEdit(req.user.id, row)) throw new HttpError(403, 'Seuls le titulaire de ce congé, son foyer et la personne qui l\'a saisi peuvent le supprimer.');
    db.prepare('DELETE FROM leave_entries WHERE id=?').run(row.id);
    announce(req.user, row, 'deleted');
    refreshAll();
    res.json({ ok: true });
  });

  // « Effacer mes données de test » : tous les congés et périodes d'enfants que j'ai saisis moi-même.
  api.post('/leaves/clear-mine', gate, (req, res) => {
    const r = db.prepare('DELETE FROM leave_entries WHERE created_by=?').run(req.user.id);
    const r2 = db.prepare('DELETE FROM leave_child_periods WHERE created_by=?').run(req.user.id);
    refreshAll();
    res.json({ deleted: r.changes, deleted_child_periods: r2.changes });
  });

  /* ───── Phase 2 : enfants hors garde partagée ───── */
  // Pour un enfant hors garde partagée, son « foyer » est celui de ses parents désignés. Ce foyer voit et
  // modifie tout. De l'autre côté de la garde partagée : un parent désigné voit l'enfant et peut renseigner des
  // périodes (qu'il modifie ensuite) ; tous voient les périodes marquées « impact sur la garde partagée ».
  // Un enfant sans parent désigné reste ouvert à tous (comportement habituel de Mosaïque).
  const childRow = (id) => db.prepare('SELECT id,name,color,parent_ids,shared_custody FROM children WHERE id=?').get(id);
  function childHome(c) {
    const pids = parseJ(c.parent_ids, []);
    const home = new Set();
    for (const p of pids) for (const x of household(p)) home.add(x);
    return { pids, home };
  }
  function childAccess(uid, c) {
    const { pids, home } = childHome(c);
    if (!pids.length) return 'edit';
    if (home.has(uid)) return 'edit';
    const side = new Set(); for (const p of pids) for (const x of otherSide(p)) side.add(x);
    if (!side.has(uid)) return null;
    // Un parent désigné de l'autre côté (ex. l'utilisateur pour l'enfant de son ex) voit l'enfant et peut
    // renseigner des périodes, comme il peut saisir les congés de l'autre parent ; son ou sa conjoint·e voit
    // seulement ce qui a un impact sur la garde partagée.
    return otherParentsOf(uid).length ? 'enter' : 'shared_only';
  }
  // Une période est visible par son foyer, par qui l'a saisie, et par l'autre côté si elle a un impact.
  const periodVisible = (uid, row, access) => access === 'edit' || row.impact === 'shared' || row.created_by === uid;
  const periodEditable = (uid, row, access) => access === 'edit' || (access === 'enter' && row.created_by === uid);
  const PERIOD_KINDS = ['closure', 'solution'];
  const CERTAINTIES = ['probable', 'confirmed'];
  function readPeriod(b, cur) {
    const v = { ...(cur || {}) };
    for (const k of ['child_id', 'kind', 'label', 'start_date', 'end_date', 'certainty', 'impact', 'note']) if (b[k] !== undefined) v[k] = b[k];
    v.child_id = Number(v.child_id);
    const c = childRow(v.child_id);
    if (!c) throw bad('Enfant introuvable.');
    if (!PERIOD_KINDS.includes(v.kind)) throw bad('Type inconnu.');
    // Enfant en garde partagée : ses nuits se gèrent dans Garde ; on ne renseigne ici que des solutions
    // (centre de loisirs, grands-parents…) pour les jours sans école.
    if (c.shared_custody && v.kind !== 'solution') throw bad('Pour un enfant en garde partagée, seules les solutions de garde se renseignent ici (ses nuits se gèrent dans Garde).');
    if (!validDate(v.start_date) || !validDate(v.end_date)) throw bad('Dates invalides.');
    if (v.end_date < v.start_date) throw bad('La date de fin doit être après la date de début.');
    if (parseD(v.end_date) - parseD(v.start_date) > 366 * 86400000) throw bad('Période trop longue (un an maximum).');
    if (!CERTAINTIES.includes(v.certainty || 'confirmed')) throw bad('Certitude inconnue.');
    v.certainty = v.certainty || 'confirmed';
    if (!VISIBILITIES.includes(v.impact)) throw bad('Indiquez si cette période a un impact sur la garde partagée.');
    v.label = v.label ? String(v.label).trim().slice(0, 80) || null : null;
    v.note = v.note ? String(v.note).trim().slice(0, 300) || null : null;
    return { v, c };
  }
  function announcePeriod(actor, row, c, what) {
    if (!notifyEnabled() || row.impact !== 'shared') return;
    const side = new Set(); for (const p of childHome(c).pids) for (const x of otherSide(p)) side.add(x);
    const targets = [...side].filter((id) => id !== actor.id && hasAccess(id));
    if (!targets.length) return;
    const period = row.start_date === row.end_date ? `le ${frDate(row.start_date)}` : `du ${frDate(row.start_date)} au ${frDate(row.end_date)}`;
    const what2 = row.kind === 'closure' ? 'sans mode de garde' : `solution trouvée${row.label ? ` (${row.label})` : ''}`;
    const title = what === 'deleted' ? `${c.name} : période retirée` : `${c.name} : ${what2}`;
    notify(targets, { kind: 'leave', title, body: period, link: '#/conges' }, actor.id, { only: hasAccess });
  }
  const decodePeriod = (r, access, uid) => ({
    id: r.id, child_id: r.child_id, kind: r.kind, label: r.label, start_date: r.start_date, end_date: r.end_date,
    certainty: r.certainty, impact: r.impact, note: r.note, created_by: r.created_by, can_edit: periodEditable(uid, r, access),
  });

  // Enfants hors garde partagée affichés dans la page, avec leurs périodes sur l'intervalle demandé.
  api.get('/leaves/children', gate, (req, res) => {
    const { from, to } = req.query;
    if (!validDate(from) || !validDate(to) || to < from) throw bad('Période invalide.');
    const out = [];
    for (const c of db.prepare('SELECT id,name,color,parent_ids,shared_custody FROM children ORDER BY id').all()) {
      const access = childAccess(req.user.id, c);
      if (!access) continue;
      let periods = db.prepare('SELECT * FROM leave_child_periods WHERE child_id=? AND start_date<=? AND end_date>=? ORDER BY start_date, id').all(c.id, to, from);
      periods = periods.filter((p) => periodVisible(req.user.id, p, access));
      if (access === 'shared_only' && !periods.length) continue; // rien de partagé : l'enfant n'apparaît pas
      out.push({
        id: c.id, name: c.name, color: c.color, parent_ids: childHome(c).pids, shared: !!c.shared_custody,
        can_edit: access === 'edit', can_add: access === 'edit' || access === 'enter',
        periods: periods.map((p) => decodePeriod(p, access, req.user.id)),
      });
    }
    res.json(out);
  });

  api.post('/leaves/child-periods', gate, (req, res) => {
    const { v, c } = readPeriod(req.body || {});
    const acc = childAccess(req.user.id, c);
    if (acc !== 'edit' && acc !== 'enter') throw new HttpError(403, 'Seuls les parents de cet enfant, leur foyer et l\'autre parent de la garde partagée peuvent renseigner sa garde.');
    const r = db.prepare(`INSERT INTO leave_child_periods(child_id,kind,label,start_date,end_date,certainty,impact,note,created_by)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(v.child_id, v.kind, v.label, v.start_date, v.end_date, v.certainty, v.impact, v.note, req.user.id);
    const row = db.prepare('SELECT * FROM leave_child_periods WHERE id=?').get(r.lastInsertRowid);
    announcePeriod(req.user, row, c, 'created');
    refreshAll();
    res.json(decodePeriod(row, acc, req.user.id));
  });

  api.put('/leaves/child-periods/:id', gate, (req, res) => {
    const row = db.prepare('SELECT * FROM leave_child_periods WHERE id=?').get(Number(req.params.id));
    const c = row && childRow(row.child_id);
    const access = c && childAccess(req.user.id, c);
    if (!row || !access || !periodVisible(req.user.id, row, access)) throw new HttpError(404, 'Période introuvable.');
    if (!periodEditable(req.user.id, row, access)) throw new HttpError(403, 'Seuls les parents de cet enfant, leur foyer et la personne qui l\'a saisie peuvent la modifier.');
    const b = { ...(req.body || {}) }; delete b.child_id;
    const { v } = readPeriod(b, row);
    db.prepare(`UPDATE leave_child_periods SET kind=?,label=?,start_date=?,end_date=?,certainty=?,impact=?,note=?,updated_at=datetime('now') WHERE id=?`)
      .run(v.kind, v.label, v.start_date, v.end_date, v.certainty, v.impact, v.note, row.id);
    const after = db.prepare('SELECT * FROM leave_child_periods WHERE id=?').get(row.id);
    if (after.impact === 'shared') announcePeriod(req.user, after, c, 'updated');
    else if (row.impact === 'shared') announcePeriod(req.user, row, c, 'deleted');
    refreshAll();
    res.json(decodePeriod(after, access, req.user.id));
  });

  api.delete('/leaves/child-periods/:id', gate, (req, res) => {
    const row = db.prepare('SELECT * FROM leave_child_periods WHERE id=?').get(Number(req.params.id));
    const c = row && childRow(row.child_id);
    const access = c && childAccess(req.user.id, c);
    if (!row || !access || !periodVisible(req.user.id, row, access)) throw new HttpError(404, 'Période introuvable.');
    if (!periodEditable(req.user.id, row, access)) throw new HttpError(403, 'Seuls les parents de cet enfant, leur foyer et la personne qui l\'a saisie peuvent la supprimer.');
    db.prepare('DELETE FROM leave_child_periods WHERE id=?').run(row.id);
    announcePeriod(req.user, row, c, 'deleted');
    refreshAll();
    res.json({ ok: true });
  });

  // Tendance d'une année sur l'autre (dates du centre de loisirs connues tard) : recopie les périodes sans
  // mode de garde d'une année sur la suivante, décalées de 52 semaines (même jour de la semaine), en « probable ».
  api.post('/leaves/child-periods/copy-year', gate, (req, res) => {
    const { child_id, from_year } = req.body || {};
    const c = childRow(Number(child_id));
    if (!c || c.shared_custody) throw bad('Enfant introuvable.');
    if (childAccess(req.user.id, c) !== 'edit') throw new HttpError(403, 'Seuls les parents de cet enfant et leur foyer peuvent renseigner sa garde.');
    const y = Number(from_year);
    if (!Number.isInteger(y) || y < 2000 || y > 2100) throw bad('Année invalide.');
    const src = db.prepare("SELECT * FROM leave_child_periods WHERE child_id=? AND kind='closure' AND start_date>=? AND start_date<=?").all(c.id, `${y}-01-01`, `${y}-12-31`);
    const shift = (d) => { const t = new Date(parseD(d) + 364 * 86400000); return t.toISOString().slice(0, 10); };
    const exists = db.prepare("SELECT 1 FROM leave_child_periods WHERE child_id=? AND kind='closure' AND start_date=? AND end_date=?");
    const ins = db.prepare(`INSERT INTO leave_child_periods(child_id,kind,label,start_date,end_date,certainty,impact,note,created_by) VALUES(?,?,?,?,?,'probable',?,?,?)`);
    let n = 0;
    db.transaction(() => {
      for (const p of src) {
        const s2 = shift(p.start_date); const e2 = shift(p.end_date);
        if (exists.get(c.id, s2, e2)) continue;
        ins.run(c.id, 'closure', p.label, s2, e2, p.impact, p.note, req.user.id); n++;
      }
    })();
    refreshAll();
    res.json({ copied: n });
  });

  // Administration : état de la fonctionnalité, testeurs, notifications.
  // Foyers reconnus (groupes de plus d'une personne), pour que l'administrateur vérifie le résultat.
  function households() {
    graphCache = { adj: null, sharedKids: null };
    const users = db.prepare('SELECT id FROM users ORDER BY name').all().map((u) => u.id);
    const done = new Set(); const out = [];
    for (const u of users) {
      if (done.has(u)) continue;
      const hh = [...household(u)]; hh.forEach((x) => done.add(x));
      if (hh.length > 1) out.push(hh);
    }
    return out;
  }
  const adminState = () => ({ mode: mode(), testers: testers(), notify: notifyEnabled(), links: links(), households: households(), count: db.prepare('SELECT COUNT(*) n FROM leave_entries').get().n });
  api.get('/settings/leaves', requireAdmin, (req, res) => res.json(adminState()));
  api.put('/settings/leaves', requireAdmin, (req, res) => {
    const b = req.body || {};
    if (b.mode !== undefined) {
      if (!MODES.includes(b.mode)) throw bad('État inconnu.');
      setSetting('leaves_mode', b.mode);
    }
    if (b.testers !== undefined) {
      if (!Array.isArray(b.testers)) throw bad('Liste de testeurs invalide.');
      const ids = [...new Set(b.testers.map(Number))].filter((id) => Number.isInteger(id) && db.prepare('SELECT 1 FROM users WHERE id=?').get(id));
      setSetting('leaves_testers', JSON.stringify(ids));
    }
    if (b.notify !== undefined) setSetting('leaves_notify', b.notify ? 'true' : 'false');
    if (b.links !== undefined) {
      if (!Array.isArray(b.links)) throw bad('Liste de foyers invalide.');
      const exists = (id) => !!db.prepare('SELECT 1 FROM users WHERE id=?').get(id);
      const clean = [];
      for (const l of b.links) {
        const [x, y] = Array.isArray(l) ? l.map(Number) : [];
        if (!Number.isInteger(x) || !Number.isInteger(y) || x === y || !exists(x) || !exists(y)) throw bad('Lien de foyer invalide.');
        if (!clean.some(([p, q]) => (p === x && q === y) || (p === y && q === x))) clean.push([x, y]);
      }
      // Refus si un lien place les deux parents d'un même enfant en garde partagée dans le même foyer (on ne
      // compte que les rapprochements dus aux liens déclarés ici, pas ceux qui existeraient déjà sans eux).
      const before = getSetting('leaves_links', '[]');
      const clashes = () => {
        graphCache = { adj: null, sharedKids: null };
        const { sharedKids } = graph();
        return new Set(sharedKids.flatMap((k) => k.parents.flatMap((p) => k.parents.filter((o) => o > p && household(p).has(o)).map((o) => `${p}-${o}`))));
      };
      setSetting('leaves_links', '[]');
      const base = clashes();
      setSetting('leaves_links', JSON.stringify(clean));
      const added = [...clashes()].filter((x) => !base.has(x));
      if (added.length) { setSetting('leaves_links', before); graphCache = { adj: null, sharedKids: null }; throw bad('Ce lien mettrait les deux parents d\'un même enfant dans le même foyer.'); }
    }
    refreshAll();
    res.json(adminState());
  });

  return {
    // Ce que /me annonce à une personne : rien d'autre qu'un booléen tant qu'elle n'a pas accès.
    publicState: (u) => (hasAccess(u.id) ? { enabled: true, beta: mode() === 'beta' } : { enabled: false }),
    hasAccess,
  };
}

module.exports = { mount, setup, STATUSES, KINDS };
