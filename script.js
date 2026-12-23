// script.js

// Changez cette URL vers votre API déployée
const API = ['localhost', '127.0.0.1'].includes(location.hostname)
  ? 'http://127.0.0.1:8000'
  : 'https://hilton-form-reporter-backend.onrender.com';

const $ = id => document.getElementById(id);
const files = { excel: null, template: null };
const EMPTY_HINT = {
  excel: 'Choisissez ou déposez un fichier .xlsx',
  template: 'Choisissez ou déposez un fichier .docx',
};
const EXTENSION = { excel: '.xlsx', template: '.docx' };

let candidates = [];
let selected = new Set();   // numéros de ligne Excel
let filter = 'all';
let ready = false;          // la liste affichée correspond au fichier choisi
let busy = null;            // AbortController de la création en cours
let checking = null;        // AbortController de la vérification en cours

const FILTERS = {
  all: ['Tous', () => true],
  flagged: ['À vérifier', c => c.avertissements.length > 0],
  yes: ['Retenus', c => c.reponses.RETENU === 'oui'],
  no: ['Non retenus', c => c.reponses.RETENU === 'non'],
  open: ['Sans décision', c => !['oui', 'non'].includes(c.reponses.RETENU)],
};

// --- Outils ---

const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
const fold = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

// Toujours du texte, jamais de HTML : les valeurs viennent du fichier de l'utilisateur
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function say(text, state = '') {
  $('message').className = state;
  $('message').textContent = text;
}

class UserError extends Error {}

// Appel à l'API avec des messages compréhensibles, y compris pendant le réveil du serveur
async function call(path, body, signal, waiting) {
  say(waiting, 'busy');
  const slow = setTimeout(
    () => say('Le serveur démarre. La première utilisation peut prendre plus d\'une minute.', 'busy'), 5000);
  try {
    const resp = await fetch(API + path, { method: 'POST', body, signal });
    if (resp.ok) return resp;
    const detail = (await resp.json().catch(() => ({}))).detail;
    throw new UserError(typeof detail === 'string' ? detail
      : `Le serveur n'a pas pu traiter la demande (code ${resp.status}). Réessayez dans un instant.`);
  } catch (err) {
    if (err instanceof UserError || err.name === 'AbortError') throw err;
    throw new UserError('Le serveur est injoignable. Vérifiez votre connexion, puis réessayez.');
  } finally {
    clearTimeout(slow);
  }
}

// --- Modèle gardé sur cet ordinateur (IndexedDB, rien n'est envoyé) ---

function store(mode, action) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('formulaires', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('modele');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('modele', mode);
      const req = action(tx.objectStore('modele'));
      tx.oncomplete = () => { open.result.close(); resolve(req.result); };
      tx.onerror = tx.onabort = () => { open.result.close(); reject(tx.error); };
    };
  });
}

async function saveTemplate() {
  try {
    if (!$('remember').checked) await store('readwrite', s => s.delete('dernier'));
    else if (files.template) await store('readwrite', s => s.put(files.template, 'dernier'));
  } catch {
    $('remember').checked = false;
    say('Ce navigateur ne permet pas de garder le modèle.', 'error');
  }
}

// --- Fichiers ---

function setFile(kind, file) {
  if (file && !file.name.toLowerCase().endsWith(EXTENSION[kind])) {
    say(`« ${file.name} » n'est pas un fichier ${EXTENSION[kind]}. Enregistrez-le dans ce format, puis réessayez.`, 'error');
    return;
  }
  files[kind] = file;
  document.querySelector(`.drop[data-kind=${kind}]`).classList.toggle('filled', !!file);
  $(`${kind}-hint`).textContent = file ? file.name : EMPTY_HINT[kind];
  if (kind === 'template') {
    $('template-warnings').hidden = true;
    saveTemplate();
  }
  check(kind);
}

for (const drop of document.querySelectorAll('.drop')) {
  const { kind } = drop.dataset;
  const input = $(kind);
  input.addEventListener('change', () => {
    if (input.files[0]) setFile(kind, input.files[0]);
    input.value = '';   // permet de rechoisir le même fichier après l'avoir corrigé
  });
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => {
    e.preventDefault();
    drop.classList.remove('over');
    if (e.dataTransfer.files[0]) setFile(kind, e.dataTransfer.files[0]);
  });
}
// Un fichier déposé à côté ne doit pas remplacer la page
for (const type of ['dragover', 'drop']) window.addEventListener(type, e => e.preventDefault());

$('remember').addEventListener('change', saveTemplate);

// --- Vérification de la liste et du modèle ---

async function check(changed) {
  if (!files.excel) { say(''); update(); return; }
  busy?.abort();
  busy = null;
  checking?.abort();
  const mine = checking = new AbortController();
  ready = false;
  $('review').classList.add('stale');
  update();

  const body = new FormData();
  body.append('excel', files.excel);
  if (files.template) body.append('template', files.template);
  try {
    const data = await (await call('/preview', body, mine.signal, 'Lecture des fichiers…')).json();
    if (mine !== checking) return;
    const newList = changed === 'excel' || !candidates.length;
    candidates = data.candidats;
    if (newList) {
      selected = new Set(candidates.map(c => c.ligne));
      resetFilters();
    } else {
      selected = new Set(candidates.map(c => c.ligne).filter(l => selected.has(l)));
    }
    showTemplateWarnings(data.modele);
    ready = true;
    const flagged = candidates.filter(FILTERS.flagged[1]).length;
    say(flagged ? `${plural(flagged, 'candidat', 'candidats')} à vérifier.` : 'Rien à signaler dans la liste.');
  } catch (err) {
    if (mine !== checking || err.name === 'AbortError') return;
    say(err.message, 'error');
    // Une ancienne liste ne doit pas rester affichée sous un nouveau fichier
    candidates = [];
    selected.clear();
  } finally {
    if (mine === checking) {
      checking = null;
      $('review').classList.remove('stale');
      render();
    }
  }
}

function showTemplateWarnings(warnings) {
  $('template-warnings').hidden = !warnings.length;
  $('template-warnings').querySelector('ul').replaceChildren(...warnings.map(w => el('li', {}, w)));
}

// --- Affichage de la liste ---

function visible() {
  const text = fold($('search').value.trim());
  const dept = $('department').value;
  return candidates.filter(c => FILTERS[filter][1](c)
    && (!text || fold(c.valeurs.NOM).includes(text))
    && (!dept || c.valeurs.POSTE === dept));
}

function resetFilters() {
  filter = 'all';
  $('search').value = '';
  const depts = [...new Set(candidates.map(c => c.valeurs.POSTE).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'fr'));
  $('department').replaceChildren(
    new Option('Tous les départements', ''), ...depts.map(d => new Option(d, d)));
}

function boxes(answer) {
  const box = (word, value) => {
    const on = answer === value;
    return el('span', { className: on ? 'on' : '' }, el('i', {}, on ? '☑' : '☐'), word);
  };
  const said = { oui: 'Oui', non: 'Non' }[answer] || 'Aucune case cochée';
  const visual = el('div', { className: 'boxes' }, box('Oui', 'oui'), box('Non', 'non'));
  visual.setAttribute('aria-hidden', 'true');
  return [visual, el('span', { className: 'sr' }, said)];
}

function cell(label, ...children) {
  const td = el('td', {}, ...children);
  td.dataset.label = label;
  return td;
}

function date(value, prefix = '') {
  return value ? el('div', {}, prefix, el('span', { className: 'day' }, value)) : el('div', { className: 'none' }, `${prefix}aucune date`);
}

// Une ligne par candidat, suivie au besoin d'une ligne pour les points à vérifier
function rowsFor(c) {
  const v = c.valeurs;
  const pick = el('input', { type: 'checkbox', checked: selected.has(c.ligne) });
  pick.setAttribute('aria-label', `Sélectionner ${v.NOM}, ligne ${c.ligne}`);
  const one = el('button', { type: 'button', className: 'link' }, 'Formulaire seul');
  one.setAttribute('aria-label', `Créer seulement le formulaire de ${v.NOM}, ligne ${c.ligne}`);
  one.dataset.one = '';
  one.addEventListener('click', () => create([c.ligne], one));

  const name = el('th', { scope: 'row' },
    el('div', { className: 'name' }, v.NOM),
    el('div', { className: 'sub' }, [v.POSTE, v.STATUT, `ligne\u00a0${c.ligne}`].filter(Boolean).join(', ')));
  const dates = cell('Entrevues', el('div', {}, date(v.DATE_ENT_TEL, 'Tél. : '), date(v.DATE_ENT_PERS, 'En personne : ')));
  const refs = cell('Références', date(v.DATE_PR));
  dates.className = refs.className = 'dates';

  const tr = el('tr', {}, el('td', {}, pick), name,
    cell('Retenu', ...boxes(c.reponses.RETENU)), cell('Rejoint', ...boxes(c.reponses.REJOINT)),
    dates, refs, el('td', {}, one));
  const rows = [tr];
  if (c.avertissements.length) {
    tr.className = 'flagged';
    rows.push(el('tr', { className: 'flags' }, el('td'),
      el('td', { colSpan: 6 }, el('ul', {}, ...c.avertissements.map(w => el('li', {}, w))))));
  }
  const dim = () => rows.forEach(r => r.classList.toggle('off', !pick.checked));
  dim();
  pick.addEventListener('change', () => {
    selected[pick.checked ? 'add' : 'delete'](c.ligne);
    dim();
    update();
  });
  return rows;
}

function render() {
  $('empty').hidden = candidates.length > 0;
  $('review').hidden = !candidates.length;

  document.querySelector('.tabs').replaceChildren(
    el('legend', { className: 'sr' }, 'Afficher'),
    ...Object.entries(FILTERS).map(([key, [label, test]]) => {
      const radio = el('input', { type: 'radio', name: 'filter', value: key, checked: key === filter });
      radio.addEventListener('change', () => { filter = key; renderRows(); });
      return el('label', {}, radio, el('span', {}, `${label} (${candidates.filter(test).length})`));
    }));
  renderRows();
}

function renderRows() {
  const shown = visible();
  $('rows').replaceChildren(...shown.flatMap(rowsFor));
  $('no-match').hidden = shown.length > 0;
  update();
}

// Barre du bas et case « tout sélectionner »
function update() {
  const shown = visible();
  const picked = shown.filter(c => selected.has(c.ligne)).length;
  $('pick-all').checked = shown.length > 0 && picked === shown.length;
  $('pick-all').indeterminate = picked > 0 && picked < shown.length;

  const n = selected.size;
  const hidden = n - picked;
  let text = '';
  if (!files.excel) text = 'Choisissez une liste Excel pour commencer.';
  else if (candidates.length) {
    text = n ? plural(n, 'candidat sélectionné', 'candidats sélectionnés') : 'Aucun candidat sélectionné';
    if (hidden) text += `, dont ${plural(hidden, 'masqué', 'masqués')} par le filtre`;
    text += files.template ? '.' : '. Choisissez un modèle Word pour continuer.';
  }
  $('selection').textContent = text;

  const possible = ready && files.template && !busy;
  $('create').textContent = n ? `Créer ${plural(n, 'formulaire', 'formulaires')}` : 'Créer les formulaires';
  $('create').setAttribute('aria-disabled', !(possible && n));
  $('cancel').hidden = !busy;
  for (const b of document.querySelectorAll('[data-one]')) b.setAttribute('aria-disabled', !possible);
}

$('search').addEventListener('input', renderRows);
$('department').addEventListener('change', renderRows);
$('reset').addEventListener('click', () => { resetFilters(); render(); $('search').focus(); });
$('pick-all').addEventListener('change', e => {
  for (const c of visible()) selected[e.target.checked ? 'add' : 'delete'](c.ligne);
  renderRows();
});

// --- Création ---

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function create(lines, button) {
  if (button.getAttribute('aria-disabled') === 'true') return;
  const single = button !== $('create');
  const mine = busy = new AbortController();
  update();

  const body = new FormData();
  body.append('excel', files.excel);
  body.append('template', files.template);
  body.append('rows', lines.join(','));
  if (single) body.append('as_docx', 'true');
  try {
    const resp = await call('/generate', body, mine.signal,
      `Création de ${plural(lines.length, 'formulaire', 'formulaires')}…`);
    const blob = await resp.blob();
    // Un .zip et un .docx commencent tous deux par « PK »
    if (await blob.slice(0, 2).text() !== 'PK') {
      throw new UserError('Le serveur a renvoyé un fichier inutilisable. Réessayez dans un instant.');
    }
    const day = new Date().toLocaleDateString('fr-CA');
    const sent = resp.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''(.+)/)?.[1];
    download(blob, single && sent ? decodeURIComponent(sent) : `Formulaires_${day}.zip`);

    const failed = Number(resp.headers.get('X-Forms-Failed'));
    const done = plural(lines.length - failed, 'formulaire créé', 'formulaires créés');
    if (failed) say(`${done}, ${failed} en échec. Consultez ERREURS.txt dans le fichier ZIP.`, 'error');
    else say(`${done}. Le fichier est dans vos téléchargements.`);
  } catch (err) {
    if (mine !== busy) return;   // une nouvelle liste a remplacé celle-ci
    if (err.name === 'AbortError') say('Création annulée.');
    else say(err instanceof UserError ? err.message : 'Le téléchargement a été interrompu. Réessayez.', 'error');
  } finally {
    if (mine === busy) busy = null;
    update();
  }
}

$('create').addEventListener('click', () => create([...selected].sort((a, b) => a - b), $('create')));
$('cancel').addEventListener('click', () => { busy?.abort(); $('create').focus(); });

// --- Démarrage ---

update();
fetch(API + '/health').catch(() => {});   // réveille le serveur pendant le choix des fichiers
if (window.indexedDB) {
  store('readonly', s => s.get('dernier')).then(file => {
    if (!file || files.template) return;
    $('remember').checked = true;
    setFile('template', file);
  }).catch(() => {});
}
