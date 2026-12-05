'use strict';
// Congés des adultes (fonctionnalité en bêta) : souhaités → demandés → validés (ou refusés), CP / RTT,
// congés imposés par l'entreprise, visibilité choisie congé par congé.
//
// Cloisonnement : tout est rangé dans la table leave_entries et dans trois réglages (leaves_mode,
// leaves_testers, leaves_notify). Aucune table existante n'est modifiée, et rien n'est écrit dans le
// journal d'audit. Tant que la fonctionnalité est désactivée ou en bêta, une personne qui n'en fait pas
// partie ne voit rien : les routes lui répondent « route inconnue », /me ne lui annonce rien et elle ne
// reçoit aucune notification. Pour tout retirer : DROP TABLE leave_entries et supprimer ces réglages.
//
// Qui voit un congé :
//   - son titulaire et son foyer (conjoint·e, au sens du réglage « conjoint·e » de Mon compte) ;
//   - la personne qui l'a saisi ;
//   - s'il est « visible » : l'autre côté de la garde partagée, c'est-à-dire les autres parents désignés
//     d'un enfant en garde partagée avec quelqu'un du foyer du titulaire, et leur propre foyer.
// Qui peut saisir pour quelqu'un : soi-même, son ou sa conjoint·e, et l'autre parent d'un enfant en garde
// partagée (par ex. pour renseigner les vacances déjà connues de l'ex pendant la bêta). Le titulaire peut
// toujours modifier, masquer ou supprimer un congé saisi pour lui ; il n'est pas prévenu de la saisie.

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
  `);
}

function mount(api, deps) {
  const { db, getSetting, setSetting, HttpError, bad, validDate, parseD, parseJ, placeholders, notify, emitTo, requireAdmin } = deps;
  setup(db);

  /* ───── Réglages de la fonctionnalité ───── */
  const mode = () => { const m = getSetting('leaves_mode', 'off'); return MODES.includes(m) ? m : 'off'; };
  const testers = () => { const t = parseJ(getSetting('leaves_testers', '[]'), []); return Array.isArray(t) ? t.map(Number).filter(Number.isInteger) : []; };
  const notifyEnabled = () => getSetting('leaves_notify', 'false') === 'true';
  const hasAccess = (userId) => mode() === 'all' || (mode() === 'beta' && testers().includes(userId));

  /* ───── Liens entre adultes ───── */
  function partnersOf(uid) {
    return db.prepare('SELECT id FROM users WHERE partner_id=? UNION SELECT partner_id FROM users WHERE id=? AND partner_id IS NOT NULL').all(uid, uid).map((r) => r.id);
  }
  const household = (uid) => new Set([uid, ...partnersOf(uid)]);
  // Autres parents désignés des enfants en garde partagée dont `uid` est parent désigné.
  function otherParentsOf(uid) {
    const out = new Set();
    for (const c of db.prepare('SELECT parent_ids FROM children WHERE shared_custody=1').all()) {
      const pids = parseJ(c.parent_ids, []);
      if (pids.includes(uid)) for (const p of pids) if (p !== uid) out.add(p);
    }
    return [...out];
  }
  // L'autre côté de la garde, vu depuis le foyer du titulaire : autres parents et leur foyer.
  function otherSide(ownerId) {
    const mine = household(ownerId);
    const out = new Set();
    for (const m of mine) for (const p of otherParentsOf(m)) for (const x of household(p)) if (!mine.has(x)) out.add(x);
    return out;
  }
  const canEnterFor = (actorId, ownerId) => household(actorId).has(ownerId) || otherParentsOf(actorId).includes(ownerId);
  function canSee(viewerId, row) {
    if (household(row.owner_id).has(viewerId) || row.created_by === viewerId) return true;
    return row.visibility === 'shared' && otherSide(row.owner_id).has(viewerId);
  }
  const canEdit = (viewerId, row) => household(row.owner_id).has(viewerId) || row.created_by === viewerId;

  /* ───── Garde-fou d'accès ───── */
  // Une personne hors bêta ne doit même pas apprendre que la fonctionnalité existe : « route inconnue ».
  function gate(req, _res, next) {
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

  // Personnes pour qui l'on peut saisir un congé (soi, son foyer, l'autre parent de la garde partagée).
  api.get('/leaves/people', gate, (req, res) => {
    const me = req.user.id;
    const ids = [...new Set([me, ...household(me), ...otherParentsOf(me)])];
    const rows = db.prepare(`SELECT id,name,color FROM users WHERE id IN (${placeholders(ids)})`).all(...ids);
    const mine = household(me);
    const rel = (id) => (id === me ? 'self' : mine.has(id) ? 'partner' : 'other_parent');
    const order = { self: 0, partner: 1, other_parent: 2 };
    res.json(rows.map((u) => ({ ...u, relation: rel(u.id) })).sort((a, b) => order[a.relation] - order[b.relation] || a.name.localeCompare(b.name)));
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

  // « Effacer mes données de test » : tous les congés que j'ai saisis moi-même (pour moi ou pour d'autres).
  api.post('/leaves/clear-mine', gate, (req, res) => {
    const r = db.prepare('DELETE FROM leave_entries WHERE created_by=?').run(req.user.id);
    refreshAll();
    res.json({ deleted: r.changes });
  });

  // Administration : état de la fonctionnalité, testeurs, notifications.
  api.get('/settings/leaves', requireAdmin, (req, res) => {
    res.json({ mode: mode(), testers: testers(), notify: notifyEnabled(), count: db.prepare('SELECT COUNT(*) n FROM leave_entries').get().n });
  });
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
    refreshAll();
    res.json({ mode: mode(), testers: testers(), notify: notifyEnabled(), count: db.prepare('SELECT COUNT(*) n FROM leave_entries').get().n });
  });

  return {
    // Ce que /me annonce à une personne : rien d'autre qu'un booléen tant qu'elle n'a pas accès.
    publicState: (u) => (hasAccess(u.id) ? { enabled: true, beta: mode() === 'beta' } : { enabled: false }),
    hasAccess,
  };
}

module.exports = { mount, setup, STATUSES, KINDS };
