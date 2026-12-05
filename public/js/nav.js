// Liens de navigation : liste des pages, pages activées, et ordre choisi par chaque personne.
// Fonctions pures (aucun accès au DOM) : utilisées par app.js (barres de navigation), par reglages.js
// (réglage de l'ordre) et par les tests (test/smoke.js).

// `desktop: false` : pas dans le menu du haut sur ordinateur (l'accueil y est le logo, les réglages une icône).
export const NAV_DEFS = [
  { path: 'accueil', label: 'Accueil', icon: 'home', desktop: false },
  { path: 'agenda', label: 'Agenda', icon: 'calendar' },
  { path: 'garde', label: 'Garde', icon: 'moon' },
  { path: 'conges', label: 'Congés', icon: 'suitcase', enabled: (s) => !!(s.leaves && s.leaves.enabled) },
  { path: 'ecole', label: 'École', icon: 'school', enabled: (s) => !!s.pronote_enabled },
  { path: 'taches', label: 'Tâches', icon: 'check' },
  { path: 'courses', label: 'Courses', icon: 'cart', enabled: (s) => !!s.courses_enabled },
  { path: 'recettes', label: 'Recettes', icon: 'recipe', enabled: (s) => !!s.recipes_enabled },
  { path: 'repas', label: 'Repas', icon: 'meal', enabled: (s) => !!s.recipes_enabled },
  { path: 'budget', label: 'Budget', icon: 'euro' },
  { path: 'documents', label: 'Documents', icon: 'doc' },
  { path: 'contacts', label: 'Contacts', icon: 'book' },
  { path: 'fil', label: 'Fil familial', icon: 'image', enabled: (s) => !!s.fil_familial },
  { path: 'messages', label: 'Messages', icon: 'chat', enabled: (s) => !!s.messages_enabled },
  { path: 'famille', label: 'Famille', icon: 'family' },
  { path: 'aide', label: 'Aide', icon: 'help' },
];

// Nombre de liens dans la barre du bas sur mobile, avant le bouton « Plus » qui donne accès aux autres.
export const TABBAR_SLOTS = 5;
export const DEFAULT_ORDER = ['accueil', 'agenda', 'garde', 'taches', 'budget'];

export const isEnabled = (def, settings) => !def.enabled || def.enabled(settings || {});

// Toutes les pages activées, dans l'ordre de la personne : d'abord celles qu'elle a rangées (dans son
// ordre), puis les autres dans l'ordre par défaut — une page apparue ou réactivée depuis se range donc
// à la fin, dans « Plus », sans rien casser.
export function orderedNav(settings, userOrder) {
  const enabled = NAV_DEFS.filter((d) => isEnabled(d, settings));
  const byPath = new Map(enabled.map((d) => [d.path, d]));
  const out = [];
  const take = (p) => { const d = byPath.get(p); if (d && !out.includes(d)) out.push(d); };
  (Array.isArray(userOrder) ? userOrder : []).forEach(take);
  DEFAULT_ORDER.forEach(take);
  enabled.forEach((d) => take(d.path));
  return out;
}

export function splitNav(settings, userOrder) {
  const all = orderedNav(settings, userOrder);
  return { tabbar: all.slice(0, TABBAR_SLOTS), more: all.slice(TABBAR_SLOTS), desktop: all.filter((d) => d.desktop !== false), all };
}

// Déplace une page d'un cran (delta = -1 vers le haut, +1 vers le bas) et renvoie le nouvel ordre complet.
export function moveInOrder(paths, path, delta) {
  const list = [...paths];
  const i = list.indexOf(path);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= list.length) return list;
  [list[i], list[j]] = [list[j], list[i]];
  return list;
}
