#!/usr/bin/env node
/**
 * Comptoir — Serveur API (prototype reel, executable)
 * =====================================================================
 * Le "vrai serveur" derriere la caisse, la borne et le site. Ecrit en
 * Node pur (aucune dependance a installer) pour qu'il tourne partout.
 *
 * Ce qu'il fait, pour de vrai :
 *   - catalogue produits + stock PAR BOUTIQUE (fleurs au gramme avec lots)
 *   - ventes : decrement du stock en FEFO (premier perime, premier sorti)
 *   - facturation : numerotation sequentielle + CHAINAGE PAR EMPREINTE
 *     (chaque facture porte l'empreinte de la precedente -> inalterabilite)
 *   - fidelite : credit/lecture des points via le connecteur myCred
 *   - multi-boutique : un franchise ne voit que SA boutique, l'admin voit tout
 *
 * LANCER :
 *     node comptoir-server.js
 *     (par defaut sur http://localhost:3000, mode fidelite = demo)
 *
 * MODE PRODUCTION (vrai myCred) : definir les variables d'environnement
 *     COMPTOIR_WP_URL=https://kingston-cbd.fr
 *     COMPTOIR_API_KEY=ta-cle-secrete           (la meme que dans wp-config.php)
 *     COMPTOIR_PTS_PER_EURO=1                    (ta regle de points)
 *     COMPTOIR_POINT_TYPE=mycred_default
 *
 * AUTH (prototype) : en-tete  x-comptoir-token  ->  admin-token | aix-token | marseille-token
 *
 * ENDPOINTS :
 *   GET  /api/health
 *   GET  /api/products[?boutique=aix]            (scope selon le role)
 *   GET  /api/customers/:ref                     (solde myCred)
 *   POST /api/sales   {items:[{productId,grams|qty}], customerRef?, payment}
 *   GET  /api/invoices[?boutique=aix]
 *   GET  /api/fiscal/verify                      (verifie la chaine d'empreintes)
 *   GET  /api/dashboard                          (admin = tout, franchise = sa boutique)
 *
 * PRODUCTION : remplacer le stockage en memoire par PostgreSQL + Row-Level
 * Security (isolation des boutiques au niveau base), et servir derriere HTTPS.
 * =====================================================================
 */
'use strict';

const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const fs = require('fs');
const pathmod = require('path');
const { ComptoirLoyalty } = require('./comptoir-loyalty-connector.js');
const efacture = require('./efacture.js');
const fiscal = require('./comptoir-fiscal.js'); // conformité loi anti-fraude TVA (NF525 : ISCA)

// Fichiers front-end servis par le serveur (une seule URL pour tout).
const STATIC = {
  '/': 'Comptoir-app.html', '/app': 'Comptoir-app.html', '/Comptoir-app.html': 'Comptoir-app.html',
  '/borne': 'borne-kingston.html', '/borne-kingston.html': 'borne-kingston.html',
  '/commande': 'centre-commande.html', '/centre-commande.html': 'centre-commande.html',
  '/appel': 'appel-kingston.html', '/appel-kingston.html': 'appel-kingston.html',
  '/jsqr.js': 'jsqr.js',
};
function serveStatic(res, file) {
  fs.readFile(pathmod.join(__dirname, file), function (err, data) {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('Introuvable'); }
    res.writeHead(200, { 'content-type': (String(file).slice(-3) === '.js' ? 'application/javascript' : 'text/html') + '; charset=utf-8', 'cache-control': 'no-cache, no-store, must-revalidate', 'pragma': 'no-cache', 'expires': '0' });
    res.end(data);
  });
}
// Photos produits enregistrees localement (dossier img/).
function serveImage(res, file) {
  file = String(file).replace(/[^a-zA-Z0-9._-]/g, '');
  fs.readFile(pathmod.join(IMG_DIR, file), function (err, data) {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('Image introuvable'); }
    const ext = (file.split('.').pop() || '').toLowerCase();
    const ct = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': ct, 'cache-control': 'public, max-age=86400', 'access-control-allow-origin': '*' });
    res.end(data);
  });
}

/* ----------------------------- Commandes (borne -> centre de commande) ---------------------------- */
let orders = [];
let orderSeq = 1;
const orderClients = []; // flux SSE connectes : { res, boutique }
function sseSend(client, event, data) {
  try { client.res.write('event: ' + event + '\n'); client.res.write('data: ' + JSON.stringify(data) + '\n\n'); } catch (e) {}
}
function broadcastOrder(order, event) {
  for (const c of orderClients) { if (!c.boutique || c.boutique === order.boutiqueId) sseSend(c, event || 'order', order); }
}
// Persistance : si DATABASE_URL est defini -> PostgreSQL (db-postgres.js). Sinon -> memoire (demo).
const PG = process.env.DATABASE_URL ? require('./db-postgres.js') : null;

const PORT = Number(process.env.PORT || 3000);
// Taux de fidelite : modifiable a chaud via /api/loyalty/config et persiste sur disque (la valeur reglee dans l'app prime sur l'env).
let POINTS_PER_EURO = Number(process.env.COMPTOIR_PTS_PER_EURO || 5);

/* ----------------------------- Donnees (en memoire ; PostgreSQL en prod) ---------------------------- */
// (Le registre des boutiques/franchises est defini plus bas : objet `boutiques` indexe par id.)

// ---- Identite legale par defaut (reseau). Sert de modele pour une nouvelle boutique. ----
const SELLER_DEFAULT = {
  name: process.env.COMPTOIR_SELLER_NAME || 'KINGSTON SARL',
  siren: process.env.COMPTOIR_SELLER_SIREN || '000000000',
  vat: process.env.COMPTOIR_SELLER_VAT || 'FR00000000000',
  address: process.env.COMPTOIR_SELLER_ADDRESS || '1 cours Mirabeau',
  zip: process.env.COMPTOIR_SELLER_ZIP || '13290',
  city: process.env.COMPTOIR_SELLER_CITY || 'Aix-en-Provence',
  country: 'FR',
};

// ---- Boutiques / franchises : registre PERSISTANT. Chaque boutique est souvent une entite legale propre
//      (son SIREN, sa TVA) -> ses factures sont emises sous SA propre identite, avec sa propre numerotation.
//      Extensible a chaud via l'ecran « Franchises » (POST /api/boutiques). ----
let boutiques = {
  aix:       { id: 'aix',       label: 'KINGSTON Aix',       prefix: 'AIX',  seller: Object.assign({}, SELLER_DEFAULT) },
  marseille: { id: 'marseille', label: 'KINGSTON Marseille', prefix: 'MARS', seller: Object.assign({}, SELLER_DEFAULT, { name: 'KINGSTON Marseille', address: '', zip: '13001', city: 'Marseille' }) },
  avignon:   { id: 'avignon',   label: 'KINGSTON Avignon',   prefix: 'AVI',  seller: Object.assign({}, SELLER_DEFAULT, { name: 'KINGSTON Avignon', address: '', zip: '84000', city: 'Avignon' }) },
};
function boutiqueIds() { return Object.keys(boutiques); }

// ---- Comptes : admin reseau + UN manager par boutique. Reconstruits quand le registre change. ----
const PASS_SALT = crypto.randomBytes(16);                       // sel de process (mots de passe via variables d'env)
function hashPass(p) { return crypto.scryptSync(String(p == null ? '' : p), PASS_SALT, 32); }
// Mot de passe PERSISTE (defini depuis l'ecran Franchises) : sel propre stocke avec l'empreinte.
function makeStoredPass(p) { const salt = crypto.randomBytes(16); const hash = crypto.scryptSync(String(p == null ? '' : p), salt, 32); return { salt: salt.toString('hex'), hash: hash.toString('hex') }; }
function verifyStoredPass(st, p) { try { const salt = Buffer.from(st.salt, 'hex'); const a = crypto.scryptSync(String(p == null ? '' : p), salt, 32); const h = Buffer.from(st.hash, 'hex'); return a.length === h.length && crypto.timingSafeEqual(a, h); } catch (e) { return false; } }
const DEFAULT_PASS = 'kingston';
let accounts = {};
const credentials = {};
let usingDefaultPass = false;
let adminCred = null;   // mot de passe admin PERSISTE (defini via /api/account/password) ; sinon COMPTOIR_PASS_ADMIN, sinon defaut
let adminEmail = '';    // e-mail de recuperation de l'admin reseau (optionnel, renseigne a la 1re connexion)
const resetCodes = {};  // { compte: { stored:{salt,hash}, exp, tries, email } } — codes de reinitialisation par e-mail (ephemeres, en memoire)
const recentSales = {}; // idempotence encaissement : { saleKey: { status, json, exp } } — evite les doublons (double-clic caisse, renvoi reseau)
function pruneRecentSales(){ const now = Date.now(); for (const k in recentSales) { if (recentSales[k].exp < now) delete recentSales[k]; } }

// ---- Comptes FRANCHISES (une personne -> plusieurs boutiques) et comptes VENDEURS (onglets autorises) ----
// Les comptes boutique historiques (1 login = 1 boutique) restent inchanges ; ces comptes s'ajoutent par-dessus.
let franchisees = {};   // { id: { id, name, email, boutiques:[bId], cred:{salt,hash}, mustChangePw, createdAt } }
let sellers = {};       // { id: { id, name, email, boutiques:[bId], tabs:[onglet], cred, mustChangePw, createdBy, createdAt } }
let posCategories = {}; // Classification de caisse propre à chaque boutique.
let posOrder = {};      // { boutiqueId: { categorie: [productId, ...] } } : ordre d'affichage de la caisse, PROPRE a chaque boutique
const SELLER_TABS = ['dash','activite','pos','borne','commandes','challenge','produits','stock','fidelite','journal','factu','conformite','royalties','pro','ponts'];
function cleanBoutiqueList(arr){ const out = []; (Array.isArray(arr) ? arr : []).forEach(function (x) { const id = String(x || '').trim().toLowerCase(); if (boutiques[id] && out.indexOf(id) < 0) out.push(id); }); return out; }
function cleanTabList(arr){ const out = []; (Array.isArray(arr) ? arr : []).forEach(function (x) { const t = String(x || '').trim(); if (SELLER_TABS.indexOf(t) >= 0 && out.indexOf(t) < 0) out.push(t); }); return out; }
function slugAccountId(s){ return String(s || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40); }
function accountIdTaken(id){ return !!(id === 'admin' || boutiques[id] || accounts[id] || franchisees[id] || sellers[id]); }
function killKindSessions(kindKey, uname){ for (const t of Object.keys(sessions)) { const s = sessions[t]; if (s && s.kind === kindKey && s.uname === uname) delete sessions[t]; } }
// Repercute une modification (boutiques / onglets / nom) sur les sessions DEJA ouvertes de ce compte.
function refreshKindSessions(kindKey, uname, rec){
  for (const t of Object.keys(sessions)) {
    const s = sessions[t]; if (!(s && s.kind === kindKey && s.uname === uname)) continue;
    s.name = rec.name || uname;
    s.boutiques = cleanBoutiqueList(rec.boutiques);
    if (kindKey === 'vendeur') s.tabs = cleanTabList(rec.tabs);
    if (s.boutiques.indexOf(s.boutiqueId) < 0) s.boutiqueId = s.boutiques[0] || null;
    if (!s.boutiqueId) delete sessions[t];
  }
}
// Carte VENDEUR : chaque famille de routes -> les onglets qui y donnent droit (au moins un requis).
// null = route commune (produits en lecture, sante, compte...) : les gardes de role existantes s'appliquent.
function vendeurTabsForPath(method, p){
  if (p === '/api/my-boutique') return method === 'POST' ? [] : null;   // identite legale : jamais modifiable par un vendeur
  if (p === '/api/pos-order') return ['pos'];                             // ordre d'affichage de la caisse
  if (p.indexOf('/api/royalties') === 0) return ['royalties'];
  if (p.indexOf('/api/journal') === 0) return ['journal', 'factu', 'conformite', 'activite'];
  if (p.indexOf('/api/factu/') === 0) return ['factu'];
  if (p.indexOf('/api/fiscal/') === 0) return ['conformite', 'factu'];
  if (p.indexOf('/api/facture') === 0) return ['journal', 'factu', 'pos'];
  if (p === '/api/invoices') return ['journal', 'factu', 'pos'];
  if (p === '/api/refund') return ['journal', 'pos'];
  if (p.indexOf('/api/pro/') === 0 || p === '/api/pro') return ['pro'];
  if (p.indexOf('/api/stock/') === 0) return ['stock'];
  if (p.indexOf('/api/trace/')===0) return ['pos','pro','stock','journal'];
  if (p === '/api/sales') return ['pos', 'borne'];
  if (p.indexOf('/api/loyalty/king-spin/') === 0) return ['pos'];
  if (p.indexOf('/api/loyalty/') === 0) return ['fidelite', 'pos', 'borne'];
  if (p.indexOf('/api/terminal/') === 0) return ['pos', 'ponts'];
  if (p === '/api/ponts' || p.indexOf('/api/pont/setup-token') === 0) return ['ponts'];
  if (p === '/api/dashboard' || p === '/api/analytics') return ['dash', 'activite'];
  if (p === '/api/challenge') return ['challenge', 'dash'];
  if (p.indexOf('/api/products') === 0 && method !== 'GET') return ['produits'];
  return null;
}
function genTempPass() {
  // Mot de passe temporaire lisible : sans caracteres ambigus (0/O, 1/l/I), 9 caracteres, garanti maj+min+2 chiffres.
  const U = 'ABCDEFGHJKLMNPQRSTUVWXYZ', L = 'abcdefghijkmnpqrstuvwxyz', D = '23456789', ALL = U + L + D;
  const pk = (s) => s[crypto.randomInt(s.length)];
  const out = [pk(U), pk(L), pk(D), pk(D)];
  for (let i = 0; i < 5; i++) out.push(pk(ALL));
  for (let i = out.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); const t = out[i]; out[i] = out[j]; out[j] = t; }
  return out.join('');
}
function rebuildAccounts() {
  usingDefaultPass = false;   // KT_DURCI : recalcule a chaque reconstruction (sinon l'alerte restait vraie pour toujours)
  for (const k of Object.keys(credentials)) delete credentials[k];
  accounts = { admin: { name: 'Lenny K.', role: 'admin', boutiqueId: null } };
  { const p = process.env.COMPTOIR_PASS_ADMIN;
    if (adminCred && adminCred.salt) credentials.admin = { stored: adminCred };   // mot de passe choisi dans « Mon compte » : prioritaire
    else if (p) credentials.admin = { hash: hashPass(p) };                        // sinon COMPTOIR_PASS_ADMIN (mot de passe initial d'amorçage)
    else { credentials.admin = { hash: hashPass(DEFAULT_PASS), isDefault: true }; usingDefaultPass = true; } }
  for (const id of boutiqueIds()) {
    const b = boutiques[id];
    accounts[id] = { name: 'Manager ' + (b.label || id), role: 'manager', boutiqueId: id };
    const envp = process.env['COMPTOIR_PASS_' + id.toUpperCase()];
    if (envp) credentials[id] = { hash: hashPass(envp) };
    else if (b.cred && b.cred.salt) credentials[id] = { stored: b.cred, isDefault: !!b.mustChangePw };
    else { credentials[id] = { hash: hashPass(DEFAULT_PASS), isDefault: true }; usingDefaultPass = true; }
  }
}
rebuildAccounts();
function checkPass(user, pass) {
  const c = (typeof user === 'string' && Object.prototype.hasOwnProperty.call(credentials, user)) ? credentials[user] : null; if (!c || !(c.stored || c.hash)) return false;
  if (c.stored) return verifyStoredPass(c.stored, pass);
  const a = hashPass(pass); return a.length === c.hash.length && crypto.timingSafeEqual(a, c.hash);
}

// Sessions : jeton aléatoire -> { name, role, boutiqueId, exp }. Expiration 7 jours.
const sessions = {};
const SESSION_TTL = 60 * 24 * 3600 * 1000;        // 60 jours : la caisse reste connectee (renouvele a chaque usage)
// Jeton de service OPTIONNEL pour l'automatisation/intégrations (réglé par l'exploitant, jamais en dur).
const API_TOKEN = process.env.COMPTOIR_API_TOKEN || '';
function newSession(user) { const a = accounts[user]; const token = crypto.randomBytes(24).toString('hex'); sessions[token] = { name: a.name, role: a.role, boutiqueId: a.boutiqueId, exp: Date.now() + SESSION_TTL }; persist(); return token; }
function sessionUser(token) {
  if (!token) return null;
  if (API_TOKEN && token === API_TOKEN) return { name: 'Service', role: 'admin', boutiqueId: null };
  const s = sessions[token]; if (!s) return null;
  if (s.exp <= Date.now()) { delete sessions[token]; return null; }
  s.exp = Date.now() + SESSION_TTL;   // glissant : tant que la caisse sert, elle reste connectee (persiste via les ecritures normales)
  return s;
}

const catalog = [
  { id: 'p1', name: 'Super BOOF',      cat: 'Fleurs',     unit: 'g', tiers: [[2, 5], [5, 11], [10, 20], [25, 45]] },
  { id: 'p2', name: 'Super Skunk',     cat: 'Fleurs',     unit: 'g', tiers: [[2, 5], [5, 11], [10, 20], [25, 45]] },
  { id: 'p3', name: 'King #5.1',       cat: 'King',       unit: 'g', tiers: [[2, 12], [5, 28], [10, 52], [25, 120]] },
  { id: 'p4', name: 'Tyson Paper',     cat: 'Accessoire', unit: 'u', price: 2 },
  { id: 'p5', name: 'Feuille Cloudz',  cat: 'Accessoire', unit: 'u', price: 3.5 },
  { id: 'p7', name: 'Plateau Raw Gold',cat: 'Collector',  unit: 'u', price: 50 },
];

// Stock par boutique : fleurs en lots (grammes + peremption), accessoires en unites.
let stock = {
  aix: {
    p1: { lots: [{ lot: 'BOOF-2604', g: 70, exp: '2027-04' }, { lot: 'BOOF-2605', g: 50, exp: '2027-06' }] },
    p2: { lots: [{ lot: 'SKNK-2603', g: 80, exp: '2027-03' }] },
    p3: { lots: [{ lot: 'KING-2602', g: 45, exp: '2027-02' }] },
    p4: { units: 60 }, p5: { units: 40 }, p7: { units: 5 },
  },
  marseille: {
    p1: { lots: [{ lot: 'BOOF-M01', g: 120, exp: '2027-05' }] },
    p3: { lots: [{ lot: 'KING-M01', g: 90, exp: '2027-04' }] },
    p4: { units: 100 }, p7: { units: 8 },
  },
  avignon: {
    p1: { lots: [{ lot: 'BOOF-A01', g: 40, exp: '2027-03' }] },
    p4: { units: 25 },
  },
};

// Produits personnalises (ajoutes / edites / importes) : persistes et fusionnes au catalogue de base.
let customProducts = [];
// Quand true : on masque le catalogue de demonstration et on n'expose QUE les produits importes/ajoutes.
let hideBaseCatalog = false;
// KT_POS_CATEGORIES_20261021: presentation only; never changes stock or historic sales.
function ktCategoryKey(v) { return String(v || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); }
function ktCategoryView(bId, rows) {
  const cfg = posCategories[bId] || { names: [], removed: [], assignments: {} };
  const names = new Map();
  const add = v => { const name = String(v || '').trim() || 'Sans catégorie', key = ktCategoryKey(name); if (key !== 'tout' && !names.has(key)) names.set(key, name); };
  (cfg.names || []).forEach(add);
  const products = rows.map(p => {
    let cat = (cfg.assignments || {})[p.id] || p.cat || 'Sans catégorie';
    if ((cfg.removed || []).includes(ktCategoryKey(cat)) || ktCategoryKey(cat) === 'tout') cat = 'Sans catégorie';
    add(cat);
    return Object.assign({}, p, { cat: names.get(ktCategoryKey(cat)) });
  });
  return { products, categories: Array.from(names.values()) };
}

function allCatalog() { return hideBaseCatalog ? customProducts.slice() : catalog.concat(customProducts); }
function findProduct(id) { return allCatalog().find((p) => p.id === id); }
function ensureStock(p) {
  for (const id of boutiqueIds()) {
    if (p.boutiqueId && p.boutiqueId !== id) continue;   // produit propre a une boutique : stock seulement chez elle
    if (!stock[id]) stock[id] = {};
    if (!stock[id][p.id]) stock[id][p.id] = (p.unit === 'g') ? { lots: [] } : { units: 0 };
  }
}
const IMG_DIR = process.env.COMPTOIR_IMG_DIR || pathmod.join(__dirname, 'img');

// ---- Réassort pro (B2B) : les franchisés commandent leur stock au réseau. Prix de gros = prix public x proRate ----
let proRate = Number(process.env.COMPTOIR_PRO_RATE || 0.5);   // 0.5 = -50% du prix public (réglable par l'admin)
let stockMoves = [];        // mouvements de stock manuels (ajout/retrait) : motif OBLIGATOIRE, trace persistante
let supplyOrders = [];      // commandes de réassort (B2B)
let supplySeq = 1;

// ---- Réassort B2B branché sur le site GROSSISTE kingbase.fr : catalogue + prix de gros (tels quels) + commandes ----
const PRO_WP_URL = (process.env.COMPTOIR_PRO_URL || 'https://kingbase.fr').replace(/\/$/, '');
const PRO_WP_KEY = process.env.COMPTOIR_PRO_KEY || '';
let proProducts = [];                 // catalogue de gros importe de kingbase.fr (SEPARE du catalogue retail)
let proLots = {};                     // n0 de lot par produit de gros (defini par l'admin) -> apparait sur la facture kingbase du franchise
let lastProSync = 0, proSyncing = false;
// ---- STOCK GROSSISTE (Basecamp / kingbase.fr) : la reference est GEREE DANS KINGTOOLS par l'admin,
// visible par les franchises (quantites dispo), decrementee a chaque commande, poussee vers le site. ----
let proStock = {};        // { productId: quantite dispo chez le grossiste (u ou g selon le produit) }
let proBuyPrice = {};     // { productId: prix d'ACHAT grossiste en € } — CONFIDENTIEL : admin uniquement
let proSellPrice = {};    // { productId: prix de VENTE aux franchises en € } — override admin, prime sur le prix du site et survit aux synchros
let proStockPush = { lastOkAt: 0, lastAt: 0, lastError: '', lastCount: 0 };   // etat des envois vers kingbase (Woo REST)
// ---- BLOCAGE du Réassort pro pour les franchises (decide par l'admin, jamais applique a l'admin) ----
// mode 'off' = ouvert a tous · 'all' = bloque pour TOUTES les boutiques · 'selected' = bloque pour ids[]
let proBlock = { mode: 'off', message: '', ids: [] };
function proManualBlockedFor(u) {
  if (!u || u.role !== 'manager') return false;                    // l'admin n'est JAMAIS bloque
  if (proBlock.mode === 'all') return true;
  if (proBlock.mode === 'selected') return (proBlock.ids || []).indexOf(u.boutiqueId) >= 0;
  return false;
}
// Bloque = blocage manuel de l'admin OU redevance impayee a l'echeance (regime automatique, voir royOverdue).
function proBlockedFor(u) {
  if (!u || u.role !== 'manager') return false;
  return proManualBlockedFor(u) || !!royOverdue(u.boutiqueId);
}
function proBlockMessage(u) {
  const manual = !u || proManualBlockedFor(u);
  const m = String(proBlock.message || '').trim() || 'Le réassort pro est momentanément fermé par le réseau KINGSTON. Contacte ton animateur réseau pour plus d\'informations.';
  const r = (u && u.role === 'manager') ? royOverdue(u.boutiqueId) : null;
  if (!r) return m;
  const rm = 'La redevance de ' + royMonthLabel(r.ym) + ' (facture ' + r.num + ', ' + royMoneyFr(r.ttc) + ' TTC) n\'est pas réglée — échéance dépassée le ' + royDateFr(r.echeance) + '.\nRègle-la en ligne : le réassort se débloque automatiquement dès le paiement.';
  return manual ? (m + '\n\n' + rm) : rm;
}
// Contenu d'une reponse « bloque » : message + redevance a payer (bouton Payer cote app).
function proBlockPayload(u) {
  const r = (u && u.role === 'manager') ? royOverdue(u.boutiqueId) : null;
  return { blocked: true, message: proBlockMessage(u), manual: proManualBlockedFor(u), royalty: r ? { num: r.num, ym: r.ym, mois: royMonthLabel(r.ym), ttc: r.ttc, echeance: r.echeance, payUrl: (r.pay && r.pay.state === 'pending') ? (r.pay.url || '') : '' } : null };
}
// ---- PRODUITS GROSSISTE AJOUTES A LA MAIN (admin) : varietes et references absentes du site kingbase.
// Ils survivent aux synchros du catalogue (stockes a part) et ne sont jamais pousses vers Woo (pas de wooId).
let proExtras = [];   // [{ id:'kx..', name, cat, unit:'g'|'u', proPrice? , source:'manuel', custom:true }]
// Renommages decides par l'admin : { productId: nouveau nom }. Applique apres chaque synchro kingbase
// (sinon la synchro horaire remettrait le nom du site) et pousse vers Woo quand le produit y est lie.
let proRename = {};
const ktParisDayFormatter=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Paris',year:'numeric',month:'2-digit',day:'2-digit'});
const ktParisHourFormatter=new Intl.DateTimeFormat('fr-FR',{timeZone:'Europe/Paris',hour:'2-digit',hourCycle:'h23'});
function ktParisDay(v){var d=new Date(v);if(!Number.isFinite(d.getTime()))return '';return ktParisDayFormatter.format(d); }
// ===== KT_WAREHOUSE_V1 : receptions et lots du stock grossiste =====
// Le total historique reste la reference. Sa part non ventilee n'est jamais transformee en lot fictif.
var warehouse = { version: 1, revision: 0, lots: [], receipts: [], moves: [], settings: {}, legacyCosts: {}, archived: {} };
function whRound(n) { return Math.round(n * 100) / 100; }
function whFail(message, status) { var e = new Error(message); e.status = status || 400; throw e; }
function whText(v, max) { return String(v == null ? '' : v).trim().slice(0, max || 160); }
function whId() { return crypto.randomBytes(12).toString('hex'); }
function whProduct(pid, includeArchived) { var p = allProProducts(includeArchived).find(function(x) { return x.id === pid; }); if (!p) whFail('Produit de gros introuvable.', 404); return p; }
function whService(p) { return p.sku === 'KT-REDEVANCE' || /^redevance de franchise$/i.test(p.name || ''); }
function whDay(v, optional) {
  if (!v && optional) return '';
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v)) || new Date(v).toISOString().slice(0, 10) !== v) whFail('Date invalide.');
  return v;
}
function whNumber(v, unit, positive) {
  if ((typeof v !== 'number' && typeof v !== 'string') || v === '' || (typeof v === 'string' && !v.trim())) whFail('Nombre requis.');
  var n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100000000 || (positive && n <= 0) || (unit === 'u' && !Number.isInteger(n)) || Math.abs(n * 100 - Math.round(n * 100)) > 0.00001) whFail('Quantite ou prix invalide (unites entieres, deux decimales maximum).');
  return whRound(n);
}
function whLots(pid) { return warehouse.lots.filter(function(l) { return l.pid === pid; }); }
function whExpired(l) { return l.qty>0 && l.expiry && l.expiry < new Date().toISOString().slice(0,10); }
function whAvailable(pid) { if(proStock[pid]==null)return null; return whRound(Math.max(0,proStock[pid]-whLots(pid).filter(whExpired).reduce(function(s,l){return s+l.qty;},0))); }
function whTracked(pid) { return whRound(whLots(pid).reduce(function(s,l) { return s + l.qty; }, 0)); }
function whLegacy(pid) { return whRound(Math.max(0, (proStock[pid] || 0) - whTracked(pid))); }
function whCaptureCost(pid) { if (!Object.prototype.hasOwnProperty.call(warehouse.legacyCosts, pid)) warehouse.legacyCosts[pid] = proBuyPrice[pid] == null ? null : proBuyPrice[pid]; }
function whAverage(pid) {
  var qty = proStock[pid]; if (!(qty > 0)) return null;
  var pool = whLegacy(pid), lc = Object.prototype.hasOwnProperty.call(warehouse.legacyCosts, pid) ? warehouse.legacyCosts[pid] : (proBuyPrice[pid] == null ? null : proBuyPrice[pid]);
  if (pool > 0 && lc == null) return null;
  var value = pool * (lc || 0), lots = whLots(pid);
  for (var l of lots) { if (l.qty > 0 && l.buy == null) return null; value += l.qty * (l.buy || 0); }
  return value / qty;
}
function whReprice(pid) { var avg = whAverage(pid); if (avg == null) delete proBuyPrice[pid]; else proBuyPrice[pid] = whRound(avg); }
function whMove(type, pid, lot, delta, reason, user, extra) {
  warehouse.moves.push(Object.assign({ id: whId(), date: new Date().toISOString(), type: type, pid: pid, lot: lot || '', delta: delta, reason: reason, who: (user && (user.name || user.uname)) || 'Systeme', productName:(allProProducts().find(function(p){return p.id===pid;})||{}).name || pid, unit:(allProProducts().find(function(p){return p.id===pid;})||{}).unit || '', stockAfter: proStock[pid] == null ? null : proStock[pid] }, extra || {}));
  warehouse.revision++;
}
function whRevision() {
  return crypto.createHash('sha256').update(JSON.stringify([warehouse.revision, proStock, proBuyPrice, proSellPrice, allProProducts().map(function(p) { return [p.id,p.name,p.proPrice,p.unit]; })])).digest('hex').slice(0, 24);
}
function whSnapshot() {
  return { retailProducts:allCatalog().filter(p=>!p.boutiqueId).map(p=>({id:p.id,name:p.name,unit:p.unit})), version: 'KT_WAREHOUSE_V1', revision: whRevision(), products: allProProducts().filter(function(p) { return !whService(p); }).map(function(p) {
    var setting = warehouse.settings[p.id] || {}, lots = whLots(p.id).map(function(l) { return Object.assign({}, l); }), pool = whLegacy(p.id);
    if (pool > 0) lots.unshift({ id: 'legacy:' + p.id, pid: p.id, code: 'Origine historique à compléter', legacy: true, qty: pool, initial: pool, buy: Object.prototype.hasOwnProperty.call(warehouse.legacyCosts,p.id) ? warehouse.legacyCosts[p.id] : (proBuyPrice[p.id] == null ? null : proBuyPrice[p.id]), received: '', expiry: '', supplier: '', reference: '' });
    return { retailProductId:setting.retailProductId||'',retailFactor:setting.retailFactor||1,id:p.id, name:p.name, sku:p.sku || p.id, family:p.cat || 'Gros', unit:p.unit === 'g' ? 'g' : 'u', sell:proUnitInfo(p).price, sitePrice:p.proPrice == null ? null : p.proPrice, tracked:proStock[p.id] != null, stock:proStock[p.id] == null ? null : proStock[p.id], available:whAvailable(p.id), threshold:setting.threshold == null ? null : setting.threshold, lots:lots, average:whAverage(p.id), linked:!!p.wooId && p.unit !== 'g', manual:p.source === 'manuel' };
  }), archivedProducts:allProProducts(true).filter(function(p){return warehouse.archived[p.id];}).map(function(p){return {id:p.id,name:p.name,sku:p.sku||p.id,unit:p.unit,archive:warehouse.archived[p.id]};}), receipts:warehouse.receipts.slice().reverse(), movements:warehouse.moves.slice(-2000).reverse(), push:{configured:proPushConfigured(),state:proStockPush}, site:PRO_WP_URL, historyTruncated:warehouse.moves.length > 2000 };
}
// Sauvegarder avant de confirmer : une reception ne doit pas disparaitre apres un redemarrage.
function whCommit(fn) {
  if (PG) whFail('Suivi des receptions indisponible avec ce mode de stockage.', 503);
  var old = { warehouse: JSON.parse(JSON.stringify(warehouse)), proStock:Object.assign({},proStock), proBuyPrice:Object.assign({},proBuyPrice), proSellPrice:Object.assign({},proSellPrice), proExtras:JSON.parse(JSON.stringify(proExtras)), proRename:Object.assign({},proRename), proProducts:JSON.parse(JSON.stringify(proProducts)) };
  try { var result = fn(); warehouse.revision++; writeDataFileNow(); return result; }
  catch(e) { warehouse=old.warehouse; proStock=old.proStock; proBuyPrice=old.proBuyPrice; proSellPrice=old.proSellPrice; proExtras=old.proExtras; proRename=old.proRename; proProducts=old.proProducts; if (!e.status) e.status=503; throw e; }
}
// Les reserves de reassort consomment les vrais lots, dans l'ordre des peremptions, puis le reliquat historique.
function whTake(pid, qty, user, reason, type, before) {
  whCaptureCost(pid);
  var left = qty, parts = [];
  whLots(pid).filter(function(l) { return l.qty > 0 && !whExpired(l); }).sort(function(a,b) { return (a.expiry || '9999').localeCompare(b.expiry || '9999') || (a.received || '').localeCompare(b.received || ''); }).forEach(function(l) {
    if (left <= 0) return; var q = Math.min(left,l.qty); l.qty=whRound(l.qty-q); left=whRound(left-q); parts.push({id:l.id,code:l.code,supplierCode:l.code,supplier:l.supplier,kingstonCode:l.kingstonCode||'',qty:q,expiry:l.expiry,ddm:l.ddm||'',receiptId:l.receiptId||'',receiptDate:l.received||''});
  });
  if (left > 0) parts.push({id:null,code:'',qty:left,expiry:''});
  var remaining = before == null ? (proStock[pid] || 0) : before;
  parts.forEach(function(l) { remaining = whRound(remaining-l.qty); whMove(type || 'Reservation reassort',pid,l.kingstonCode || l.code || 'Origine historique à compléter',-l.qty,reason,user,{stockAfter:remaining,lotId:l.id||null,kingstonCode:l.kingstonCode||'',ddm:l.ddm||'',expiry:l.expiry||''}); });
  return parts;
}
function whRestore(pid, parts, qty, user, reason) {
  if (Array.isArray(parts)) parts.forEach(function(a) { var l=warehouse.lots.find(function(x) { return x.id===a.id && x.pid===pid; }); if(l) l.qty=whRound(l.qty+a.qty); });
  whMove('Retour reservation',pid,(parts || []).map(function(a) { return a.code; }).filter(Boolean).join(', '),qty,reason,user,{lotIds:(parts||[]).map(function(p){return p.id;}).filter(Boolean)});
}
// Une preparation partielle libere exactement les lots non expedies ; une hausse les reserve a nouveau.
function whResizeReservation(it, quantity, order, user) {
  if (!Array.isArray(it.warehouseLots)) return;
  var current = whRound(it.warehouseLots.reduce(function(s,l){return s+l.qty;},0));
  if (quantity === current) return;
  if (quantity < current) {
    var back = whRound(current-quantity), left=back;
    for(var i=it.warehouseLots.length-1;i>=0 && left>0;i--) {
      var part=it.warehouseLots[i],q=Math.min(left,part.qty),l=warehouse.lots.find(function(x){return x.id===part.id && x.pid===it.productId;});
      if(l)l.qty=whRound(l.qty+q);part.qty=whRound(part.qty-q);left=whRound(left-q);whMove('Preparation partielle',it.productId,part.code||'',q,order.numero+' · quantite confirmee '+quantity,user,{lotId:part.id||null,ddm:part.ddm||'',expiry:part.expiry||''});
    }
    it.warehouseLots=it.warehouseLots.filter(function(p){return p.qty>0;});proStock[it.productId]=whRound((proStock[it.productId]||0)+back);
    // Per-lot return movements above preserve the original attribution.
  } else {
    var extra=whRound(quantity-current),parts=whTake(it.productId,extra,user,order.numero+' · complement de preparation');
    parts.forEach(function(part){var existing=it.warehouseLots.find(function(l){return l.id===part.id;});if(existing)existing.qty=whRound(existing.qty+part.qty);else it.warehouseLots.push(part);});
    proStock[it.productId]=whRound(proStock[it.productId]-extra);
  }
  it.lot=ktCustomerLotText(it);
  whReprice(it.productId);
}
function whLegacyStock(pid, before, user, reason) {
  var after=proStock[pid];
  if (before===after) return;
  if (after != null && before != null && after < before) whTake(pid,whRound(before-after),user,reason,'Correction historique',before);
  else whMove('Stock historique',pid,'',after == null ? null : whRound(after-(before || 0)),reason,user);
  if (whLots(pid).length) whReprice(pid);
}
function whReceipt(b,user) {
  var requestId=whText(b.requestId,100); if (!/^[a-zA-Z0-9_-]{12,100}$/.test(requestId)) whFail('Identifiant de reception requis.');
  var payload={supplier:whText(b.supplier),ref:whText(b.ref),date:whDay(b.date),note:whText(b.note,1000),lines:b.lines};
  var hash=crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  var replay=warehouse.receipts.find(function(r) { return r.requestId===requestId; });
  if(replay) { if(replay.hash!==hash)whFail('Cette reception a deja ete enregistree avec un autre contenu.',409); return {ok:true,receipt:replay,replayed:true}; }
  if(b.revision!==whRevision()) whFail('Le stock a change. Actualisez puis verifiez a nouveau la reception.',409);
  if(!payload.supplier || !payload.ref)whFail('Fournisseur et bon de livraison requis.');
  if(payload.date > new Date().toISOString().slice(0,10))whFail('La reception ne peut pas etre datee dans le futur.');
  if(!Array.isArray(b.lines) || !b.lines.length || b.lines.length > 100) whFail('Saisissez entre 1 et 100 lignes de reception.');
  var seen={}, prices={}, lines=b.lines.map(function(it) {
    var p=whProduct(whText(it.pid,80)); if(whService(p))whFail('Ce service ne gere pas de stock.');
    var code=whText(it.code,60), qty=whNumber(it.qty,p.unit,true), buy=whNumber(it.buy), ddm=ktDdm(it.ddm), expiry=ddm?ktDdmEnd(ddm):whDay(it.expiry,true);
    if(!code)whFail('Numero de lot fournisseur requis.');
    if(expiry && expiry < new Date().toISOString().slice(0,10))whFail('Un lot perime ne peut pas etre receptionne en stock disponible.');
    var key=p.id+'|'+code.toLowerCase(); if(seen[key])whFail('Regroupez les quantites du meme lot sur une seule ligne.'); seen[key]=true;
    // Each receipt owns a distinct Kingston lot, even when the supplier code repeats.
    var changeSell=it.changeSell===true, sell=changeSell?whNumber(it.sell):proUnitInfo(p).price;
    if(changeSell) { if(prices[p.id]!==undefined && prices[p.id]!==sell)whFail('Un seul prix de vente par produit.'); prices[p.id]=sell; }
    return {pid:p.id,name:p.name,unit:p.unit,code:code,qty:qty,buy:buy,expiry:expiry,ddm:ddm,changeSell:changeSell,sell:sell};
  });
  var receipt=whCommit(function() {
    var r={id:'REC-'+new Date().getUTCFullYear()+'-'+String(warehouse.receipts.length+1).padStart(5,'0'),requestId:requestId,hash:hash,supplier:payload.supplier,ref:payload.ref,date:payload.date,note:payload.note,createdAt:new Date().toISOString(),by:user.name || '',lines:lines};
    lines.forEach(function(it) {
      whCaptureCost(it.pid); var l={id:whId(),pid:it.pid,code:it.code,qty:it.qty,initial:it.qty,buy:it.buy,received:r.date,expiry:it.expiry,ddm:it.ddm,supplier:r.supplier,reference:r.ref,receiptId:r.id}; warehouse.lots.push(l);
      ktInternal(l); it.kingstonCode=l.kingstonCode;it.supplierCode=l.code;it.lotId=l.id; proStock[it.pid]=whRound((proStock[it.pid] || 0)+it.qty);
      if(it.changeSell) { var before=proUnitInfo(whProduct(it.pid)).price; proSellPrice[it.pid]=it.sell; whMove('Prix de vente',it.pid,it.code,null,r.id,user,{before:before,after:it.sell}); }
      whMove('Reception',it.pid,it.code,it.qty,r.id+' · '+r.supplier+' · '+r.ref,user,{receiptId:r.id,lotId:l.id,kingstonCode:l.kingstonCode,ddm:l.ddm,expiry:l.expiry});
    });
    lines.forEach(function(it) { whReprice(it.pid); });
    warehouse.receipts.push(r); return r;
  });
  schedulePushProStock(lines.map(function(l) {return l.pid;}));
  return {ok:true,receipt:receipt};
}
function whMutate(action,b,user) {
  if(b.revision!==whRevision())whFail('Les donnees ont change. Actualisez la fiche avant de recommencer.',409);
  var ids=[];
  var result=whCommit(function() {
    if(action==='product') {
      var name=whText(b.name,80),sku=whText(b.sku,80),unit=b.unit,cat=whText(b.family,40);
      if(!name || ['g','u'].indexOf(unit)<0 || !cat)whFail('Nom, famille et unite requis.');
      // KT_AUTO_PRODUCT_SKU_20261013: generated on the server, including archived references.
      if(!sku){const used=new Set(allProProducts(true).concat(allCatalog()).map(p=>String(p.sku||p.id).toUpperCase()));let seq=1;do{sku='KT-P-'+String(seq++).padStart(6,'0');}while(used.has(sku));}
      if(allProProducts(true).some(function(p) {return (p.sku || p.id).toLowerCase()===sku.toLowerCase();}))whFail('Reference deja utilisee.');
      var retail=b.retailProductId?allCatalog().find(x=>x.id===b.retailProductId&&!x.boutiqueId):null;
      if(b.retailProductId&&(!retail||retail.unit!==unit))whFail('Produit KingTools introuvable ou unité incompatible.');
      if(retail&&allProProducts(true).some(x=>(warehouse.settings[x.id]||{}).retailProductId===retail.id))whFail('Ce produit est déjà lié au catalogue Basecamp. Retrouvez sa fiche ou restaurez-la.',409);
      var p={id:'kx'+whId(),sku:sku,name:name,cat:cat,unit:unit,source:'manuel',custom:true,img:''};
      var sell=whNumber(b.sell),threshold=whNumber(b.threshold,unit); proExtras.push(p); proStock[p.id]=0; proSellPrice[p.id]=sell; warehouse.settings[p.id]={threshold:threshold};if(retail){warehouse.settings[p.id].retailProductId=retail.id;warehouse.settings[p.id].retailFactor=1;}
      whMove('Creation produit',p.id,'',0,'Fiche creee',user); return {productId:p.id};
    }
    var p=whProduct(whText(b.pid,80),action==='restore'),reason=whText(b.reason,500);
    if(action==='archive' || action==='restore') {
      if(whService(p))whFail('Ce service ne peut pas etre retire ici.');
      if(action==='restore') {
        if(!warehouse.archived[p.id])whFail('Ce produit est deja actif.',409);
        delete warehouse.archived[p.id];
        whMove('Restauration produit',p.id,'',null,'Retour au catalogue',user);
      } else {
        if(!reason)whFail('Motif du retrait obligatoire.');
        if((proStock[p.id]||0)>0 || whTracked(p.id)>0)whFail('Il reste du stock. Enregistrez une sortie justifiee avant de retirer ce produit.',409);
        if(supplyOrders.some(function(o){return ['recue','annulee'].indexOf(o.status)<0 && (o.items||[]).some(function(it){return it.productId===p.id;});}))whFail('Une commande en cours contient ce produit. Terminez-la avant de le retirer.',409);
        whMove('Retrait du catalogue',p.id,'',null,reason,user);
        warehouse.archived[p.id]={date:new Date().toISOString(),reason:reason,by:user.name||''};
      }
      return {productId:p.id};
    }
    if(action==='retailmap'){
      const target=allCatalog().find(x=>x.id===b.retailProductId&&!x.boutiqueId&&x.unit===p.unit);
      if(!target)whFail('Choisissez une référence caisse réseau avec la même unité.');
      const factor=p.unit==='g'?1:whNumber(b.factor,'u',true);if(factor>10000)whFail('Conditionnement invalide.');
      warehouse.settings[p.id]=Object.assign({},warehouse.settings[p.id],{retailProductId:target.id,retailFactor:factor});
      whMove('Correspondance caisse',p.id,'',null,'Réceptions futures vers '+target.name+' × '+factor,user);return {};
    }
    if(action==='settings') {
      var name=whText(b.name,80); if(!name)whFail('Nom requis.');
      warehouse.settings[p.id]=Object.assign({},warehouse.settings[p.id],{threshold:whNumber(b.threshold,p.unit)}); p.name=name; if(p.source!=='manuel')proRename[p.id]=name;
      whMove('Fiche produit',p.id,'',null,'Nom et seuil mis a jour',user); return {};
    }
    if(action==='manual-lot'){
      if(b.noReason===true)reason='Sans justification';
      if(!reason)whFail('Saisissez un motif ou choisissez Sans justification.');
      if(whService(p))whFail('Ce produit ne gère pas de stock.');
      const qty=whNumber(b.qty,p.unit,true),buy=whNumber(b.buy),sell=whNumber(b.sell),ddm=ktDdm(b.ddm),expiry=ktDdmEnd(ddm),code=whText(b.code,60);
      if(expiry&&expiry<ktParisDay(Date.now()))whFail('DDM dépassée.');
      if(code&&warehouse.lots.some(l=>String(l.kingstonCode||'').toLowerCase()===code.toLowerCase()))whFail('Ce numéro de lot Basecamp existe déjà.');
      whCaptureCost(p.id);
      const lot={id:whId(),pid:p.id,code:'',kingstonCode:code,qty,initial:qty,buy,ddm,expiry,received:ktParisDay(Date.now()),supplier:'',reference:'Ajout manuel Basecamp',manual:true};
      warehouse.lots.push(lot);ktInternal(lot);proStock[p.id]=whRound((proStock[p.id]||0)+qty);proSellPrice[p.id]=sell;
      whMove('Ajout manuel Basecamp',p.id,lot.kingstonCode,qty,reason,user,{lotId:lot.id,kingstonCode:lot.kingstonCode,manual:true,ddm,buy,sell});whReprice(p.id);ids.push(p.id);return {lotId:lot.id,kingstonCode:lot.kingstonCode};
    }
    if(!reason)whFail('Motif ou justificatif obligatoire.');
    if(action==='price') { var sell=whNumber(b.sell),old=proUnitInfo(p).price; proSellPrice[p.id]=sell; whMove('Prix de vente',p.id,'',null,reason,user,{before:old,after:sell}); ids.push(p.id); return {}; }
    var legacy=b.lotId==='legacy:'+p.id, l=legacy?null:warehouse.lots.find(function(x) {return x.id===b.lotId && x.pid===p.id;});
    if(!l && !legacy)whFail('Lot introuvable.',404);
    if(action==='internalcode'){if(!l)whFail('Identifiez d’abord le lot fournisseur.');ktInternal(l);whMove('Lot Kingston genere',p.id,l.code,null,reason,user,{kingstonCode:l.kingstonCode,lotId:l.id});return {};}
    whCaptureCost(p.id);
    if(action==='allocate') {
      if(!legacy)whFail('Selectionnez le stock anterieur a ventiler.');
      var qty=whNumber(b.qty,p.unit,true),code=whText(b.code,60),supplier=whText(b.supplier),buy=whNumber(b.buy),expiry=whDay(b.expiry,true);
      if(qty>whLegacy(p.id))whFail('Quantite superieure au stock a ventiler.');
      if(!code || !supplier)whFail('Numero de lot et fournisseur requis.');
      if(whLots(p.id).some(function(x) {return x.code.toLowerCase()===code.toLowerCase();}))whFail('Ce numero de lot existe deja.');
      warehouse.lots.push({id:whId(),pid:p.id,code:code,qty:qty,initial:qty,buy:buy,received:'',expiry:expiry,supplier:supplier,reference:'Reprise du stock existant',kingstonCode:'KT-'+new Date().getUTCFullYear()+'-'+whId().slice(0,12).toUpperCase()});
      whMove('Ventilation du stock anterieur',p.id,code,0,reason,user,{allocated:qty}); whReprice(p.id); ids.push(p.id); return {};
    }
    if(action==='lotprice') {
      var cost=whNumber(b.buy),old=legacy?warehouse.legacyCosts[p.id]:l.buy;
      if(legacy)warehouse.legacyCosts[p.id]=cost;else l.buy=cost;
      whReprice(p.id);whMove('Cout d achat corrige',p.id,legacy?'Stock anterieur':l.code,null,reason,user,{before:old,after:cost,lotId:l?l.id:null});return {};
    }
    if(action!=='adjust' && action!=='out')whFail('Operation inconnue.',404);
    var old=legacy?whLegacy(p.id):l.qty,q=whNumber(b.qty,p.unit,action==='out');
    if(action==='out' && q>old)whFail('Sortie superieure au stock du lot.');
    var delta=action==='out'?-q:whRound(q-old);if(!delta)whFail('Quantite inchangee.');
    if(l)l.qty=whRound(old+delta);proStock[p.id]=whRound((proStock[p.id] || 0)+delta);
    whMove(action==='out'?'Sortie manuelle':'Correction de stock',p.id,legacy?'Stock anterieur':l.code,delta,reason,user,{lotId:l?l.id:null,ddm:l?l.ddm||'':'',expiry:l?l.expiry||'':''});whReprice(p.id);ids.push(p.id);return {};
  });
  if(ids.length)schedulePushProStock(ids);
  return Object.assign({ok:true},result);
}
// KT_BASECAMP_V3: read-only overview, Paris calendar and existing accounting amounts.
function bcOverview(period,bid,now){
 var today=ktParisDay(now),month=today.slice(0,7),year=today.slice(0,4);
 var prefix=period==='year'?year:period==='month'?month:today;
 var n=period==='year'?12:period==='month'?new Date(Number(year),Number(month.slice(5)),0).getDate():24;
 var points=Array.from({length:n},function(_,i){return {label:period==='day'?String(i).padStart(2,'0')+'h':period==='month'?String(i+1):['Jan','Fév','Mar','Avr','Mai','Juin','Juil','Août','Sep','Oct','Nov','Déc'][i],orders:0,royalties:0};});
 function put(date,value,key){var dt=new Date(date);if(!Number.isFinite(dt.getTime()))return;var day=ktParisDay(dt);if(!day.startsWith(prefix))return;var index=period==='year'?Number(day.slice(5,7))-1:period==='month'?Number(day.slice(8,10))-1:Number(ktParisHourFormatter.formatToParts(dt).find(function(p){return p.type==='hour';}).value);if(points[index])points[index][key]+=Number(value)||0;}
 var paid=supplyOrders.filter(function(o){return (!bid||o.boutiqueId===bid)&&['envoyee','preparation','preparee','expediee','retrait','recue'].includes(o.status);});
 paid.forEach(function(o){put(o.paidAt||o.ts,o.totalConfirme!=null?o.totalConfirme:o.total,'orders');});
 royaltyInvoices.filter(function(r){return !bid||r.boutiqueId===bid;}).forEach(function(r){put(r.date,r.ht,'royalties');});
 var settled=royaltyInvoices.filter(function(r){return (!bid||r.boutiqueId===bid)&&r.type==='facture'&&royPaid(r)&&ktParisDay(r.regleeAt).startsWith(month);});
 return {period:period,points:points,orders:whRound(points.reduce(function(s,p){return s+p.orders;},0)),royalties:whRound(points.reduce(function(s,p){return s+p.royalties;},0)),completed:paid.filter(function(o){return o.status==='recue'&&ktParisDay(o.receivedAt||(o.stepAt||{}).recue||0)===today;}).length,paidRoyalties:settled.length,paidRoyaltyAmount:whRound(settled.reduce(function(s,r){return s+Number(r.ht||0);},0)),recent:paid.slice().sort(function(a,b){return (b.paidAt||b.ts)-(a.paidAt||a.ts);}).slice(0,5).map(function(o){return {id:o.id,numero:o.numero,label:(boutiques[o.boutiqueId]||{}).label||o.boutiqueId,status:o.status,total:o.totalConfirme!=null?o.totalConfirme:o.total,ts:o.paidAt||o.ts};})};
}

// KT_TRACE_V2 — immutable supplier/Kingston/franchise lineage.
function ktInternal(l){
 if(!l.kingstonCode){var seq=Math.max(Number(warehouse.kingstonSequence)||0,warehouse.lots.reduce(function(n,x){var m=String(x.kingstonCode||'').match(/^KST-\d{6}-(\d+)$/);return Math.max(n,m?Number(m[1]):0);},0))+1;
 warehouse.kingstonSequence=seq;l.kingstonCode='KST-'+(l.received||ktParisDay(new Date())).slice(2).replace(/-/g,'')+'-'+String(seq).padStart(3,'0');}return l.kingstonCode;
}
function ktDdm(value){
 var s=String(value||'').trim();if(!s)return '';
 if(/^\d{2}\/\d{4}$/.test(s))s=s.slice(3)+'-'+s.slice(0,2);
 if(!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(s))whFail('DDM invalide : indiquez un mois et une année (ex. 09/2027).');return s;
}
function ktDdmEnd(s){return s?new Date(Date.UTC(Number(s.slice(0,4)),Number(s.slice(5,7)),0)).toISOString().slice(0,10):'';}
function ktLotHistory(id){
 var l=warehouse.lots.find(function(x){return x.id===id;});if(!l)whFail('Lot introuvable.',404);
 var product=allProProducts(true).find(function(p){return p.id===l.pid;})||{};
 return {product:{name:product.name||l.pid,unit:product.unit||''},lot:l,receipts:warehouse.receipts.filter(function(r){return r.lines.some(function(x){return x.lotId===id;});}),movements:warehouse.moves.filter(function(m){return m.lotId===id||(m.lotIds||[]).includes(id);}),distributions:ktTrace({role:'admin'},'').filter(function(r){return r.lotId===id;}),legacyHistory:!l.receiptId};
}

// Read-only local order state: no Woo refresh or accounting recalculation.
function ktOrderNotifications(user){
 const deferred=kdRows(user).map(r=>({id:r.orderId,numero:r.order,status:r.state,stage:'differee',ready:false,canReceive:r.state==='shipped',eventKey:r.orderId+':'+r.productId+':'+r.updatedAt,title:r.state==='shipped'?(r.mode==='retrait'?'Votre complément est prêt à retirer':'Votre complément est expédié'):r.state==='prepared'?'Votre complément est en préparation':'Produit en attente de réapprovisionnement',message:r.product+' · '+r.qty+' '+r.unit+' : '+(r.state==='shipped'?'confirmez sa réception à son arrivée.':'reste prévu dans votre commande. Inutile de recommander.')+(r.eta?' Date estimée : '+r.eta+'.':'')}));
 return deferred.concat(supplyOrders.filter(function(o){return o.boutiqueId===user.boutiqueId&&['preparation','preparee','retrait','expediee'].includes(o.status)&&o.items.some(it=>!it.deferred&&(it.warehouseLots||[]).some(p=>!p.reception?.validatedAt));}).map(function(o){
  var mode=o.shipMode||o.shipChoice||(o.shippingQuote||{}).mode||'',ready=o.status==='retrait'||(o.status==='preparee'&&mode==='retrait');
  var stage=o.status==='preparation'?'preparation':o.status==='expediee'?'expediee':ready?'retrait':'preparee',at=o.stepAt||{};
  return {id:o.id,numero:o.numero,status:o.status,stage:stage,ready:ready,canReceive:['retrait','expediee'].includes(o.status),eventKey:o.id+':'+stage+':'+(stage==='retrait'?(at.preparee||at.retrait||o.ts||0):(at[o.status]||o.ts||0)),title:stage==='preparation'?'Commande en préparation':ready?'Votre commande est prête à récupérer':stage==='expediee'?'Votre commande est expédiée':'Votre commande est préparée',message:o.items.some(kdOpen)?'Les produits disponibles suivent ce parcours. Les produits différés restent suivis séparément dans la commande.':stage==='preparation'?'Kingston prépare votre commande.':ready?'Votre commande vous attend chez Kingston.':stage==='expediee'?'Votre commande est en route vers votre boutique.':mode==='poste'?'La préparation est terminée. L’expédition sera confirmée séparément.':'La préparation est terminée. Le mode de remise reste à confirmer.'};
 })).sort(function(a,b){return Number(b.id)-Number(a.id);});
}

function ktEditFranchiseLot(order,b,user){
 if(user.role!=='admin')whFail('Réservé à l’administrateur réseau.',403);
 if(!['attente','envoyee','preparation','preparee'].includes(order.status)||order.restocked||(order.stepAt&&(order.stepAt.expediee||order.stepAt.retrait||order.stepAt.recue)))whFail('Lot verrouillé après expédition ou mise à disposition.',409);
 var it=order.items.find(function(x){return x.productId===b.productId;}),index=Number(b.partIndex),part=it&&Number.isInteger(index)&&(it.warehouseLots||[])[index];
 if(!part||part.qty<=0||part.id!==(b.lotId||null))whFail('Attribution de lot introuvable. Rechargez la commande.',409);
 if(String(b.previousCode||'')!==String(part.franchiseCode||''))whFail('Le numéro a changé. Rechargez la commande.',409);
 if(part.kingstonCode&&part.franchiseCode===part.kingstonCode)whFail('Le numéro Kingston est commun à Basecamp et aux boutiques et ne peut pas être modifié ici.',409);
 var code=String(b.code||'').trim(),reason=whText(b.reason,300);
 if(!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/.test(code))whFail('Numéro requis : 1 à 80 caractères, lettres, chiffres, points, tirets, / ou _.');
 if(!reason)whFail('Indiquez le motif du changement.');
 if(code===part.franchiseCode)return {ok:true,order:order};
 if(supplyOrders.some(function(o){return (o.items||[]).some(function(x){return (x.warehouseLots||[]).some(function(p){return p!==part&&[p.franchiseCode].concat((p.franchiseCodeHistory||[]).map(function(h){return h.before;})).some(function(c){return c&&c.toLowerCase()===code.toLowerCase();});});});}))whFail('Ce numéro est déjà attribué à un autre lot franchise.',409);
 var before=JSON.parse(JSON.stringify(order));
 try{return whCommit(function(){var old=part.franchiseCode||'';part.franchiseCode=code;part.franchiseCodeHistory=part.franchiseCodeHistory||[];part.franchiseCodeHistory.push({before:old,after:code,date:new Date().toISOString(),by:user.name||user.uname||'',reason:reason});whMove('Numero de lot franchise',it.productId,part.supplierCode||part.code||'',null,order.numero+' · '+reason,user,{lotId:part.id||null,boutiqueId:order.boutiqueId,orderId:order.id,kingstonCode:part.kingstonCode||'',before:old,after:code});return {ok:true,order:order};});}
 catch(e){Object.keys(order).forEach(function(k){delete order[k];});Object.assign(order,before);throw e;}
}

// Automatic lot identities are stable; existing printed codes are never rewritten.
function ktNextFranchiseCode(o){
 const b=boutiques[o.boutiqueId]||{},prefix=String(b.prefix||o.boutiqueId||'KING').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9]/g,'').slice(0,12)||'KING';
 const day=ktParisDay(o.paidAt||Date.now()).replace(/-/g,'').slice(2),key=prefix+'-'+day;
 warehouse.franchiseSeq=warehouse.franchiseSeq||{};
 let n=warehouse.franchiseSeq[key]||0,code;
 const used=new Set(supplyOrders.flatMap(x=>(x.items||[]).flatMap(i=>(i.warehouseLots||[]).flatMap(p=>[p.franchiseCode,...(p.franchiseCodeHistory||[]).map(h=>h.before)]))));
 do{code=key+'-'+String(++n).padStart(3,'0');}while(used.has(code));
 warehouse.franchiseSeq[key]=n;return code;
}
function ktFranchiseLots(o){
 (o.items||[]).forEach(it=>(it.warehouseLots||[]).forEach(part=>{
  const parent=warehouse.lots.find(l=>l.id===part.id);
  // Capture provenance once, retain it even after the source lot is exhausted.
  if(parent&&!part.originKnown){Object.assign(part,{kingstonCode:ktInternal(parent),supplierCode:parent.code,supplier:parent.supplier,ddm:parent.ddm||'',expiry:parent.expiry||'',receiptId:parent.receiptId||'',receiptDate:parent.received||'',originKnown:true});}
  if(!part.franchiseCode)part.franchiseCode=part.kingstonCode||ktNextFranchiseCode(o);
  if(!parent&&!part.originKnown)part.originKnown=false;
 }));
}
function ktLotSnapshot(l,qty){return {lot:l.lot||'',qty:qty,warehouseLotId:l.warehouseLotId||null,supplierLot:l.supplierLot||'',kingstonLot:l.kingstonLot||'',supplier:l.supplier||'',ddm:l.ddm||'',expiry:l.supplierExpiry||l.exp||'',receiptId:l.receiptId||'',receiptDate:l.receiptDate||'',supplyOrder:l.supplyOrder||'',originKnown:l.originKnown===true};}
function ktLotExpiry(l){const e=l.supplierExpiry||l.exp||'';return /^\d{4}-\d{2}$/.test(e)?ktDdmEnd(e):e;}
function ktTakeRetail(s,qty,unit,lotCode){
 const round=n=>Math.round(n*1000)/1000, key=unit==='g'?'g':'qty',today=ktParisDay(Date.now());
 const allLots=unit==='g'?(s.lots||[]):(s.unitLots||[]);
 const selected=lotCode!=null;
 if(selected&&(typeof lotCode!=='string'||!lotCode.trim()))throw new Error('Numéro de lot invalide');
 const lots=selected?allLots.filter(l=>(l.lot||'__KT_LEGACY__')===lotCode||(l.aliases||[]).includes(lotCode)):allLots;
 if(selected&&!lots.length&&!(unit==='u'&&lotCode==='__KT_LEGACY__'))throw new Error('Lot inconnu pour ce produit dans cette boutique');
 const pool=(selected&&lotCode!=='__KT_LEGACY__')||unit==='g'?0:Math.max(0,s.units-allLots.reduce((a,l)=>a+l.qty,0));
 const available=lots.filter(l=>!ktLotExpiry(l)||ktLotExpiry(l)>=today).reduce((a,l)=>a+l[key],pool);
 if((unit==='u'?Math.min(s.units,available):available)+1e-8<qty)throw new Error(selected?'Stock insuffisant ou lot périmé pour le lot choisi : '+lotCode:'Stock insuffisant ou lot périmé');
 let left=qty;const parts=[];
 // A 2/5/10 g pouch sale uses an available prepared pouch of that size first, then FEFO.
 const prepared=l=>unit==='g'&&(l.packages||[]).some(b=>b.size===qty&&b.remainingGrams>=qty);
 lots.filter(l=>l[key]>0&&(!ktLotExpiry(l)||ktLotExpiry(l)>=today)).sort((a,b)=>Number(prepared(b))-Number(prepared(a))||(ktLotExpiry(a)||'9999').localeCompare(ktLotExpiry(b)||'9999')).forEach(l=>{if(left<=0)return;const q=Math.min(left,l[key]);l[key]=round(l[key]-q);if(unit==='g'){let used=q;for(const pack of (l.packages||[]).slice().sort((a,b)=>Number(b.size===qty)-Number(a.size===qty))){const take=Math.min(used,pack.remainingGrams);pack.remainingGrams=round(pack.remainingGrams-take);used=round(used-take);if(used<=0)break;}}left=round(left-q);parts.push(ktLotSnapshot(l,q));});
 if(left>0)parts.push(ktLotSnapshot({lot:'Stock historique · origine inconnue'},left));
 if(unit==='u')s.units=round(s.units-qty);
 // Keep depleted lots in inventory history; zero quantities never count as available.
 return parts;
}
function ktRetailTarget(it,bId){
 const cfg=warehouse.settings[it.productId]||{},cat=allCatalog().filter(p=>!p.boutiqueId||p.boutiqueId===bId);
 const norm=s=>String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]/g,'');
 let p=cat.find(p=>p.id===(cfg.retailProductId||it.productId)&&p.unit===it.unit);
 if(!p&&!cfg.retailProductId){const candidates=cat.filter(p=>p.unit===it.unit&&norm(p.name)===norm(it.name));if(candidates.length===1)p=candidates[0];}
 // An unmapped wholesale reference remains separate; never mix similarly named strains.
 return {id:p?p.id:it.productId,factor:p?(cfg.retailFactor||1):1,matched:!!p};
}

// KT_SHARED_KINGSTON_LOT_20261008
function ktMergeDelivery(list,lot,o,it){
 const key=it.unit==='g'?'g':'qty',q=lot[key];
 const matches=lot.warehouseLotId&&lot.kingstonLot?list.filter(l=>l.warehouseLotId===lot.warehouseLotId):[];
 if(matches.some(l=>(l.supplierExpiry||'')!==(lot.supplierExpiry||'')||(l.ddm||'')!==(lot.ddm||'')))whFail('DDM incohérente pour le même lot Kingston : contactez Basecamp.',409);
 const deliveryKey=o.numero+'|'+it.productId+'|'+(lot.warehouseLotId||lot.lot);
 if(matches.some(l=>(l.deliveries||[]).some(d=>d.key===deliveryKey)||l.supplyOrder===o.numero))whFail('Cette livraison figure déjà dans le stock.',409);
 const delivery={key:deliveryKey,order:o.numero,orderId:o.id,productId:it.productId,qty:q,unit:it.unit,at:new Date().toISOString()};
 if(!matches.length){lot.deliveries=[delivery];list.push(lot);return lot;}
 const target=matches[0],aliases=new Set();
 for(const l of matches){if(l.lot)aliases.add(l.lot);for(const a of l.aliases||[])aliases.add(a);}
 aliases.add(lot.lot);
 target[key]=Math.round((matches.reduce((n,l)=>n+(l[key]||0),0)+q)*1000)/1000;
 target.packages=matches.flatMap(l=>l.packages||[]);
 target.deliveries=matches.flatMap(l=>l.deliveries||[{order:l.supplyOrder,legacy:true}]);target.deliveries.push(delivery);
 target.lot=lot.kingstonLot;target.aliases=[...aliases].filter(a=>a!==target.lot);
 for(const other of matches.slice(1))list.splice(list.indexOf(other),1);
 return target;
}

function ktReceiveOrder(o){
 if(o.restocked)return;
 if(o.items.some(kdOpen))whFail('Utilisez la réception des produits expédiés.',409);
 ktFranchiseLots(o);const sk=stock[o.boutiqueId]||(stock[o.boutiqueId]={});
 for(const it of o.items){
  const qty=it.qtyConfirmed==null?it.qty:it.qtyConfirmed;if(qty<=0)continue;
  const target=ktRetailTarget(it,o.boutiqueId);it.retailProductId=target.id;it.retailFactor=target.factor;it.retailMapped=target.matched;
  let s=sk[target.id];if(!s)s=sk[target.id]=it.unit==='g'?{lots:[]}:{units:0,unitLots:[]};
  if(it.unit==='g'&&!Array.isArray(s.lots))s.lots=[];
  if(it.unit!=='g'){if(!Array.isArray(s.unitLots))s.unitLots=[];s.units=(s.units||0)+qty*target.factor;}
  let left=qty;
  for(const part of it.warehouseLots||[]){const q=Math.min(left,part.qty);if(q<=0)continue;
   const lot={lot:part.franchiseCode,g:it.unit==='g'?q:undefined,qty:it.unit==='g'?undefined:q*target.factor,exp:part.expiry?part.expiry.slice(0,7):'',warehouseLotId:part.id||null,supplierLot:part.supplierCode||'',kingstonLot:part.kingstonCode||'',supplier:part.supplier||'',ddm:part.ddm||'',supplierExpiry:part.expiry||'',receiptId:part.receiptId||'',receiptDate:part.receiptDate||'',supplyOrder:o.numero,originKnown:part.originKnown===true};
   ktMergeDelivery(it.unit==='g'?s.lots:s.unitLots,lot,o,it);left-=q;
  }
  if(left>0)(it.unit==='g'?s.lots:s.unitLots).push({lot:'Historique '+o.numero,g:it.unit==='g'?left:undefined,qty:it.unit==='g'?undefined:left*target.factor,originKnown:false,supplyOrder:o.numero});
 }
 o.restocked=true;o.receivedAt=Date.now();
}
function ktSalesTrace(user,code){
 const out=[],codes=new Set([code]);
 for(const o of supplyOrders){if(user.role!=='admin'&&o.boutiqueId!==user.boutiqueId)continue;for(const it of o.items||[])for(const p of it.warehouseLots||[])if(p.franchiseCode===code&&p.kingstonCode)codes.add(p.kingstonCode);}
 for(const inv of invoices){if(user.role!=='admin'&&inv.boutiqueId!==user.boutiqueId)continue;
  for(const line of inv.lines||[])for(const lot of line.lots||[]){if(code&&!(user.role==='admin'?[lot.lot,lot.kingstonLot,lot.supplierLot,lot.warehouseLotId]:[lot.lot,lot.kingstonLot]).some(c=>codes.has(c)))continue;
   out.push({ticket:inv.num,date:inv.date,boutiqueId:inv.boutiqueId,product:line.produit,productId:line.productId,unit:line.grams?'g':'u',qty:lot.qty,refunded:!!inv.refunded,...lot});
  }
 }return out;
}
function ktLabelAccess(user,bId){if(!user||!(user.role==='admin'||(user.boutiqueId&&user.boutiqueId===bId)))whFail('Hors de votre boutique.',403);}
function ktOrderLabels(o,user){
 ktLabelAccess(user,o.boutiqueId);if(['attente','annulee'].includes(o.status))whFail('Étiquettes disponibles après paiement.',409);
 return {title:o.numero,kind:'franchise',labels:(o.items||[]).flatMap(it=>(it.warehouseLots||[]).filter(p=>p.qty>0).map(p=>({product:it.name,qty:p.qty,unit:it.unit,lot:p.franchiseCode||'',kingstonLot:p.kingstonCode||'',supplierLot:p.supplierCode||'',supplier:p.supplier||'',ddm:p.ddm||'',expiry:p.expiry||'',originKnown:p.originKnown===true,boutique:(boutiques[o.boutiqueId]||{}).label||o.boutiqueId,order:o.numero}))) };
}
function ktSaleLabels(inv,user){
 ktLabelAccess(user,inv.boutiqueId);if(inv.total<0||inv.refunded)whFail('Ticket annulé ou remboursé : impression désactivée.',409);
 return {title:inv.num,kind:'client',labels:(inv.lines||[]).flatMap(l=>(l.lots||[]).map(p=>({...p,product:l.produit,unit:l.grams?'g':'u',qty:p.qty,boutique:(boutiques[inv.boutiqueId]||{}).label||inv.boutiqueId,ticket:inv.num})))};
}

function ktTrace(user,q){
 var rows=[];
 supplyOrders.filter(function(o){return (user.role==='admin'||o.boutiqueId===user.boutiqueId);}).forEach(function(o){
  o.items.forEach(function(it){(it.warehouseLots||[]).forEach(function(part){
   var l=warehouse.lots.find(function(x){return x.id===part.id;});
   rows.push({orderId:o.id,lotId:part.id||null,ddm:part.ddm||(l&&l.ddm)||'',expiry:part.expiry||(l&&l.expiry)||'',receiptId:part.receiptId||(l&&l.receiptId)||'',receiptDate:part.receiptDate||(l&&l.received)||'',productId:it.productId,product:it.name,unit:it.unit,qty:part.qty,supplierCode:part.supplierCode||(l&&l.code)||'',supplier:part.supplier||(l&&l.supplier)||'',kingstonCode:part.kingstonCode||(l&&l.kingstonCode)||'',franchiseCode:part.franchiseCode||'',franchiseCodeHistory:part.franchiseCodeHistory||[],boutiqueId:o.boutiqueId,boutique:(boutiques[o.boutiqueId]||{}).label||o.boutiqueId,order:o.numero,status:part.reception?.validatedAt?'recue':o.status,receivedAt:part.reception?.validatedAt||o.receivedAt||null,originKnown:!!l});
  });});
 });
 if(user.role!=='admin')rows.forEach(r=>{delete r.supplier;delete r.supplierCode;delete r.receiptId;delete r.receiptDate;delete r.franchiseCodeHistory;});
 var term=String(q||'').trim().toLowerCase();return rows.filter(function(r){return !term||[r.product,user.role==='admin'?r.supplier:'',user.role==='admin'?r.supplierCode:'',r.kingstonCode,r.franchiseCode,r.boutique,r.order,r.ddm,r.receiptId,(r.franchiseCodeHistory||[]).map(function(h){return h.before+' '+h.after;}).join(' ')].join(' ').toLowerCase().includes(term);});
}

// KT_DEFERRED_DELIVERY_20261109 — missing goods remain owed, never credited to the shop.
function kdOpen(it){return !!it.deferred && it.deferred.state!=='received';}
function kdPartReady(o,it){return it.deferred?it.deferred.state==='shipped':krReady(o);}
function kdRows(user){return supplyOrders.filter(o=>!['attente','annulee'].includes(o.status)&&(user.role==='admin'||o.boutiqueId===user.boutiqueId)).flatMap(o=>(o.items||[]).filter(kdOpen).map(it=>({orderId:o.id,order:o.numero,boutiqueId:o.boutiqueId,boutique:(boutiques[o.boutiqueId]||{}).label||o.boutiqueId,productId:it.productId,product:it.name,qty:it.deferred.qty,unit:it.unit,mode:o.shipMode||o.shipChoice||'',state:it.deferred.state,eta:it.deferred.eta||'',at:it.deferred.at,updatedAt:it.deferred.updatedAt,available:user.role==='admin'?(whAvailable(it.productId)||0):undefined})));}
function kdChange(o,b,user){
 if(user.role!=='admin')whFail('Réservé à Basecamp.',403);
 if(['attente','annulee','recue'].includes(o.status)||o.restocked)whFail('Commande non modifiable.',409);
 const it=o.items.find(x=>x.productId===b.productId);if(!it)whFail('Produit introuvable.',404);
 if(!['defer','prepare','ship','eta'].includes(b.action))whFail('Action inconnue.');
 const version=it.deferred?.updatedAt||0;if(b.version!==version)whFail('La ligne a changé. Actualisez la commande.',409);
 if(b.action==='defer'){
  if(it.deferred)whFail('Cette ligne possède déjà un suivi différé.',409);
  if((it.warehouseLots||[]).some(p=>p.reception?.validatedAt||p.reception?.arrivedAt))whFail('Réception commencée : régularisez cette ligne avec la boutique.',409);
  if(b.missingConfirmed!==true)whFail('Confirmez que cette quantité réservée est physiquement indisponible.');
  if(it.qtyConfirmed!=null&&it.qtyConfirmed!==it.qty)whFail('Quantité déjà modifiée : régularisez la commande avant de différer cette ligne.',409);
 }
 if(b.action!=='defer'&&!kdOpen(it))whFail('Aucun complément en attente.',409);
 const eta=String(b.eta||'');if(eta&&(!/^\d{4}-\d{2}-\d{2}$/.test(eta)||!Number.isFinite(Date.parse(eta))||new Date(eta).toISOString().slice(0,10)!==eta))whFail('Date estimée invalide.');
 if(b.action==='prepare'&&(it.deferred.state!=='waiting'||(whAvailable(it.productId)||0)<it.deferred.qty))whFail('Stock disponible insuffisant pour ce complément.',409);
 if(b.action==='prepare'&&whLots(it.productId).filter(l=>!whExpired(l)).reduce((n,l)=>n+l.qty,0)<it.deferred.qty)whFail('Réceptionnez un lot identifié pour préparer ce complément.',409);
 if(b.action==='ship'&&it.deferred.state!=='prepared')whFail('Préparez d’abord le complément.',409);
 if(b.action==='ship'&&(it.warehouseLots||[]).some(p=>p.expiry&&p.expiry<ktParisDay(Date.now())))whFail('Lot périmé : régularisez le complément avant expédition.',409);
 const old=JSON.parse(JSON.stringify(o));
 try{return whCommit(()=>{
  const at=Math.max(Date.now(),version+1);
  if(b.action==='defer'){
   it.deferred={state:'waiting',qty:it.qty,eta,at,updatedAt:at,previousLots:it.warehouseLots||[],history:[]};
   // Reserved stock is already deducted. Record the physical shortage; never restore fictitious availability.
   it.warehouseLots=[];it.lot='';
   whMove('Rupture sur réservation',it.productId,'',0,o.numero+' · quantité réservée indisponible, livraison différée',user,{orderId:o.id,boutiqueId:o.boutiqueId,missingQty:it.qty,lotIds:it.deferred.previousLots.map(p=>p.id).filter(Boolean)});
  }
  const d=it.deferred;
  if(b.action==='prepare'){
   it.warehouseLots=whTake(it.productId,d.qty,user,o.numero+' · complément');
   proStock[it.productId]=whRound(proStock[it.productId]-d.qty);whReprice(it.productId);ktFranchiseLots(o);
   it.lot=ktCustomerLotText(it);d.state='prepared';
  }
  if(b.action==='ship'){d.state='shipped';d.shippedAt=at;}
  if(b.action==='eta')d.eta=eta;
  d.updatedAt=at;d.history.push({action:b.action,at,by:user.name||user.role,eta:d.eta});
  return {ok:true,order:o};
 });}catch(e){Object.keys(o).forEach(k=>delete o[k]);Object.assign(o,old);throw e;}
}

// Guided receiving: each allocated lot is acknowledged and checked independently.
function krReady(o){return ['expediee','retrait','recue'].includes(o.status);}
function krEntries(o){return (o.items||[]).flatMap(it=>(it.warehouseLots||[]).filter(p=>p.qty>0).map(p=>({it,p})));}
function krAccess(user,o){if(!['admin','manager'].includes(user.role))whFail('Réservé au responsable boutique.',403);ktLabelAccess(user,o.boutiqueId);}
function krFind(o,code){const matches=krEntries(o).filter(x=>x.p.franchiseCode===code);if(matches.length>1)whFail('Numéro historique ambigu : contactez Basecamp.',409);const entry=matches[0];if(!entry)whFail('Lot attribué introuvable.',404);return entry;}
function krStored(o,it,p){const id=it.retailProductId||ktRetailTarget(it,o.boutiqueId).id;const s=(stock[o.boutiqueId]||{})[id];return s&&(it.unit==='g'?(s.lots||[]):(s.unitLots||[])).find(l=>(l.lot===p.franchiseCode||(l.aliases||[]).includes(p.franchiseCode))&&(l.supplyOrder===o.numero||(l.deliveries||[]).some(d=>d.order===o.numero)));}
function krPacked(l){return Math.round((l.packages||[]).reduce((s,p)=>s+p.remainingGrams,0)*1000)/1000;}
function krView(o,it,p){
 const received=!!p.reception?.validatedAt||!!o.restocked,l=received?krStored(o,it,p):null;
 const target=ktRetailTarget(it,o.boutiqueId),qty=received&&l?(it.unit==='g'?l.g:l.qty):0;
 return {productId:it.productId,orderId:o.id,order:o.numero,code:p.franchiseCode,product:it.name,unit:it.unit,qty:p.qty,ddm:p.ddm||'',expiry:p.expiry||'',originKnown:p.originKnown===true,kingstonCode:p.kingstonCode||'',boutique:(boutiques[o.boutiqueId]||{}).label||o.boutiqueId,ready:kdPartReady(o,it),arrivedAt:p.reception?.arrivedAt||o.receivedAt||null,validatedAt:p.reception?.validatedAt||o.receivedAt||null,received,stockQty:qty,packedGrams:l&&it.unit==='g'?krPacked(l):0,looseGrams:l&&it.unit==='g'?Math.max(0,Math.round((l.g-krPacked(l))*1000)/1000):0,mapped:received?it.retailMapped!==false:target.matched,expired:!!p.expiry&&p.expiry<ktParisDay(Date.now()),packages:(l?.packages||[]).map(b=>({id:b.id,size:b.size,count:b.count,at:b.at,remainingGrams:b.remainingGrams})),issue:p.reception?.issue||'',stage:received?5:p.reception?.arrivedAt?3:kdPartReady(o,it)?2:1};
}
function krList(user){return supplyOrders.filter(o=>(user.role==='admin'||o.boutiqueId===user.boutiqueId)&&!['attente','annulee'].includes(o.status)).flatMap(o=>krEntries(o).map(({it,p})=>krView(o,it,p))).sort((a,b)=>Number(a.received)-Number(b.received)||b.orderId-a.orderId);}
function krAtomic(o,fn){const before={order:JSON.parse(JSON.stringify(o)),stock:JSON.parse(JSON.stringify(stock))};try{const result=fn();writeDataFileNow();return result;}catch(e){Object.keys(o).forEach(k=>delete o[k]);Object.assign(o,before.order);stock=before.stock;throw e;}}
function krAddPart(o,it,p,user){
 if(p.reception?.validatedAt||o.restocked)return;
 const target=ktRetailTarget(it,o.boutiqueId);if(!target.matched)whFail('Basecamp doit associer ce produit à la caisse avant la réception.',409);
 const sk=stock[o.boutiqueId]||(stock[o.boutiqueId]={});let s=sk[target.id];if(!s)s=sk[target.id]=it.unit==='g'?{lots:[]}:{units:0,unitLots:[]};
 const list=it.unit==='g'?(s.lots||(s.lots=[])):(s.unitLots||(s.unitLots=[]));
 if(list.some(l=>l.lot===p.franchiseCode&&l.supplyOrder===o.numero))whFail('Ce lot figure déjà dans le stock. Contactez Basecamp.',409);
 const q=p.qty*(it.unit==='g'?1:target.factor);
 ktMergeDelivery(list,{lot:p.franchiseCode,...(it.unit==='g'?{g:q}:{qty:q}),exp:p.expiry?p.expiry.slice(0,7):'',warehouseLotId:p.id||null,supplierLot:p.supplierCode||'',kingstonLot:p.kingstonCode||'',supplier:p.supplier||'',ddm:p.ddm||'',supplierExpiry:p.expiry||'',receiptId:p.receiptId||'',receiptDate:p.receiptDate||'',supplyOrder:o.numero,originKnown:p.originKnown===true},o,it);
 if(it.unit!=='g')s.units=(s.units||0)+q;
 Object.assign(it,{retailProductId:target.id,retailFactor:target.factor,retailMapped:true});
 p.reception.validatedAt=Date.now();p.reception.by=user.name||user.role;
 if(it.deferred&&(it.warehouseLots||[]).every(p=>p.reception?.validatedAt)){it.deferred.state='received';it.deferred.updatedAt=Date.now();}
 if(!o.items.some(kdOpen)&&krEntries(o).every(x=>x.p.reception?.validatedAt)){o.restocked=true;o.status='recue';o.receivedAt=Date.now();o.stepAt=o.stepAt||{};o.stepAt.recue=o.receivedAt;}
}
function krReceive(o,b,user){
 krAccess(user,o);
 const {it,p}=krFind(o,b.code);if(!kdPartReady(o,it))whFail('Basecamp doit d’abord confirmer l’expédition ou la mise à disposition.',409);if('qty' in b||'ddm' in b||'lot' in b)whFail('Quantité, numéro de lot et DDM sont définis par Basecamp.');
 if(!['arrive','validate','issue'].includes(b.action))whFail('Étape inconnue.');
 if(o.restocked||p.reception?.validatedAt)return krView(o,it,p);
 return krAtomic(o,()=>{
  p.reception=p.reception||{};
  if(b.action==='arrive'){p.reception.arrivedAt=p.reception.arrivedAt||Date.now();}
  if(b.action==='issue'){if(!p.reception.arrivedAt)whFail('Confirmez d’abord la réception physique.',409);const msg=whText(b.message,500);if(msg.length<5)whFail('Précisez le problème constaté.');p.reception.issue=msg;p.reception.issueAt=Date.now();p.reception.issueBy=user.name||user.role;}
  if(b.action==='validate'){
   if(!p.reception.arrivedAt)whFail('Confirmez d’abord la réception physique du lot.',409);
   if(p.reception.issue)whFail('Une anomalie est signalée. Basecamp doit la résoudre avant validation.',409);
   if(b.productOk!==true||b.quantityOk!==true||b.conditionOk!==true)whFail('Vérifiez le produit, la quantité et l’état du lot avant validation.',409);
   if(p.expiry&&p.expiry<ktParisDay(Date.now()))whFail('DDM dépassée : contactez Basecamp.',409);
   p.reception.checks={product:true,quantity:true,condition:true};krAddPart(o,it,p,user);
  }
  return krView(o,it,p);
 });
}
function krReceiveOrder(o,b,user){
 krAccess(user,o);
 if(o.restocked)return {added:0,alreadyReceived:true};
 if(!krEntries(o).some(({it,p})=>!p.reception?.validatedAt&&kdPartReady(o,it)))whFail('Aucun produit expédié à réceptionner.',409);
 if(b.received!==true||b.productOk!==true||b.quantityOk!==true||b.conditionOk!==true)whFail('Confirmez la réception et le contrôle de toute la commande.');
 if(['qty','items','lot','ddm'].some(k=>k in b))whFail('Les quantités et lots proviennent exclusivement de Basecamp.');
 const pending=krEntries(o).filter(({it,p})=>!p.reception?.validatedAt&&kdPartReady(o,it));
 if(!pending.length)whFail('Aucun lot à réceptionner pour cette commande.',409);
 for(const {it,p} of pending){
  if(!p.franchiseCode||krEntries(o).filter(x=>x.p.franchiseCode===p.franchiseCode).length!==1)whFail('Lot manquant ou ambigu : contactez Basecamp.',409);
  if(p.reception?.issue)whFail(it.name+' : anomalie à résoudre avec Basecamp.',409);
  if(p.expiry&&p.expiry<ktParisDay(Date.now()))whFail(it.name+' : DDM dépassée.',409);
  if(!ktRetailTarget(it,o.boutiqueId).matched)whFail(it.name+' : Basecamp doit associer ce produit à la caisse.',409);
 }
 return krAtomic(o,()=>{
  for(const {it,p} of pending){p.reception=p.reception||{};p.reception.arrivedAt=p.reception.arrivedAt||Date.now();p.reception.checks={product:true,quantity:true,condition:true};krAddPart(o,it,p,user);}
  return {added:pending.length,alreadyReceived:false};
 });
}
function krPackage(o,b,user){
 krAccess(user,o);const {it,p}=krFind(o,b.code),l=krStored(o,it,p);
 if(!(p.reception?.validatedAt||o.restocked)||!l)whFail('Réception et contrôle requis avant le conditionnement.',409);
 if(it.unit!=='g')whFail('Le conditionnement 2 / 5 / 10 g concerne les produits au gramme.');
 const size=Number(b.size),count=Number(b.count),key=String(b.requestId||'');
 if(![2,5,10].includes(size)||!Number.isSafeInteger(count)||count<1||count>500)whFail('Choisissez 2, 5 ou 10 g et entre 1 et 500 pochons.');
 if(!/^[a-zA-Z0-9_-]{12,100}$/.test(key))whFail('Identifiant de conditionnement requis.');
 const existing=(l.packages||[]).find(x=>x.id===key);if(existing){if(existing.size!==size||existing.count!==count)whFail('Ce conditionnement a déjà été enregistré avec un autre contenu.',409);return krPackageLabels(o,it,p,existing);}
 if(!p.originKnown||!(p.ddm||p.expiry))whFail('Origine ou DDM manquante : faites compléter le lot par Basecamp.',409);
 if(ktLotExpiry(l)&&ktLotExpiry(l)<ktParisDay(Date.now()))whFail('DDM dépassée : conditionnement bloqué.',409);
 if(size*count>l.g-krPacked(l)+1e-8)whFail('Quantité supérieure au vrac disponible de ce lot.',409);
 return krAtomic(o,()=>{const batch={id:key,size,count,remainingGrams:size*count,at:Date.now(),by:user.name||user.role};(l.packages||(l.packages=[])).push(batch);return krPackageLabels(o,it,p,batch);});
}
function krPackageLabels(o,it,p,batch){return {title:o.numero+' · '+it.name,kind:'client',labels:Array.from({length:batch.count},()=>({product:it.name,qty:batch.size,unit:'g',lot:p.franchiseCode,ddm:p.ddm||'',expiry:p.expiry||'',originKnown:p.originKnown===true})),batchId:batch.id};}

// KT_SHIPPING_V2 — public Colissimo online domestic rates, verified 2026-09-25.
function ktOrderSteps(){return warehouse.orderSteps||{version:0,grams:100,pouches:200,units:1,products:{}};}
function ktOrderStep(p){var c=ktOrderSteps();return c.products[p.id]||(proUnitInfo(p).unit==='g'?c.grams:/pochon/i.test(p.name)?c.pouches:c.units);}
function ktCheckOrderQty(p,qty){var step=ktOrderStep(p);if(!Number.isSafeInteger(qty)||qty<=0||qty%step!==0)whFail(p.name+' : choisissez un multiple de '+step+' '+proUnitInfo(p).unit+'.');}
function ktShipConfig(){return warehouse.shipping||{version:1,enabled:false,label:'Colissimo domicile France métropolitaine 2026',source:'https://www.laposte.fr/colissimo-en-ligne/tarifs',validFrom:'2026-01-01',basis:'Tarifs publics nets',packingGrams:200,rates:[[250,5.49],[500,7.59],[750,9.29],[1000,9.59],[2000,11.19],[5000,17.39],[10000,25.29],[15000,31.99],[30000,39.59]],insurance:[[50,3.30],[200,5],[300,5.90],[400,6.90],[500,7.90],[600,8.90],[700,9.90],[800,10.90],[900,11.90],[1000,12.90]],weights:{}};}
function ktShipSave(b,user){
 var prev=ktShipConfig();if(b.revision!==crypto.createHash('sha256').update(JSON.stringify(prev)).digest('hex'))whFail('La grille a changé. Rechargez-la.',409);
 function tiers(rows,max){if(!Array.isArray(rows)||!rows.length||rows.length>60)whFail('Grille invalide.');var last=0;return rows.map(function(r){if(!Array.isArray(r)||r.length!==2)whFail('Ligne invalide.');var limit=whNumber(r[0],null,true),price=whNumber(r[1]);if(limit<=last||limit>max)whFail('Seuils strictement croissants requis, plafond '+max+'.');last=limit;return [limit,price];});}
 var cfg={version:prev.version+1,enabled:b.enabled===true,label:whText(b.label)||prev.label,source:prev.source,validFrom:whDay(b.validFrom),basis:'Tarifs publics nets',packingGrams:whNumber(b.packingGrams,null,true),rates:tiers(b.rates,30000),insurance:tiers(b.insurance,1000),weights:{},updatedAt:new Date().toISOString(),updatedBy:user.name||''};
 if(cfg.packingGrams>=cfg.rates[cfg.rates.length-1][0])whFail('Emballage plus lourd que le colis maximal.');
 Object.keys(b.weights||{}).forEach(function(id){var p=whProduct(id);var w=whNumber(b.weights[id],null,true);if(w>30000||(p.unit==='g'&&w<1))whFail('Poids unitaire invalide pour '+p.name);cfg.weights[id]=w;});
 whCommit(function(){warehouse.shipping=cfg;});return cfg;
}
function ktShipQuote(b,user){
 if(!['poste','retrait'].includes(b.mode))whFail('Choisissez la livraison ou le retrait.');
 if(!Array.isArray(b.items)||!b.items.length||b.items.length>200)whFail('Panier invalide.');
 var cfg=ktShipConfig(),seen={},goods=0,lines=b.items.map(function(it){var p=whProduct(whText(it.productId,80)),qty=whNumber(it.qty,'u',true);ktCheckOrderQty(p,qty);if(seen[p.id])whFail('Référence en double.');seen[p.id]=true;if(user.role!=='admin'&&proStock[p.id]==null)whFail('Produit indisponible.');var price=proUnitInfo(p).price;if(price==null||!Number.isFinite(price)||price<0)whFail('Prix manquant.');goods+=Math.round(price*100)*qty;return {productId:p.id,name:p.name,unit:p.unit,qty:qty,cents:Math.round(price*100),grams:cfg.weights[p.id]||(p.unit==='g'?1:null),service:whService(p),vat:vatRate(p)};});
 var quote={mode:b.mode,configVersion:cfg.version,goods:goods/100,packages:[],shipping:0,insurance:0,fees:0,total:goods/100,basis:cfg.basis};
 if(b.mode==='poste'){
  if(!cfg.enabled)whFail('Le réseau doit valider les tarifs et le poids de l’emballage dans Tarifs Colissimo.',409);
  if(cfg.validFrom>ktParisDay(new Date()))whFail('Cette grille n’est pas encore applicable.',409);
  if((b.country||'FR')!=='FR'||!/^\d{5}$/.test(String(b.zip||''))||/^(97|98)/.test(b.zip))whFail('Grille configurée uniquement pour la France métropolitaine (Corse incluse).');
  // KT_SINGLE_PARCEL_V1: one physical parcel per restock, never split by insured value.
  quote.parcelPolicy='single';
  var maxG=cfg.rates[cfg.rates.length-1][0],physical=lines.filter(function(l){return !l.service;});
  if(physical.length){
   var parcel={number:1,grams:cfg.packingGrams,valueCents:0,items:[]};
   physical.forEach(function(l){
    if(!l.grams)whFail('Poids à renseigner pour '+l.name,409);
    parcel.items.push({productId:l.productId,name:l.name,qty:l.qty,unit:l.unit});
    parcel.grams+=l.qty*l.grams;parcel.valueCents+=l.qty*l.cents;
   });
   parcel.grams=Math.ceil(parcel.grams);parcel.value=parcel.valueCents/100;delete parcel.valueCents;
   if(!Number.isSafeInteger(parcel.grams)||parcel.grams>maxG)whFail('Le réassort regroupé pèse '+parcel.grams+' g emballage compris. La grille accepte '+maxG+' g au maximum pour un seul colis. Contactez Kingston pour un transport adapté ou choisissez le retrait Basecamp.',409);
   var rate=cfg.rates.find(function(r){return r[0]>=parcel.grams;});
   if(!rate)whFail('Poids hors grille.');
   parcel.shipping=rate[1];
   var included=Math.max(5.75,parcel.grams/1000*23);
   var cover=cfg.insurance.find(function(r){return r[0]>=parcel.value;})||cfg.insurance[cfg.insurance.length-1];
   var needCover=included<parcel.value+parcel.shipping;
   parcel.insurance=needCover?cover[1]:0;
   parcel.covered=needCover?cover[0]:whRound(included);
   parcel.coverageShortfall=whRound(Math.max(0,parcel.value-parcel.covered));
   parcel.option=needCover?(cover[0]===50?'R1':cover[0]===200?'R2':'Ad Valorem'):'Indemnisation incluse';
   parcel.signature=needCover||parcel.grams>5000;
   quote.packages=[parcel];quote.shipping=parcel.shipping;quote.insurance=parcel.insurance;
  }
  quote.fees=whRound(quote.shipping+quote.insurance);quote.total=whRound(quote.goods+quote.fees);
 }
 quote.priceBasis='HT';quote.tax=whRound(lines.reduce(function(sum,l){return sum+whRound(l.cents/100*l.qty*l.vat);},0));quote.taxEstimated=true;quote.totalHT=whRound(quote.goods+quote.fees);quote.total=whRound(quote.totalHT+quote.tax);
 quote.fingerprint=crypto.createHash('sha256').update(JSON.stringify([quote,lines,cfg,b.zip||'',b.country||'FR'])).digest('hex');return quote;
}
// Update the actual pending Woo order before exposing its payment URL.
async function ktWooShipping(o,candidate){
 if(!o.shippingQuote||(o.shippingReady&&o.payUrl))return;
 if(!proPushConfigured())throw new Error('Clés WooCommerce requises pour appliquer les frais.');
 var old=await royWc('GET','/orders/'+o.wooOrderId);
 if(!['pending','on-hold'].includes(old.status))throw new Error('Commande Woo déjà payée ou fermée : frais non modifiés.');
 var q=o.shippingQuote,shipping;
 // Mettre à jour les lignes existantes : ne pas les supprimer puis réutiliser leurs identifiants.
 var desired={method_id:q.mode==='retrait'?'local_pickup':'lpc_sign',method_title:q.mode==='retrait'?'Retrait Basecamp':'Colissimo · '+q.packages.length+' colis',total:q.shipping.toFixed(2),taxes:[],meta_data:[{key:'_kt_packages',value:JSON.stringify(q.packages)}]};
 var existingShipping=old.shipping_lines||[];
 shipping=existingShipping.length?existingShipping.map(function(l,i){return i===0?Object.assign({id:l.id},desired):{id:l.id,total:'0.00',taxes:[]};}):[desired];
 var existingInsurance=(old.fee_lines||[]).filter(function(l){return l.name==='Assurance Colissimo (Kingtools)';});
 var fees=existingInsurance.map(function(l,i){return {id:l.id,name:'Assurance Colissimo (Kingtools)',tax_status:'none',total:(i===0?q.insurance:0).toFixed(2)};});
 if(q.insurance&&!existingInsurance.length)fees.push({name:'Assurance Colissimo (Kingtools)',tax_status:'none',total:q.insurance.toFixed(2)});
 var updated=await royWc('PUT','/orders/'+o.wooOrderId,{shipping_lines:shipping,fee_lines:fees,meta_data:[{key:'_kt_shipping_quote',value:JSON.stringify(q)},{key:'_kt_shipping_verified',value:'yes'}]});
 var shippingAmount=Number(updated.shipping_total),insuranceAmount=(updated.fee_lines||[]).filter(function(l){return l.name==='Assurance Colissimo (Kingtools)';}).reduce(function(sum,l){return sum+Number(l.total);},0);
 // Les prix produits sont HT. WooCommerce reste la source de la TVA réellement facturée.
 var goodsHT=(updated.line_items||[]).reduce(function(sum,l){return sum+Number(l.total);},0),tax=Number(updated.total_tax),wooTotal=Number(updated.total);
 var otherFees=(updated.fee_lines||[]).filter(function(l){return l.name!=='Assurance Colissimo (Kingtools)';}).reduce(function(sum,l){return sum+Math.abs(Number(l.total));},0);
 var expectedHT=whRound(q.goods+q.shipping+q.insurance);
 if(!Array.isArray(updated.line_items)||!updated.line_items.length||updated.total_tax==null||![goodsHT,tax,wooTotal,shippingAmount,insuranceAmount,otherFees].every(Number.isFinite)||tax<0||otherFees>.005||Math.abs(goodsHT-q.goods)>.015||Math.abs(shippingAmount-q.shipping)>.005||Math.abs(insuranceAmount-q.insurance)>.005||Math.abs(wooTotal-whRound(expectedHT+tax))>.015)throw new Error('Montants HT ou frais différents sur Kingbase : paiement suspendu. Vérifiez les articles, remises et frais.');
 q.priceBasis='HT';q.totalHT=expectedHT;q.tax=tax;q.taxEstimated=false;q.total=wooTotal;o.total=wooTotal;

 var pay=updated.payment_url||candidate||old.payment_url||'';if(!pay&&proConnector&&typeof proConnector.getOrderStatus==='function'){var paymentState=await proConnector.getOrderStatus(o.wooOrderId);if(paymentState&&paymentState.paid)throw new Error('Paiement déjà enregistré sur Kingbase. Actualisez les commandes.');pay=paymentState&&paymentState.pay_url||'';}var target;try{target=new URL(pay);}catch(e){throw new Error('Lien de paiement Woo indisponible.');}if(target.origin!==new URL(PRO_WP_URL).origin||!target.pathname.includes('/order-pay/'))throw new Error('Un lien de paiement direct Woo est requis.');o.shippingReady=true;o.shippingError='';o.payUrl=pay;
}

// Une reprise réutilise la commande Woo existante, sans réserver de stock ni créer de doublon.
const ktPaymentRecoveryBusy=new Set();
async function ktRecoverPayment(o,user){
 if(user.role!=='admin'&&o.boutiqueId!==user.boutiqueId)whFail('Commande introuvable',404);
 if(user.role!=='admin'&&proBlockedFor(user))whFail(proBlockMessage(user),403);
 if(o.status!=='attente')whFail('Cette commande ne nécessite plus de paiement. Actualisez la liste.',409);
 if(ktPaymentRecoveryBusy.has(o.id))whFail('Vérification déjà en cours. Réessayez dans quelques secondes.',409);
 if(!o.wooOrderId)whFail('La commande n’a pas été reliée à Kingbase. Contactez Kingston avec le numéro '+o.numero+' ; ne recréez pas la commande.',409);
 if(!proConnector)whFail('Connexion à Kingbase indisponible. Contactez Kingston.',503);
 ktPaymentRecoveryBusy.add(o.id);
 try{
  const state=await proConnector.getOrderStatus(o.wooOrderId,{timeoutMs:8000});
  if(!state)whFail('Kingbase ne répond pas. Réessayez dans quelques instants.',503);
  if(state.paid){o.wooPaid=true;o.wooStatus=state.status;o.status='envoyee';o.paidAt=Date.now();ktFranchiseLots(o);o.payUrl=null;o.shippingError='';persist();return o;}
  if(!['pending','on-hold'].includes(state.status))whFail('Cette commande est fermée sur Kingbase. Contactez Kingston avant de la recréer.',409);
  o.payUrl=null;o.shippingReady=false;
  if(o.shippingQuote){await ktWooShipping(o,state.pay_url);}
  else {var link;try{link=new URL(state.pay_url);}catch(e){whFail('Lien indisponible sur Kingbase. Contactez Kingston.',409);}if(link.origin!==new URL(PRO_WP_URL).origin||!link.pathname.includes('/order-pay/'))whFail('Lien direct de paiement indisponible. Contactez Kingston.',409);o.payUrl=link.href;}
  o.shippingError='';persist();return o;
 }catch(e){o.shippingError=e.message;persist();throw e;}finally{ktPaymentRecoveryBusy.delete(o.id);}
}

// ===== FIN KT_WAREHOUSE_V1 =====

function allProProducts(includeArchived) { var list=proProducts.concat(proExtras); return includeArchived ? list : list.filter(function(p){return !warehouse.archived[p.id];}); }
// Nom normalise pour rapprocher un inventaire dicte des fiches existantes ("KING4" == "King 4").
function proNorm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}
const PRO_WC_KEY = process.env.COMPTOIR_PRO_WC_KEY || '';
const PRO_WC_SECRET = process.env.COMPTOIR_PRO_WC_SECRET || '';
function proPushConfigured() { return !!(PRO_WP_URL && PRO_WC_KEY && PRO_WC_SECRET); }
// Pousse les quantites ET les prix de vente KINGTOOLS (reference) vers WooCommerce kingbase.
// Produits a l'unite lies (wooId) uniquement : les produits au gramme restent suivis dans KINGTOOLS
// (Woo compte des unites, pas des grammes ; leurs prix sont geres par variations sur le site).
async function wooFetch(url, opts, ms) {
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), ms || 15000);
  try { return await fetch(url, Object.assign({ signal: ctl.signal }, opts || {})); } finally { clearTimeout(tm); }
}
// Le prix de gros dans KINGTOOLS est le prix AFFICHE du site (Store API). Woo, lui, attend le prix
// tel que SAISI (HT ou TTC selon la config de la boutique). On mesure le rapport affiche/saisi sur le
// produit lui-meme juste avant l'envoi, pour pousser la bonne valeur quel que soit le reglage TVA.
async function wooDisplayRatio(p, auth) {
  try {
    const rs = await wooFetch(PRO_WP_URL + '/wp-json/wc/store/v1/products/' + p.wooId, null, 10000);
    if (!rs.ok) return null;
    const sj = await rs.json();
    const mu = (sj && sj.prices && sj.prices.currency_minor_unit) || 2;
    const disp = Number(sj && sj.prices && sj.prices.price) / Math.pow(10, mu);
    const rr = await wooFetch(PRO_WP_URL + '/wp-json/wc/v3/products/' + p.wooId, { headers: { 'Authorization': auth } }, 10000);
    if (!rr.ok) return null;
    const rj = await rr.json();
    const ent = Number((rj && (rj.price || rj.regular_price)) || 0);
    if (!(disp > 0) || !(ent > 0)) return null;
    const ratio = disp / ent;
    if (!(ratio > 0.5 && ratio < 2)) return null;          // valeur aberrante -> on ne pousse pas le prix
    return (Math.abs(ratio - 1) < 0.005) ? 1 : ratio;       // prix saisis TTC (cas courant) -> envoi tel quel
  } catch (e) { return null; }
}
async function pushProStockToWoo(ids) {
  proStockPush.lastAt = Date.now();
  if (!proPushConfigured()) { proStockPush.lastError = 'non configuré (ajouter COMPTOIR_PRO_WC_KEY et COMPTOIR_PRO_WC_SECRET dans Coolify)'; return { ok: false, code: 'NO_CREDS', error: proStockPush.lastError }; }
  const auth = 'Basic ' + Buffer.from(PRO_WC_KEY + ':' + PRO_WC_SECRET).toString('base64');
  const wanted = (Array.isArray(ids) && ids.length) ? ids : Object.keys(proStock).concat(Object.keys(proSellPrice));
  const seen = {};
  const targets = wanted
    .filter((id) => { if (seen[id]) return false; seen[id] = 1; return true; })
    .map((id) => proProducts.find((p) => p.id === id))
    .filter((p) => p && p.wooId != null && p.unit !== 'g' && (proStock[p.id] != null || proSellPrice[p.id] != null));
  let okCount = 0, lastErr = '';
  for (const p of targets) {
    try {
      const body = {};
      if (proStock[p.id] != null) { body.manage_stock = true; body.stock_quantity = Math.max(0, Math.floor(whAvailable(p.id))); }
      if (proSellPrice[p.id] != null) {
        const ratio = await wooDisplayRatio(p, auth);
        if (ratio != null) body.regular_price = String(Math.round((proSellPrice[p.id] / ratio) * 100) / 100);
      }
      if (!Object.keys(body).length) continue;
      const r = await wooFetch(PRO_WP_URL + '/wp-json/wc/v3/products/' + p.wooId, {
        method: 'PUT',
        headers: { 'Authorization': auth, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (r.ok) okCount++;
      else { const t = await r.text().catch(() => ''); lastErr = 'HTTP ' + r.status + ' — ' + String(t).replace(/\s+/g, ' ').slice(0, 160); }
    } catch (e) { lastErr = 'réseau : ' + ((e && e.message) || e); }
  }
  proStockPush.lastCount = okCount;
  if (lastErr) proStockPush.lastError = lastErr; else { proStockPush.lastError = ''; if (targets.length) proStockPush.lastOkAt = Date.now(); }
  persist();
  return { ok: !lastErr, pushed: okCount, of: targets.length, error: lastErr || undefined };
}
function schedulePushProStock(ids) { setTimeout(() => { pushProStockToWoo(ids).catch(() => {}); }, 50); }
// Reflet kingbase des commandes de reassort (lazy, borne a 10, throttle par commande, non bloquant) :
//  - paiement detecte -> la commande passe 'envoyee' (validee) ;
//  - mode de livraison CHOISI SUR KINGBASE (Colissimo / retrait sur place) -> shipChoice, si le plugin le renvoie.
const wooRefreshJobs = new Map();
function refreshWooOrders(user) {
  const key=(!user||user.role==='admin')?'network':String(user.boutiqueId||'');
  if(wooRefreshJobs.has(key))return wooRefreshJobs.get(key);
  const job=Promise.resolve().then(()=>refreshWooOrdersWorker(user)).finally(()=>{if(wooRefreshJobs.get(key)===job)wooRefreshJobs.delete(key);});
  wooRefreshJobs.set(key,job);return job;
}
async function refreshWooOrdersWorker(user) {
  if (!(proConnector && typeof proConnector.getOrderStatus === 'function')) return;
  const now = Date.now();
  // KT_OFFICIELLE : nouvelle tentative de synchro kingbase pour les commandes a paiement differe pas encore reliees.
  for (const d of supplyOrders.filter((o) => o.deferredPay && !o.wooPaid && o.wooOrderId && o.status !== 'annulee' && now - (o.wooStatusAt || 0) > 60000).slice(-5)) { await ktDeferredWoo(d); }
  const toRefresh = supplyOrders
    .filter((o) => o.wooOrderId && o.status !== 'annulee' && o.status !== 'recue' && !o.deferredPay)
    .filter((o) => !o.wooPaid || !o.shipChoice)                                     // non payee, ou payee sans mode de livraison connu
    .filter((o) => now - (o.wooStatusAt || 0) > (o.status === 'attente' ? 12000 : (o.wooPaid ? 600000 : 60000)))   // payee sans mode connu : au plus toutes les 10 min
    .filter((o) => !user || user.role === 'admin' || o.boutiqueId === user.boutiqueId)
    .slice(-10);
  if (!toRefresh.length) return;
  await Promise.allSettled(toRefresh.map(async (o) => {
    try {
      const s = await proConnector.getOrderStatus(o.wooOrderId, { timeoutMs: 7000 });
      o.wooStatusAt = Date.now();
      if (s) {
        if (s.status) o.wooStatus = s.status;
        if (s.paid) { o.wooPaid = true; if (o.status === 'attente') { o.status = 'envoyee'; o.paidAt = Date.now(); ktFranchiseLots(o); } }
        if(s.pay_url&&!o.shippingQuote)o.payUrl=s.pay_url;
        if (!o.shippingQuote && (typeof s.pickup === 'boolean' || s.shipping_title)) { o.shipChoice = s.pickup ? 'retrait' : 'poste'; o.shipTitle = String(s.shipping_title || ''); }
        if (s.customer_note) o.customerNote = String(s.customer_note).slice(0, 500);
      }
    } catch (e) { o.wooStatusAt = Date.now(); }
  }));
  persist();
  // Apres detection d'un paiement, re-pousse les quantites de reference vers kingbase :
  // Woo decremente aussi de son cote au paiement, l'envoi ABSOLU depuis KINGTOOLS realigne tout.
  const paidIds = [];
  toRefresh.forEach((o) => { if (o.wooPaid && o.status !== 'attente' && o.paidAt && (Date.now() - o.paidAt) < 5000) (o.items || []).forEach((it) => { if (proStock[it.productId] != null && paidIds.indexOf(it.productId) < 0) paidIds.push(it.productId); }); });
  if (paidIds.length) schedulePushProStock(paidIds);
}
function findProProduct(id) { return proProducts.find((p) => p.id === id) || proExtras.find((p) => p.id === id) || findProduct(id); }
async function syncProCatalog() {
  if (PG || !PRO_WP_URL) return { error: 'pas de site grossiste configure' };
  if (proSyncing) return { busy: true };
  if (typeof fetch === 'undefined') return { error: 'fetch indisponible (Node 18+ requis)' };
  proSyncing = true;
  try {
    const apiBase = PRO_WP_URL + '/wp-json/wc/store/v1/products';
    let list;
    try { const r = await fetch(apiBase + '?per_page=100'); list = await r.json(); } catch (e) { return { error: 'kingbase injoignable : ' + e.message }; }
    if (!Array.isArray(list)) return { error: 'Store API kingbase introuvable' };
    const next = [];
    for (const wp of list) {
      const name = (wp.name || '').trim(); if (!name) continue;
      try {
        const mu = (wp.prices && wp.prices.currency_minor_unit) || 2; const div = Math.pow(10, mu);
        const prod = { id: 'kb' + wp.id, wooId: wp.id, source: 'kingbase', custom: true, name: name,
          cat: (wp.categories && wp.categories[0] && wp.categories[0].name) || 'Gros',
          img: (wp.images && wp.images[0] && wp.images[0].src) || '' };
        if (wp.type === 'variable' && Array.isArray(wp.variations) && wp.variations.length) {
          // produit au gramme : prix de gros AU GRAMME, derive du plus gros conditionnement (meilleur tarif).
          let best = null;
          for (const v of wp.variations) {
            let vp; try { vp = await (await fetch(apiBase + '/' + v.id)).json(); } catch (e) { continue; }
            const grams = parseFloat(String((v.attributes || []).map((a) => a.value).join(' ')).replace(',', '.'));
            const pr = Number(vp.prices && vp.prices.price) / div;
            if (grams > 0 && isFinite(pr)) { const perG = pr / grams; if (!best || grams > best.grams) best = { grams: grams, perG: perG }; }
          }
          if (!best) continue;
          prod.unit = 'g'; prod.proPrice = Math.round(best.perG * 100) / 100;
        } else {
          prod.unit = 'u'; prod.proPrice = Math.round((Number(wp.prices && wp.prices.price) / div) * 100) / 100;
        }
        ensureStock(prod); next.push(prod);
      } catch (e) {}
    }
    next.forEach((p) => { if (proRename[p.id]) p.name = String(proRename[p.id]); });   // les noms choisis par l'admin priment sur ceux du site
    if (next.length) { proProducts = next; lastProSync = Date.now(); persist(); console.log('Synchro kingbase (gros) : ' + next.length + ' produits.'); }
    return { count: next.length, at: lastProSync };
  } finally { proSyncing = false; }
}

// ---- Synchro catalogue WooCommerce (réassort « en direct ») : ajoute les nouveaux produits ET met à
// jour les prix des produits déjà liés au site. Ne touche PAS au nom, à la catégorie, ni au prix de
// gros (proPrice) fixé manuellement par l'admin. Tourne au démarrage puis toutes les heures. ----
let lastWooSync = 0, lastWooSyncInfo = null, wooSyncing = false;
// Categorie d'un produit du site : la premiere VRAIE categorie WooCommerce. Les rubriques generiques
// (« Boutique » = racine du shop, « Non classe »...) ne comptent pas. Sans categorie : un produit au
// gramme est une FLEUR, sinon « Divers » — avant, tout tombait dans une categorie « Boutique » sans sens
// en caisse (les fleurs du site n'ayant pas de categorie WooCommerce y atterrissaient toutes).
function wooCatName(wp, unit) {
  const names = ((wp && wp.categories) || []).map((c) => String((c && c.name) || '').trim()).filter((n) => n && !/^(boutique|non class|uncategor|shop)/i.test(n));
  if (names.length) return names[0];
  return unit === 'g' ? 'Fleurs' : 'Divers';
}
async function syncWooCatalog(opts) {
  opts = opts || {};
  if (PG) return { error: 'mode PostgreSQL : synchro gérée ailleurs' };
  if (wooSyncing) return { busy: true };
  if (typeof fetch === 'undefined') return { error: 'fetch indisponible (Node 18+ requis)' };
  wooSyncing = true;
  try {
    const baseUrl = (opts.siteUrl || process.env.COMPTOIR_WP_URL || 'https://kingston-cbd.fr').replace(/\/$/, '');
    const apiBase = baseUrl + '/wp-json/wc/store/v1/products';
    const bId = opts.boutiqueId || 'aix';
    const defStock = opts.defaultStock != null ? Number(opts.defaultStock) : 200;
    let list;
    try { const r = await fetch(apiBase + '?per_page=100'); list = await r.json(); } catch (e) { return { error: 'Site injoignable : ' + e.message }; }
    if (!Array.isArray(list)) return { error: 'Réponse du site inattendue (Store API WooCommerce introuvable)' };
    const byWoo = {}, byName = {};
    customProducts.forEach((p) => { if (p.boutiqueId) return; /* les produits propres a une boutique ne sont JAMAIS fusionnes avec le site */ if (p.wooId != null) byWoo[p.wooId] = p; if (p.name) byName[p.name.toLowerCase()] = p; });
    let created = 0, updated = 0, errors = 0;
    for (const wp of list) {
      const name = (wp.name || '').trim();
      if (!name) continue;
      try {
        const mu = (wp.prices && wp.prices.currency_minor_unit) || 2;
        const div = Math.pow(10, mu);
        let unit = 'u', price = null, tiers = null;
        if (wp.type === 'variable' && Array.isArray(wp.variations) && wp.variations.length) {
          const t = [];
          for (const v of wp.variations) {
            let vp; try { vp = await (await fetch(apiBase + '/' + v.id)).json(); } catch (e) { continue; }
            const grams = parseFloat(String((v.attributes || []).map((a) => a.value).join(' ')).replace(',', '.'));
            const pr = Math.round((Number(vp.prices && vp.prices.price) / div) * 100) / 100;
            if (grams > 0 && isFinite(pr)) t.push([grams, pr]);
          }
          t.sort((a, b) => a[0] - b[0]);
          if (!t.length) continue;
          unit = 'g'; tiers = t;
        } else {
          unit = 'u'; price = Math.round((Number(wp.prices && wp.prices.price) / div) * 100) / 100;
        }
        const existing = byWoo[wp.id] || byName[name.toLowerCase()];
        if (existing) {
          existing.wooId = wp.id;                                   // lie le produit au site pour les synchros suivantes
          if (unit === 'g') { existing.unit = 'g'; existing.tiers = tiers; } else { existing.unit = 'u'; existing.price = price; }
          if (!existing.img && wp.images && wp.images[0]) existing.img = wp.images[0].src;
          updated++;
        } else {
          const prod = {
            id: 'cp' + Date.now().toString(36) + created, wooId: wp.id, source: 'woo', custom: true, name: name,
            cat: wooCatName(wp, unit),
            img: (wp.images && wp.images[0] && wp.images[0].src) || '',
            desc: (wp.short_description || wp.description || '').replace(/<[^>]*>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 140),
          };
          if (unit === 'g') { prod.unit = 'g'; prod.tiers = tiers; } else { prod.unit = 'u'; prod.price = price; }
          customProducts.push(prod); ensureStock(prod);
          if (defStock > 0) { if (prod.unit === 'g') stock[bId][prod.id] = { lots: [{ lot: 'SITE', g: defStock, exp: '2099-01' }] }; else stock[bId][prod.id] = { units: defStock }; }
          byName[name.toLowerCase()] = prod; byWoo[wp.id] = prod;
          created++;
        }
      } catch (e) { errors++; }
    }
    hideBaseCatalog = true;
    lastWooSync = Date.now();
    lastWooSyncInfo = { created: created, updated: updated, errors: errors, total: list.length, at: lastWooSync };
    persist();
    console.log('Synchro WooCommerce : ' + created + ' créés, ' + updated + ' mis à jour (' + list.length + ' produits site).');
    return lastWooSyncInfo;
  } finally { wooSyncing = false; }
}

// ---- Relais terminal de paiement (kingtools.fr <-> pont de la boutique <-> TPE) ----
const pontDevices = {};         // deviceId -> { code, boutiqueId, ip, tcpPort, lastSeen } (appairage initie par le pont)
const pontCmds = {};            // boutiqueId -> [ {id, amount, ref, status:'pending'|'sent'|'done', approved, ...} ]
let pontCmdSeq = 1;
function pontDeviceByCode(code) { code = String(code || '').trim().toUpperCase(); if (!code) return null; for (const k of Object.keys(pontDevices)) if (pontDevices[k].code === code) return pontDevices[k]; return null; }
function pontDeviceForBoutique(id) { let best = null; for (const k of Object.keys(pontDevices)) { const d = pontDevices[k]; if (d.boutiqueId === id && (!best || (d.lastSeen || 0) > (best.lastSeen || 0))) best = d; } return best; } // pont le plus recemment vu (= le pont vivant, pas une vieille inscription)
function pontOnline(id) { const d = pontDeviceForBoutique(id); return !!d && (Date.now() - (d.lastSeen || 0)) < 12000; }
function pontPaired(id) { return !!pontDeviceForBoutique(id); }
function genShortCode() { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; const r = crypto.randomBytes(6); for (let i = 0; i < 6; i++) s += a[r[i] % a.length]; return s; }
// Jeton d'installation STABLE par boutique : permet au pont de s'appairer TOUT SEUL (libre-service) sans code saisi par l'admin.
function pontTokenFor(id) { const b = boutiques[id]; if (!b) return null; if (!b.pontToken) { b.pontToken = crypto.randomBytes(18).toString('hex'); persist(); } return b.pontToken; }
function boutiqueByPontToken(tok) { tok = String(tok || '').trim(); if (!tok) return null; for (const id of boutiqueIds()) { if (boutiques[id] && boutiques[id].pontToken === tok) return id; } return null; }
// Code d'installation COURT et LISIBLE par boutique (ex: MARS-7K3). Stable (derive du jeton), sert a
// enregistrer un nouveau Raspberry sans SSH : on le tape dans l'outil Installe-Pont, le Pi le resout au demarrage.
function installCodeFor(id) {
  const b = boutiques[id]; if (!b) return null;
  const tok = pontTokenFor(id);
  const alpha = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sans 0/O/1/I/L (confusion)
  // Prefixe = la VILLE (on saute KINGSTON/KING) pour un code parlant : MARS, AVIG, LAMB...
  const mots = String(b.label || id).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .split(/[^A-Za-z]+/).filter(function (w) { return w && !/^king(ston)?$/i.test(w) && !/^sarl$/i.test(w); });
  let pre = (mots[0] || String(id).replace(/^kingston/i, '') || id).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  if (pre.length < 2) pre = String(id).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4) || 'PONT';
  const hex = crypto.createHash('sha256').update('kt-install|' + tok).digest('hex');
  let num = parseInt(hex.slice(0, 10), 16), suf = '';
  for (let i = 0; i < 3; i++) { suf += alpha[num % alpha.length]; num = Math.floor(num / alpha.length); }
  return pre + '-' + suf;
}
function boutiqueByInstallCode(code) {
  code = String(code || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!code) return null;
  for (const id of boutiqueIds()) { if (installCodeFor(id) === code) return id; }
  return null;
}
// Generateur de ZIP minimal (pur Node) : sert a livrer le .command AVEC le droit "executable" (mode 0755),
// pour que macOS l'execute au double-clic apres decompression (un fichier telecharge seul n'a pas ce droit).
const CRC_TABLE = (function () { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function zipSingleFile(name, content, unixMode) {
  const nameBuf = Buffer.from(name, 'utf8');
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const crc = crc32(data);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(0, 8);
  lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12); lh.writeUInt32LE(crc, 14);
  lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
  lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
  const localHeader = Buffer.concat([lh, nameBuf, data]);
  const ch = Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6);
  ch.writeUInt16LE(0, 8); ch.writeUInt16LE(0, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x21, 14);
  ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
  ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32);
  ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
  ch.writeUInt32LE(((unixMode || 0o644) << 16) >>> 0, 38);   // attributs externes : permissions Unix (0755 = executable)
  ch.writeUInt32LE(0, 42);
  const central = Buffer.concat([ch, nameBuf]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12); eocd.writeUInt32LE(localHeader.length, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([localHeader, central, eocd]);
}
// Installateur macOS PRE-REMPLI (jeton + serveur injectes) : la boutique double-clique, le pont s'installe, se lance au demarrage, detecte le terminal et s'appaire seul.
function pontInstallerScript(base, token) {
  return [
    '#!/bin/bash',
    '# KINGSTON - Installateur AUTOMATIQUE du pont de paiement (macOS).',
    '# Pre-configure pour ta boutique : il s\'appaire TOUT SEUL. Rien a saisir.',
    '# -> Double-clique ce fichier. (Si bloque : clic droit > Ouvrir.)',
    'DEST="$HOME/KINGSTON-Pont"',
    'PLIST="$HOME/Library/LaunchAgents/fr.kingtools.pont.plist"',
    'SERVER="' + base + '"',
    'TOKEN="' + token + '"',
    'echo "== KINGSTON - Installation automatique du pont de paiement =="',
    'NODE="$(command -v node || true)"',
    'if [ -z "$NODE" ]; then echo "Node.js manquant. Installe-le depuis https://nodejs.org (bouton LTS) puis relance ce fichier."; read -p "Entree pour fermer." </dev/tty 2>/dev/null || true; exit 1; fi',
    'mkdir -p "$DEST"',
    'echo "Telechargement du pont..."',
    'curl -fsSL "$SERVER/pont-paiement.js" -o "$DEST/pont-paiement.js" || { echo "Telechargement impossible (verifie internet)."; read -p "Entree pour fermer." </dev/tty 2>/dev/null || true; exit 1; }',
    'mkdir -p "$HOME/Library/LaunchAgents"',
    'cat > "$PLIST" <<PL',
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '  <key>Label</key><string>fr.kingtools.pont</string>',
    '  <key>ProgramArguments</key><array><string>$NODE</string><string>$DEST/pont-paiement.js</string></array>',
    '  <key>WorkingDirectory</key><string>$DEST</string>',
    '  <key>EnvironmentVariables</key><dict><key>KT_SERVER</key><string>$SERVER</string><key>KT_SETUP_TOKEN</key><string>$TOKEN</string></dict>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    '  <key>StandardOutPath</key><string>$DEST/pont.log</string>',
    '  <key>StandardErrorPath</key><string>$DEST/pont.log</string>',
    '</dict></plist>',
    'PL',
    'launchctl unload "$PLIST" 2>/dev/null || true',
    'launchctl load -w "$PLIST" 2>/dev/null || true',
    'echo ""; echo "== TERMINE =="',
    'echo "Le pont est installe, lance, et redemarre tout seul a chaque allumage."',
    'echo "Il detecte le terminal sur le reseau et s\'appaire tout seul a ta boutique."',
    'echo "Rien d\'autre a faire. (Etat: http://localhost:3002)"',
    'sleep 2; open "http://localhost:3002" 2>/dev/null || true',
    'read -p "Appuie sur Entree pour fermer." </dev/tty 2>/dev/null || true',
    ''
  ].join('\n');
}
function proUnitInfo(p) {
  // Prix de gros : l'OVERRIDE admin (proSellPrice, regle depuis « Stock & prix grossiste ») prime sur le
  // prix synchronise depuis le site (p.proPrice). Tant que rien n'est defini -> price=null
  // (le franchise commande quand meme ses quantites ; le prix sera ajoute plus tard).
  const ov = proSellPrice[p.id];
  return { unit: p.unit === 'g' ? 'g' : 'u', step: p.unit === 'g' ? 25 : 10, price: (typeof ov === 'number' ? ov : (typeof p.proPrice === 'number' ? p.proPrice : null)) };
}

const invoices = [];
let invoiceSeq = 0;
let lastHash = 'GENESIS';

// ---- Conformité fiscale (loi anti-fraude TVA / NF525) ----
let fiscalEvents = [];               // journal des événements (JET) scellé : démarrages, clôtures, corrections...
let fiscalSeq = 0;                   // numérotation continue des événements
let lastFiscalSig = 'GENESIS';       // dernière signature -> chaînage
let clotureSeq = { Z: 0, M: 0, A: 0 }; // compteurs de clôtures (journalière / mensuelle / annuelle)
let gtPerpetuel = 0;                 // Grand Total perpétuel RESEAU : cumul TTC toutes boutiques (tableau de bord)
let gtPerpetuelAvoirs = 0;           // cumul perpétuel des avoirs RESEAU
let fiscalKey = '';                  // clé secrète de scellement HMAC, propre à l'installation

// ---- Etat fiscal PAR boutique (entites souvent distinctes : chacune son SIREN) ----
// Numerotation, Grand Total perpetuel et clotures sont INDEPENDANTS par boutique.
// La chaine d'empreintes (lastHash) reste UNIQUE pour l'installation -> inalterabilite globale prouvable.
let seqByB = {};            // { boutiqueId: dernier numero de facture de CETTE boutique }
let gtByB = {};
let royaltiesRates = {};
let royaltiesStatus = {};             // { boutiqueId: Grand Total perpetuel TTC de CETTE boutique }
let gtAvoirsByB = {};       // { boutiqueId: cumul des avoirs de CETTE boutique }
let clotureSeqByB = {};     // { boutiqueId: { Z, M, A } }

// ---- Factures de ROYALTIES (franchiseur -> franchises) : registre SCELLE, numerotation dediee ----
// Chaque redevance mensuelle facturee a une boutique devient une vraie facture B2B : numero continu
// ROY-AAAA-NNNN, empreinte chainee (comme les tickets), identites FIGEES a l'emission, immuable ensuite
// (toute correction passe par un avoir). Compatible facturation electronique 2026 via Factur-X (efacture.js).
let royaltyInvoices = [];    // append-only : factures + avoirs de redevance
let roySeq = 0;              // numerotation continue dediee (jamais remise a zero)
let royLastHash = 'GENESIS'; // chaine d'empreintes PROPRE aux factures de royalties
// Redevances AUTOMATIQUES (voir « REDEVANCES AUTOMATIQUES ») : facture le 1er, paiement en ligne kingbase.fr, blocage du reassort.
let royAuto = { enabled: true, block: true, startYm: '2026-09', invoiceDay: 1, invoiceHour: 6, dueDay: 7, remindDay: 5, lastTickAt: null, updatedAt: null, updatedBy: '' };
// KT_KING_SPIN_REDEEM_V1: durable ticket claims, shared with the WordPress wheel.
let kingSpinClaims = {};
// Notes internes par client fidélité (clé = e-mail en minuscules) : [{id,text,date,author,boutiqueId,bqLabel}]
let clientNotes = {};
const kingSpinBusy = new Set();
function ksShop(user, body) {
  const id = user.role==='admin' ? (body.boutiqueId||'aix') : user.boutiqueId;
  if (!id || !boutiques[id]) throw Error('Boutique requise pour le cadeau.');
  return id;
}
function ksPublic(c) { return {id:c.id, spin:c.spin, productId:c.productId, name:c.name, amount:c.amount, kind:c.kind, label:c.label, state:c.state, boutiqueId:c.bId}; }
async function ksBalance(ref) {
  if (!ref || String(ref).length>254) throw Error('Client requis.');
  const b=await loyalty._call('/balance?user='+encodeURIComponent(ref)+'&type='+encodeURIComponent(loyalty.pointType),{timeoutMs:8000});
  if (!b.user_id || !b.king_spin || !b.king_spin.available) throw Error('King Spin indisponible.');
  return b;
}
async function ksRemote(c,op,attempt) {
  const r=await loyalty._call('/king-spin-claim',{method:'POST',timeoutMs:10000,body:{user:c.ref,spin:c.spin,claim:c.id,op,attempt:attempt||c.attempt||'',boutique:(boutiques[c.bId]||{}).label||c.bId,seller:c.seller,receipt:c.receipt||''}});
  if(!r || !r.ok || r.state!==({reserve:'reserved',check:'reserved',release:'released',begin:'checkout',abort:'reserved',commit:'used'})[op])throw Error('Confirmation King Spin indisponible.');
  return r;
}
function ksPaid(items,bId) {
  if(!Array.isArray(items)||!items.length)throw Error('Ajoute un article payant au ticket.');
  let total=0;const grams={};
  for(const it of items){
    if(it.productId==='libre'){const n=Number(it.price);if(!Number.isFinite(n)||n<=0)throw Error('Prix invalide.');total+=n;continue;}
    const p=findProduct(it.productId);
    if(!p||p.inventoryOnly||(p.boutiqueId&&p.boutiqueId!==bId))throw Error('Produit indisponible dans cette boutique.');
    let price;
    if(p.unit==='g'){
      const n=Math.round(Number(it.grams)*1000)/1000;
      if(!Number.isFinite(n)||n<=0||n>100000)throw Error('Grammage invalide.');
      price=tierPriceForGrams(p.tiers,n);
      if(price>0)grams[p.id]=(grams[p.id]||0)+n;
    }else if(it.packQty&&Array.isArray(p.packs)){
      const pack=p.packs.find(x=>Number(x.qty)===Number(it.packQty)),n=Number(it.count||1);
      if(!pack||!Number.isSafeInteger(n)||n<=0)throw Error('Pack invalide.');price=pack.price*n;
    }else{const n=Number(it.qty||1);if(!Number.isSafeInteger(n)||n<=0)throw Error('Quantité invalide.');price=p.price*n;}
    if(!Number.isFinite(price)||price<0)throw Error('Prix produit invalide.');total+=price;
  }
  if(!(total>0))throw Error('Ajoute un article payant au ticket.');
  return {total,grams};
}
function ksEligible(p){return p&&p.unit==='g'&&!p.inventoryOnly&&/^(fleurs?|résines?|resines?|king)$/i.test(p.cat||'');}
function ksOptions(spin,items,bId) {
  const paid=ksPaid(items,bId),r=spin.reward||{},amount=Number(r.amount);
  if(!['tips','paper','bonusgram'].includes(r.kind)||!Number.isSafeInteger(amount)||amount<1||amount>100)throw Error('Gain non utilisable en caisse.');
  let products;
  if(r.kind==='bonusgram')products=allCatalog().filter(p=>ksEligible(p)&&paid.grams[p.id]>=5&&(!p.boutiqueId||p.boutiqueId===bId));
  else {
    const gift=spin.gift_product;
    if(!gift)throw Error('Le produit cadeau doit être configuré sur Kingston.');
    products=allCatalog().filter(p=>String(p.wooId)===String(gift.id)&&p.unit!=='g'&&!p.inventoryOnly&&(!p.boutiqueId||p.boutiqueId===bId));
    if(!products.length)products=allCatalog().filter(p=>p.name.trim().toLowerCase()===gift.name.trim().toLowerCase()&&p.unit!=='g'&&!p.inventoryOnly&&(!p.boutiqueId||p.boutiqueId===bId));
    if(products.length!==1)throw Error('Produit cadeau non identifié dans le catalogue de caisse.');
  }
  if(!products.length)throw Error('Ajoute au moins 5 g payants d’une même fleur, résine ou gamme King.');
  return products.map(p=>({productId:p.id,name:p.name,amount,kind:r.kind,label:spin.label}));
}
function ksValidate(c,items,bId) {
  const paid=ksPaid(items,bId),p=findProduct(c.productId);
  if(!p||p.inventoryOnly||(p.boutiqueId&&p.boutiqueId!==bId))throw Error('Produit cadeau indisponible.');
  if(c.kind==='bonusgram'&&(!ksEligible(p)||!(paid.grams[p.id]>=5)))throw Error('Le cadeau exige 5 g payants du même produit.');
  if(c.kind!=='bonusgram'&&p.unit==='g')throw Error('Format du cadeau modifié.');
  return p;
}
function ksGiftLine(c,bId) {
  const p=findProduct(c.productId),g=c.kind==='bonusgram',lots=g?decrementFEFO(bId,p.id,c.amount):decrementUnits(bId,p.id,c.amount);
  return {produit:p.name,detail:(g?c.amount+' g':c.amount+' ×')+' offerts · King Spin',prix:0,productId:p.id,...(g?{grams:c.amount}:{qty:c.amount}),vat:vatRate(p),lots,kingSpin:c.spin,kingSpinClaim:c.id};
}
function ksStockCheck(c,items,bId) {
  ksValidate(c,items,bId);
  const saved=JSON.parse(JSON.stringify(stock[bId]||{}));
  try {
    for(const it of items){if(it.productId==='libre')continue;const p=findProduct(it.productId);
      if(p.unit==='g')decrementFEFO(bId,p.id,Math.round(Number(it.grams)*1000)/1000,it.lotCode);
      else decrementUnits(bId,p.id,it.packQty?Number(it.packQty)*Number(it.count||1):Number(it.qty||1),it.lotCode);
    }
    ksGiftLine(c,bId);
  }finally{stock[bId]=saved;}
}
function ksOwn(user,body) {
  const c=kingSpinClaims[String(body.kingSpinClaim||body.claim||'')];
  if(!c||c.bId!==ksShop(user,body)||c.ref!==String(body.customerRef||'').trim().toLowerCase())throw Error('Ce cadeau ne correspond pas au client et à la boutique du ticket.');
  return c;
}
async function ksCommit(c) {
  if(c.state!=='sold'||c.synced||kingSpinBusy.has(c.id))return;
  kingSpinBusy.add(c.id);
  try{
    if(!c.attempt){c.attempt=crypto.randomUUID();writeDataFileNow();}
    try{await ksRemote(c,'commit');}
    catch(e){await ksRemote(c,'begin');await ksRemote(c,'commit');}
    c.synced=true;writeDataFileNow();
  }
  catch(e){c.synced=false;console.error('King Spin : synchronisation en attente pour '+c.receipt);}
  finally{kingSpinBusy.delete(c.id);}
}
async function ksAbort(c,attempt){
  try{await ksRemote(c,'abort',attempt);delete c.abortAttempt;writeDataFileNow();}
  catch(e){c.abortAttempt=attempt;try{writeDataFileNow();}catch(_){}console.error('King Spin : annulation à synchroniser.');}
}
setInterval(()=>{for(const c of Object.values(kingSpinClaims))if(c.state==='sold'&&!c.synced)void ksCommit(c);else if(c.abortAttempt&&!kingSpinBusy.has(c.id)){kingSpinBusy.add(c.id);void ksAbort(c,c.abortAttempt).finally(()=>kingSpinBusy.delete(c.id));}},30000).unref();
// END KT_KING_SPIN_REDEEM_V1

let royAutoLog = [];         // journal des operations automatiques (300 dernieres)
function fb(id) { if (seqByB[id] == null) seqByB[id] = 0; if (gtByB[id] == null) gtByB[id] = 0; if (gtAvoirsByB[id] == null) gtAvoirsByB[id] = 0; if (!clotureSeqByB[id]) clotureSeqByB[id] = { Z: 0, M: 0, A: 0 }; return id; }

/* ----------------------------- Identite vendeur (e-facture / e-reporting) ---------------------------- */
// Identite par defaut du reseau. CHAQUE boutique porte sa PROPRE identite (boutiques[id].seller, souvent
// un SIREN distinct) ; on retombe sur celle-ci tant qu'une boutique n'a pas renseigne la sienne.
const SELLER = SELLER_DEFAULT;
function sellerFor(boutiqueId) { const b = boutiques[boutiqueId]; return (b && b.seller) || SELLER_DEFAULT; }

// ---- Identite de l'entreprise (emetteur legal des factures) : editable depuis l'ecran Reglages. ----
let entreprise = { denomination: '', adresse: '', codePostal: '', ville: '', siret: '', tva: '', contactPrenom: '', contactNom: '', telephone: '', factureAuto: false };
function entrepriseSafe() { return { denomination: entreprise.denomination || '', adresse: entreprise.adresse || '', codePostal: entreprise.codePostal || '', ville: entreprise.ville || '', siret: entreprise.siret || '', tva: entreprise.tva || '', contactPrenom: entreprise.contactPrenom || '', contactNom: entreprise.contactNom || '', telephone: entreprise.telephone || '', factureAuto: !!entreprise.factureAuto }; }

/* ----------------------------- Persistance disque (mode memoire) ---------------------------- */
// En mode PostgreSQL la base fait foi. Sinon, factures + commandes sont conservees dans un
// fichier JSON afin de SURVIVRE au redemarrage / a l'extinction du Mac.
const DATA_FILE = process.env.COMPTOIR_DATA_FILE || pathmod.join(__dirname, 'comptoir-data.json');
// Robustesse : garantir que le dossier des données existe AU DEMARRAGE.
// Cas /app/data monté en volume (persistant) OU, si le volume n'est pas encore là,
// on le crée localement — ainsi l'écriture ne casse jamais (plus d'erreur ENOENT).
try { fs.mkdirSync(pathmod.dirname(DATA_FILE), { recursive: true }); } catch (e) { console.error('Création du dossier de données impossible :', e.message); }
let persistTimer = null;
// Sauvegarde quotidienne (rotation : on garde les 14 dernières) AVANT d'écraser le fichier.
function backupDaily() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const bdir = pathmod.join(pathmod.dirname(DATA_FILE), 'comptoir-backups');
    if (!fs.existsSync(bdir)) fs.mkdirSync(bdir, { recursive: true });
    const bfile = pathmod.join(bdir, 'comptoir-data-' + new Date().toISOString().slice(0, 10) + '.json');
    if (!fs.existsSync(bfile)) {
      fs.copyFileSync(DATA_FILE, bfile);
      const files = fs.readdirSync(bdir).filter((f) => /^comptoir-data-.*\.json$/.test(f)).sort();
      while (files.length > 14) { try { fs.unlinkSync(pathmod.join(bdir, files.shift())); } catch (e) {} }
    }
  } catch (e) { console.error('Sauvegarde quotidienne impossible :', e.message); }
}
function writeDataFileNow() {
  backupDaily(); // copie de sécurité du jour avant remplacement
  // Écriture ATOMIQUE : fichier temporaire puis renommage -> jamais de fichier tronqué en cas de coupure.
  // NB : fiscalKey n'est PLUS écrite ici (stockée à part, fichier protégé).
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ v: 1, savedAt: new Date().toISOString(), pointsPerEuro: POINTS_PER_EURO, hideBaseCatalog, customProducts, stock, boutiques, invoiceSeq, lastHash, invoices, orderSeq, orders, fiscalEvents, fiscalSeq, lastFiscalSig, clotureSeq, gtPerpetuel, gtPerpetuelAvoirs, seqByB, gtByB, gtAvoirsByB, royaltiesRates, royaltiesStatus, clotureSeqByB, supplyOrders, supplySeq, stockMoves, proRate, pontDevices, sessions, proProducts, lastProSync, proLots, proStock, proBuyPrice, proSellPrice, proStockPush, proBlock, proExtras, proRename, warehouse, entreprise, adminCred, adminEmail, backupState, franchisees, sellers, royaltyInvoices, roySeq, royLastHash, posOrder, posCategories, royAuto, royAutoLog, kingSpinClaims, clientNotes }), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}
function persist() {
  if (PG || persistTimer) return; // ecriture groupee (debounce ~200 ms)
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try { writeDataFileNow(); } catch (e) { console.error('Persistance impossible :', e.message); }
  }, 200);
}
// Arret du serveur (SIGTERM a chaque redeploiement, SIGINT en local) : on ecrit IMMEDIATEMENT
// l'ecriture en attente — sinon les ~200 ms de donnees les plus recentes seraient perdues.
let shuttingDown = false;
function flushAndExit(sig) {
  if (shuttingDown) return; shuttingDown = true;
  try { if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; if (!PG) writeDataFileNow(); } } catch (e) { try { console.error('Flush arret impossible :', e.message); } catch (e2) {} }
  process.exit(0);
}
process.on('SIGTERM', function () { flushAndExit('SIGTERM'); });
process.on('SIGINT', function () { flushAndExit('SIGINT'); });

// ---- Sauvegarde EXTERNALISEE (stockage compatible S3 : Scaleway, Cloudflare R2, Backblaze B2, AWS...) ----
// Chaque nuit (et a la demande), le fichier de donnees + la cle de scellement partent vers un stockage
// INDEPENDANT du serveur : si le VPS meurt, les ventes et factures (obligation legale) survivent.
// Configuration par variables d'environnement (Coolify) :
//   KT_BACKUP_S3_ENDPOINT  ex: s3.fr-par.scw.cloud   (http://... accepte pour les tests locaux)
//   KT_BACKUP_S3_REGION    ex: fr-par
//   KT_BACKUP_S3_BUCKET    ex: kingtools-sauvegardes
//   KT_BACKUP_S3_KEY       identifiant de la cle d'acces
//   KT_BACKUP_S3_SECRET    cle secrete
//   KT_BACKUP_S3_PREFIX    optionnel (defaut kingtools/)
const BK = {
  endpoint: (process.env.KT_BACKUP_S3_ENDPOINT || '').trim(),
  region: (process.env.KT_BACKUP_S3_REGION || 'fr-par').trim(),
  bucket: (process.env.KT_BACKUP_S3_BUCKET || '').trim(),
  key: (process.env.KT_BACKUP_S3_KEY || '').trim(),
  secret: (process.env.KT_BACKUP_S3_SECRET || '').trim(),
  prefix: (process.env.KT_BACKUP_S3_PREFIX || 'kingtools/').trim().replace(/^\/+/, '').replace(/\/?$/, '/'),
};
let backupState = { lastAt: 0, lastOkAt: 0, lastStatus: '', lastError: '', lastBytes: 0, lastKeys: [], lastTrigger: '' };
let bkRunning = false;
function bkConfigured() { return !!(BK.endpoint && BK.bucket && BK.key && BK.secret); }
function bkParseEndpoint() {
  let proto = 'https', host = BK.endpoint;
  const m = /^(https?):\/\//.exec(host); if (m) { proto = m[1]; host = host.slice(m[0].length); }
  host = host.replace(/\/+$/, '');
  let port = proto === 'https' ? 443 : 80;
  const pm = /^(.*):(\d+)$/.exec(host); if (pm) { host = pm[1]; port = Number(pm[2]); }
  return { proto, host, port, hostHeader: host + ((proto === 'https' && port !== 443) || (proto === 'http' && port !== 80) ? ':' + port : '') };
}
function bkUriEncode(s) { return encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()); }
// Signature AWS SigV4 (service s3) — implementation pure Node, en-tetes signes : host;x-amz-content-sha256;x-amz-date
function bkSign(method, encPath, hostHeader, payloadHash, now) {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');   // YYYYMMDDTHHMMSSZ
  const date = amzDate.slice(0, 8);
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalHeaders = 'host:' + hostHeader + '\n' + 'x-amz-content-sha256:' + payloadHash + '\n' + 'x-amz-date:' + amzDate + '\n';
  const canonicalRequest = method + '\n' + encPath + '\n' + '\n' + canonicalHeaders + '\n' + signedHeaders + '\n' + payloadHash;
  const scope = date + '/' + BK.region + '/s3/aws4_request';
  const stringToSign = 'AWS4-HMAC-SHA256\n' + amzDate + '\n' + scope + '\n' + crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex');
  const hm = (k, s) => crypto.createHmac('sha256', k).update(s, 'utf8').digest();
  const kSigning = hm(hm(hm(hm('AWS4' + BK.secret, date), BK.region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  return { amzDate, authorization: 'AWS4-HMAC-SHA256 Credential=' + BK.key + '/' + scope + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature };
}
function bkPutObject(objectKey, body, contentType) {
  return new Promise((resolve) => {
    try {
      const ep = bkParseEndpoint();
      const encPath = ('/' + BK.bucket + '/' + objectKey).split('/').map(bkUriEncode).join('/');
      const payloadHash = crypto.createHash('sha256').update(body).digest('hex');
      const sig = bkSign('PUT', encPath, ep.hostHeader, payloadHash, new Date());
      const mod = ep.proto === 'https' ? require('https') : require('http');
      const rq = mod.request({
        hostname: ep.host, port: ep.port, path: encPath, method: 'PUT',
        headers: {
          'Host': ep.hostHeader,
          'Content-Type': contentType,
          'Content-Length': body.length,
          'x-amz-content-sha256': payloadHash,
          'x-amz-date': sig.amzDate,
          'Authorization': sig.authorization,
        },
      }, (r) => {
        let d = ''; r.on('data', (c) => { d += c; });
        r.on('end', () => {
          if (r.statusCode >= 200 && r.statusCode < 300) resolve({ ok: true, key: objectKey });
          else resolve({ ok: false, status: r.statusCode, error: 'Stockage: HTTP ' + r.statusCode + ' — ' + String(d).replace(/\s+/g, ' ').slice(0, 240) });
        });
      });
      rq.setTimeout(25000, () => { try { rq.destroy(new Error('timeout')); } catch (e) {} });
      rq.on('error', (e) => resolve({ ok: false, error: 'Reseau stockage: ' + e.message }));
      rq.write(body); rq.end();
    } catch (e) { resolve({ ok: false, error: 'Envoi impossible: ' + e.message }); }
  });
}
// Enveloppe de sauvegarde : contenu COMPLET du fichier de donnees + cle de scellement fiscal (necessaire a une restauration).
function bkBuildEnvelope() {
  try {
    if (PG) return { ok: false, error: 'Mode PostgreSQL : la sauvegarde se gère au niveau de la base de données.' };
    if (!fs.existsSync(DATA_FILE)) return { ok: false, error: 'Aucun fichier de données à sauvegarder pour le moment.' };
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);   // valide le JSON : on ne sauvegarde jamais un fichier corrompu sans le savoir
    const env = { kingtools: 'sauvegarde', v: 1, exportedAt: new Date().toISOString(), dataFile: pathmod.basename(DATA_FILE), fiscalKey: fiscalKey || '', data: parsed };
    return { ok: true, json: JSON.stringify(env) };
  } catch (e) { return { ok: false, error: 'Lecture des données impossible : ' + e.message }; }
}
async function bkRun(trigger) {
  if (!bkConfigured()) return { ok: false, error: 'Sauvegarde externe non configurée (variables KT_BACKUP_S3_* absentes).' };
  if (bkRunning) return { ok: false, error: 'Une sauvegarde est déjà en cours.' };
  bkRunning = true;
  try {
    backupState.lastAt = Date.now(); backupState.lastTrigger = trigger;
    const env = bkBuildEnvelope();
    if (!env.ok) { backupState.lastStatus = 'erreur'; backupState.lastError = env.error; persist(); return { ok: false, error: env.error }; }
    const gz = require('zlib').gzipSync(Buffer.from(env.json, 'utf8'));
    const d = new Date();
    const keys = [BK.prefix + 'kingtools-derniere.json.gz', BK.prefix + 'kingtools-jour-' + String(d.getDate()).padStart(2, '0') + '.json.gz'];
    if (d.getDate() === 1) keys.push(BK.prefix + 'kingtools-mois-' + String(d.getMonth() + 1).padStart(2, '0') + '.json.gz');
    const done = [];
    for (const k of keys) {
      const r = await bkPutObject(k, gz, 'application/gzip');
      if (!r.ok) { backupState.lastStatus = 'erreur'; backupState.lastError = r.error; persist(); return { ok: false, error: r.error, key: k }; }
      done.push(k);
    }
    backupState.lastOkAt = Date.now(); backupState.lastStatus = 'ok'; backupState.lastError = ''; backupState.lastBytes = gz.length; backupState.lastKeys = done;
    persist();
    return { ok: true, bytes: gz.length, keys: done };
  } finally { bkRunning = false; }
}
function loadPersisted() {
  if (PG) return;
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (d.adminCred && typeof d.adminCred === 'object') adminCred = d.adminCred;   // mot de passe admin persiste (avant rebuildAccounts)
    if (typeof d.adminEmail === 'string') adminEmail = d.adminEmail;               // e-mail de recuperation admin
    if (d.backupState && typeof d.backupState === 'object') backupState = Object.assign(backupState, d.backupState);   // etat de la sauvegarde externe
    if (d.warehouse && d.warehouse.version === 1 && Array.isArray(d.warehouse.lots) && Array.isArray(d.warehouse.receipts) && Array.isArray(d.warehouse.moves)) warehouse = Object.assign(warehouse, d.warehouse);
    if (d.proStock && typeof d.proStock === 'object') proStock = d.proStock;                 // stock grossiste (Basecamp/kingbase)
    if (d.proBuyPrice && typeof d.proBuyPrice === 'object') proBuyPrice = d.proBuyPrice;     // prix d'achat grossiste (admin)
    if (d.proSellPrice && typeof d.proSellPrice === 'object') proSellPrice = d.proSellPrice; // prix de vente aux franchises (override admin)
    if (Array.isArray(d.proExtras)) proExtras = d.proExtras;                                   // produits grossiste ajoutes a la main
    if (d.proRename && typeof d.proRename === 'object') proRename = d.proRename;             // noms modifies par l'admin (survivent aux synchros)
    if (d.proBlock && typeof d.proBlock === 'object') proBlock = { mode: ['off', 'all', 'selected'].indexOf(d.proBlock.mode) >= 0 ? d.proBlock.mode : 'off', message: String(d.proBlock.message || '').slice(0, 1000), ids: Array.isArray(d.proBlock.ids) ? d.proBlock.ids.map(String) : [] }; // blocage reassort franchises
    if (d.proStockPush && typeof d.proStockPush === 'object') proStockPush = Object.assign(proStockPush, d.proStockPush);
    if (typeof d.pointsPerEuro === 'number') { POINTS_PER_EURO = d.pointsPerEuro; if (loyalty) loyalty.pointsPerEuro = POINTS_PER_EURO; }
    if (typeof d.hideBaseCatalog === 'boolean') hideBaseCatalog = d.hideBaseCatalog;
    if (Array.isArray(d.customProducts)) { customProducts = d.customProducts; customProducts.forEach(ensureStock); }
    // Migration : les fleurs importees du site sans categorie WooCommerce etaient rangees dans « Boutique ».
    customProducts.forEach((p) => { if (p.source === 'woo' && p.cat === 'Boutique' && p.unit === 'g') p.cat = 'Fleurs'; });
    if (d.stock && typeof d.stock === 'object') { for (const b in d.stock) { stock[b] = d.stock[b]; } }
    if (Array.isArray(d.invoices)) { invoices.length = 0; d.invoices.forEach((i) => invoices.push(i)); }
    if (typeof d.invoiceSeq === 'number') invoiceSeq = d.invoiceSeq;
    if (typeof d.lastHash === 'string') lastHash = d.lastHash;
    if (Array.isArray(d.orders)) orders = d.orders;
    if (typeof d.orderSeq === 'number') orderSeq = d.orderSeq;
    if (Array.isArray(d.fiscalEvents)) fiscalEvents = d.fiscalEvents;
    if (typeof d.fiscalSeq === 'number') fiscalSeq = d.fiscalSeq;
    if (typeof d.lastFiscalSig === 'string') lastFiscalSig = d.lastFiscalSig;
    if (d.clotureSeq && typeof d.clotureSeq === 'object') clotureSeq = Object.assign({ Z: 0, M: 0, A: 0 }, d.clotureSeq);
    if (typeof d.gtPerpetuel === 'number') gtPerpetuel = d.gtPerpetuel;
    if (typeof d.gtPerpetuelAvoirs === 'number') gtPerpetuelAvoirs = d.gtPerpetuelAvoirs;
    if (typeof d.fiscalKey === 'string') fiscalKey = d.fiscalKey;
    // Registre des boutiques (franchises) + identites legales + mots de passe managers.
    if (d.boutiques && typeof d.boutiques === 'object' && Object.keys(d.boutiques).length) { boutiques = d.boutiques; rebuildAccounts(); }
    for (const id of boutiqueIds()) { if (!stock[id]) stock[id] = {}; }
    // Etat fiscal PAR boutique : restaurer ; a defaut (ancien format) reconstituer depuis l'historique.
    if (d.seqByB && typeof d.seqByB === 'object') seqByB = d.seqByB;
    if (d.gtByB && typeof d.gtByB === 'object') gtByB = d.gtByB;
    if (d.gtAvoirsByB && typeof d.gtAvoirsByB === 'object') gtAvoirsByB = d.gtAvoirsByB;
    if (d.royaltiesRates && typeof d.royaltiesRates === 'object') royaltiesRates = d.royaltiesRates;
    if (d.royaltiesStatus && typeof d.royaltiesStatus === 'object') royaltiesStatus = d.royaltiesStatus;
    if (d.clotureSeqByB && typeof d.clotureSeqByB === 'object') clotureSeqByB = d.clotureSeqByB;
    if (Array.isArray(d.stockMoves)) stockMoves = d.stockMoves;
    if (Array.isArray(d.supplyOrders)) supplyOrders = d.supplyOrders;
    if (d.pontDevices && typeof d.pontDevices === 'object') Object.assign(pontDevices, d.pontDevices);
    if (d.sessions && typeof d.sessions === 'object') { const _now = Date.now(); for (const t in d.sessions) { const s = d.sessions[t]; if (s && s.exp > _now) sessions[t] = s; } } // garde les connexions actives apres un redemarrage
    if (d.franchisees && typeof d.franchisees === 'object') franchisees = d.franchisees;   // comptes franchises (multi-boutiques)
    if (d.sellers && typeof d.sellers === 'object') sellers = d.sellers;                   // comptes vendeurs (onglets autorises)
    if (Array.isArray(d.royaltyInvoices)) royaltyInvoices = d.royaltyInvoices;             // factures de redevance (scellees)
    if (typeof d.roySeq === 'number') roySeq = d.roySeq;
    if (typeof d.royLastHash === 'string') royLastHash = d.royLastHash;
    if (d.royAuto && typeof d.royAuto === 'object') {                                          // redevances automatiques (reglage admin)
      const ra = d.royAuto;
      if (typeof ra.enabled === 'boolean') royAuto.enabled = ra.enabled;
      if (typeof ra.block === 'boolean') royAuto.block = ra.block;
      if (/^\d{4}-\d{2}$/.test(String(ra.startYm || ''))) royAuto.startYm = ra.startYm;
      ['lastTickAt', 'updatedAt', 'updatedBy'].forEach(function (k) { if (typeof ra[k] === 'string') royAuto[k] = ra[k]; });
    }
    if (d.kingSpinClaims && typeof d.kingSpinClaims === 'object' && !Array.isArray(d.kingSpinClaims)) kingSpinClaims=d.kingSpinClaims;
    if (d.clientNotes && typeof d.clientNotes === 'object' && !Array.isArray(d.clientNotes)) clientNotes = d.clientNotes;   // notes internes clients (caisse)
    if (Array.isArray(d.royAutoLog)) royAutoLog = d.royAutoLog.slice(-300);
    if (d.posCategories && typeof d.posCategories === 'object' && !Array.isArray(d.posCategories)) posCategories = d.posCategories;
    if (d.posOrder && typeof d.posOrder === 'object') posOrder = d.posOrder;                  // ordre d'affichage caisse par boutique
    if (Array.isArray(d.proProducts)) { proProducts = d.proProducts; proProducts.forEach(ensureStock); }
    if (d.proLots && typeof d.proLots === 'object') proLots = d.proLots;
    if (d.entreprise && typeof d.entreprise === 'object') Object.assign(entreprise, d.entreprise);
    if (typeof d.lastProSync === 'number') lastProSync = d.lastProSync;
    if (typeof d.supplySeq === 'number') supplySeq = d.supplySeq;
    if (typeof d.proRate === 'number') proRate = d.proRate;
    if (!d.seqByB || !d.gtByB) {                              // migration : numerotation continue + totaux par boutique
      for (const inv of invoices) {
        const id = inv.boutiqueId || 'aix'; fb(id);
        seqByB[id] += 1;
        if (inv.total >= 0) gtByB[id] = Math.round((gtByB[id] + inv.total) * 100) / 100;
        else gtAvoirsByB[id] = Math.round((gtAvoirsByB[id] + inv.total) * 100) / 100;
      }
    }
    console.log('Journal recharge depuis le disque : ' + invoices.length + ' facture(s), ' + orders.length + ' commande(s), ' + fiscalEvents.length + ' evenement(s) fiscaux.');
  } catch (e) {
    console.error('Lecture persistance impossible :', e.message);
    // KT_DURCI : on garde une copie intacte du fichier tel qu'il etait avant que le serveur ne le reecrive.
    try { if (fs.existsSync(DATA_FILE)) { const keep = DATA_FILE + '.illisible-' + new Date().toISOString().replace(/[:.]/g, '-'); fs.copyFileSync(DATA_FILE, keep); console.error('Copie de securite du fichier de donnees : ' + keep); } } catch (e2) { console.error('Copie de securite impossible :', e2.message); }
  }
}

/* ----------------------------- Fidelite (demo ou production) ---------------------------- */
function makeDemoLoyalty() {
  const store = { 'lenny@kingston-cbd.fr': 240, 'sarah@kingston-cbd.fr': 90 };
  const seen = new Set();
  const fakeFetch = async (url, opts) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/balance')) {
      const user = u.searchParams.get('user');
      if (!(user in store)) return { ok: false, status: 404, json: async () => ({ message: 'Client introuvable' }) };
      return { ok: true, status: 200, json: async () => ({ user_id: 7, email: user, name: user, points: store[user], type: 'mycred_default' }) };
    }
    if (u.pathname.endsWith('/adjust')) {
      const b = JSON.parse(opts.body);
      if (b.ref && seen.has(b.ref)) return { ok: true, status: 200, json: async () => ({ points: store[b.user], duplicate: true }) };
      if (b.ref) seen.add(b.ref);
      store[b.user] = (store[b.user] || 0) + b.amount;
      return { ok: true, status: 200, json: async () => ({ points: store[b.user], adjusted: b.amount }) };
    }
    if (u.pathname.endsWith('/customers') || u.pathname.endsWith('/clients')) {
      const s = (u.searchParams.get('search') || '').toLowerCase();
      const names = { 'lenny@kingston-cbd.fr': 'Lenny K.', 'sarah@kingston-cbd.fr': 'Sarah M.' };
      let list = Object.keys(store).map((email, i) => ({ user_id: i + 1, name: names[email] || email, email, phone: '', points: store[email] }));
      if (s) list = list.filter((c) => c.email.toLowerCase().includes(s) || c.name.toLowerCase().includes(s));
      return { ok: true, status: 200, json: async () => ({ type: 'mycred_default', total: list.length, count: list.length, customers: list }) };
    }
    return { ok: false, status: 404, json: async () => ({ message: 'route inconnue' }) };
  };
  return new ComptoirLoyalty({ baseUrl: 'https://demo.local', apiKey: 'demo', pointsPerEuro: POINTS_PER_EURO, fetchImpl: fakeFetch });
}

let loyalty, LOYALTY_MODE;
if (process.env.COMPTOIR_WP_URL && process.env.COMPTOIR_API_KEY) {
  loyalty = new ComptoirLoyalty({
    baseUrl: process.env.COMPTOIR_WP_URL,
    apiKey: process.env.COMPTOIR_API_KEY,
    pointType: process.env.COMPTOIR_POINT_TYPE || 'mycred_default',
    pointsPerEuro: POINTS_PER_EURO,
  });
  LOYALTY_MODE = 'production (myCred reel)';
} else {
  loyalty = makeDemoLoyalty();
  LOYALTY_MODE = 'demo (faux myCred local)';
}

// Connecteur GROSSISTE (kingbase.fr) : cree les commandes de reassort dans WooCommerce de kingbase.fr.
// Necessite COMPTOIR_PRO_KEY (cle du plugin connecteur installe sur kingbase.fr). Le catalogue, lui,
// se synchronise sans cle (Store API publique).
let proConnector = null;
if (PRO_WP_URL && PRO_WP_KEY && typeof fetch !== 'undefined') {
  try { proConnector = new ComptoirLoyalty({ baseUrl: PRO_WP_URL, apiKey: PRO_WP_KEY, fetchImpl: fetch }); } catch (e) { proConnector = null; }
}

/* ----------------------------- Helpers fiscaux ---------------------------- */
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function invoiceBody(f) { return JSON.stringify([f.seq, f.num, f.boutiqueId, f.total, f.lines, f.client, f.payment, f.date, f.prevHash]); }
// Sceau HMAC-SHA256 d'un ticket (clé secrète) : empêche de recalculer la chaîne après altération.
function sealInvoice(body, hash) { return fiscalKey ? crypto.createHmac('sha256', fiscalKey).update(body + '|' + hash).digest('hex') : null; }

function createInvoice(boutiqueId, total, lines, client, payment, source) {
  fb(boutiqueId);
  const seq = ++seqByB[boutiqueId];                         // numerotation PROPRE a la boutique (entite)
  const b = boutiques[boutiqueId];
  const prefix = (b && b.prefix) || String(boutiqueId || 'KING').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5) || 'KING';
  const num = prefix + '-' + new Date().getFullYear() + '-' + String(seq).padStart(4, '0');
  const date = new Date().toISOString();
  const fields = { seq, num, boutiqueId, total, lines, client, payment, date, prevHash: lastHash };
  const body = invoiceBody(fields);
  const hash = sha256(body);
  // Identite legale FIGEE sur la facture (entite emettrice). 'source'/'seal' = metadonnees hors empreinte.
  const sl = sellerFor(boutiqueId);
  const inv = Object.assign({}, fields, { hash, seal: sealInvoice(body, hash), source: source || 'caisse',
    seller: { name: sl.name, siren: sl.siren, vat: sl.vat, address: sl.address, zip: sl.zip, city: sl.city, country: sl.country },
    emetteur: entrepriseSafe() });   // identite legale de l'entreprise FIGEE a l'emission (pour les factures)
  invoices.push(inv);
  lastHash = hash;                                          // chaine d'empreintes UNIQUE (inalterabilite globale)
  // Grand Total perpetuel : PAR boutique (entite) ET reseau (tableau de bord). Jamais remis a zero.
  if (total >= 0) { gtByB[boutiqueId] = Math.round((gtByB[boutiqueId] + total) * 100) / 100; gtPerpetuel = Math.round((gtPerpetuel + total) * 100) / 100; }
  else { gtAvoirsByB[boutiqueId] = Math.round((gtAvoirsByB[boutiqueId] + total) * 100) / 100; gtPerpetuelAvoirs = Math.round((gtPerpetuelAvoirs + total) * 100) / 100; }
  persist();
  return inv;
}

/* ---------------------- Journal des événements (JET) ---------------------- */
// Enregistre un événement fiscal SCELLE et CHAINE (inaltérabilité + sécurisation).
function logFiscalEvent(type, boutiqueId, data) {
  const seq = ++fiscalSeq;
  const date = new Date().toISOString();
  const e = { seq: seq, type: type, boutiqueId: boutiqueId || null, date: date, data: data || {}, prevSig: lastFiscalSig };
  e.sig = fiscal.sealEvent(e, fiscalKey);
  fiscalEvents.push(e);
  lastFiscalSig = e.sig;
  persist();
  return e;
}

// Sélectionne les factures d'une période de clôture pour une boutique.
//  - Z : depuis la dernière clôture Z de la boutique (exclu) jusqu'à maintenant ;
//  - M : du 1er du mois courant à maintenant ; A : du 1er janvier à maintenant.
function facturesPourCloture(type, bId, nowIso) {
  const now = nowIso || new Date().toISOString();
  let depuis = null;
  if (type === 'Z') {
    const lastZ = fiscalEvents.filter((e) => e.type === 'CLOTURE_Z' && e.boutiqueId === bId).sort((a, b) => a.seq - b.seq).pop();
    depuis = lastZ ? lastZ.data.jusqua : null; // borne basse exclusive
  } else if (type === 'M') {
    depuis = now.slice(0, 7) + '-01T00:00:00.000Z';
  } else if (type === 'A') {
    depuis = now.slice(0, 4) + '-01-01T00:00:00.000Z';
  }
  const list = invoices.filter((i) => i.boutiqueId === bId)
    .filter((i) => (depuis ? i.date > depuis : true))
    .filter((i) => i.date <= now);
  return { factures: list, depuis: depuis, jusqua: now };
}

// Réalise une clôture (Z/M/A) : agrège, capture le GT perpétuel, scelle dans le JET.
function faireCloture(type, bId) {
  fb(bId);
  const sel = facturesPourCloture(type, bId);
  const agg = fiscal.aggregate(sel.factures);
  const numero = ++clotureSeqByB[bId][type];               // compteur de cloture PROPRE a la boutique
  const data = Object.assign({
    numero: numero,
    periode: type === 'Z' ? 'journalière' : (type === 'M' ? 'mensuelle' : 'annuelle'),
    depuis: sel.depuis, jusqua: sel.jusqua,
    grandTotalPerpetuel: gtByB[bId],                        // Grand Total perpetuel de CETTE boutique (entite)
    grandTotalAvoirsPerpetuel: gtAvoirsByB[bId],
  }, agg);
  return logFiscalEvent('CLOTURE_' + type, bId, data);
}

function verifyChain() {
  let prev = 'GENESIS', chainOk = true, brokenAt = null;
  // La chaine d'empreintes est UNIQUE pour l'installation : chaque facture est scellee
  // avec l'empreinte de la precedente, dans l'ordre de CREATION (lastHash global).
  // 'seq' est la numerotation PROPRE a chaque boutique (entite) -> il y a donc plusieurs
  // factures avec le meme seq (une par boutique). On NE doit PAS trier par seq : cela
  // melangerait l'ordre reel de la chaine. Le tableau 'invoices' est append-only et
  // conserve l'ordre de creation (persistance incluse) -> c'est l'ordre canonique.
  for (const inv of invoices) {
    const body = invoiceBody(inv);
    const recomputed = sha256(body);
    // Sceau HMAC : si présent, il doit correspondre (détecte une altération même si les empreintes ont été recalculées).
    let sealOk = true;
    if (inv.seal != null && fiscalKey) { sealOk = (crypto.createHmac('sha256', fiscalKey).update(body + '|' + inv.hash).digest('hex') === inv.seal); }
    if (inv.prevHash !== prev || recomputed !== inv.hash || !sealOk) { chainOk = false; brokenAt = inv.num; break; }
    prev = inv.hash;
  }
  return { chainOk, invoices: invoices.length, brokenAt };
}

/* ----------------------------- Helpers stock ---------------------------- */

// KT_STOCK_COUNTS_20261007
function ktCountRows(bId,p){const s=(stock[bId]||{})[p.id]||{},unit=p.unit==='g'?'g':'u',key=unit==='g'?'g':'qty',list=unit==='g'?(s.lots||[]):(s.unitLots||[]);
 const rows=list.map((l,i)=>({key:String(i),code:l.lot||'Stock historique — lot non renseigné',qty:l[key]||0,expiry:ktLotExpiry(l)||''}));
 if(unit==='u')rows.push({key:'legacy',code:'Stock historique — lot non renseigné',qty:Math.max(0,(s.units||0)-list.reduce((n,l)=>n+(l.qty||0),0)),expiry:''});
 if(unit==='g'&&!rows.length)rows.push({key:'legacy',code:'Stock historique — lot non renseigné',qty:0,expiry:''});
 return rows;
}

function totalGrams(s) { return s && s.lots ? s.lots.reduce((a, l) => a + l.g, 0) : 0; }

function decrementFEFO(boutiqueId,productId,grams,lotCode){
 const s=(stock[boutiqueId]||{})[productId];if(!s||!Array.isArray(s.lots))throw new Error('Produit non disponible dans cette boutique');
 return ktTakeRetail(s,grams,'g',lotCode);
}

// Prix d'un grammage LIBRE (saisi en caisse) d'apres les paliers programmes du produit — regle du
// « palier atteint » : tarif au gramme du plus grand palier <= grammes (sinon 1er palier), PLAFONNE au
// prix du palier superieur (la degressivite ne doit jamais rendre 24 g plus cher que 25 g).
function tierPriceForGrams(tiers, grams) {
  const t = (tiers || []).slice().sort((a, b) => a[0] - b[0]);
  if (!t.length || !(grams > 0)) return null;
  let base = t[0];
  for (const x of t) { if (x[0] <= grams) base = x; else break; }
  let price = grams * (base[1] / base[0]);
  for (const x of t) { if (x[0] > grams) { if (price > x[1]) price = x[1]; break; } }
  return Math.round(price * 100) / 100;
}

function decrementUnits(boutiqueId,productId,qty,lotCode){
 const s=(stock[boutiqueId]||{})[productId];if(!Number.isSafeInteger(qty)||qty<=0)throw new Error('Quantité entière positive requise');
 if(!s||typeof s.units!=='number')throw new Error('Produit non disponible dans cette boutique');
 return ktTakeRetail(s,qty,'u',lotCode);
}

/* ----------------------------- Serveur HTTP ---------------------------- */
// CORS restreint : on n'autorise que les origines locales (l'app et la borne sont servies
// par ce serveur, en localhost). Une origine externe ne reçoit AUCUN en-tête CORS -> bloquée.
const COMMON_CORS = {
  'access-control-allow-headers': 'content-type, x-comptoir-token',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
};
function corsFor(req) {
  const o = (req && req.headers && req.headers.origin) || '';
  const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
  const extra = process.env.COMPTOIR_ALLOWED_ORIGIN || '';
  const h = Object.assign({}, COMMON_CORS);
  if (o && (local || (extra && o === extra))) h['access-control-allow-origin'] = o;
  else if (!o) h['access-control-allow-origin'] = '*'; // appel sans origine (curl, app native) -> toléré
  return h;
}
function send(res, status, obj) {
  res.writeHead(status, Object.assign({ 'content-type': 'application/json; charset=utf-8' }, res._cors || COMMON_CORS));
  res.end(JSON.stringify(obj, res._hideSupplier ? function(k,v){if(k==='lot'&&this&&Array.isArray(this.warehouseLots))return this.warehouseLots.map(p=>p.franchiseCode||p.kingstonCode||'En attribution').join(', ');if(k==='code'&&this&&Object.prototype.hasOwnProperty.call(this,'supplierCode'))return undefined;return ['previousLots','supplier','supplierCode','supplierLot','receiptId','receiptDate','franchiseCodeHistory'].includes(k)?undefined:v;} : null, 2));
}
/* --------------------------- Securite HTTP ---------------------------- */
// En-tetes de securite poses sur TOUTES les reponses.
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdnjs.cloudflare.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com",
    "font-src 'self' data: https://fonts.gstatic.com https://cdnjs.cloudflare.com",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'self'",
  ].join('; '),
};
function applySecurityHeaders(req, res) {
  for (const k in SEC_HEADERS) res.setHeader(k, SEC_HEADERS[k]);
  // HSTS seulement derriere HTTPS (Coolify/Traefik pose x-forwarded-proto=https)
  if (req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

// --- Anti-bruteforce sur /api/login (en memoire, par IP) ---
const loginAttempts = new Map();
const LOGIN_MAX = 8;
const LOGIN_WINDOW = 15 * 60 * 1000;
const LOGIN_BLOCK = 15 * 60 * 1000;
function clientIp(req) {
  const xff = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || (req.socket && req.socket.remoteAddress) || 'unknown';
}
function loginThrottle(req) {
  const ip = clientIp(req), now = Date.now();
  const e = loginAttempts.get(ip);
  if (e && e.blockedUntil > now) return { blocked: true, ip, retry: Math.ceil((e.blockedUntil - now) / 1000) };
  return { blocked: false, ip };
}
function loginFail(ip) {
  const now = Date.now();
  let e = loginAttempts.get(ip);
  if (!e || (now - e.first) > LOGIN_WINDOW) e = { count: 0, first: now, blockedUntil: 0 };
  e.count++;
  if (e.count >= LOGIN_MAX) e.blockedUntil = now + LOGIN_BLOCK;
  loginAttempts.set(ip, e);
}
function loginOk(ip) { loginAttempts.delete(ip); }
setInterval(() => {
  const now = Date.now();
  for (const [ip, e] of loginAttempts) {
    if (e.blockedUntil < now && (now - e.first) > LOGIN_WINDOW) loginAttempts.delete(ip);
  }
}, 10 * 60 * 1000).unref();

const KT_BODY_MAX = 8 * 1024 * 1024;   // KT_DURCI : 8 Mo max par requete (photo produit 4 Mo en base64 comprise)
// Limiteur simple en memoire : au plus `max` evenements par `windowMs` pour une cle (IP, compte...).
const ktRateMap = new Map();
function ktRateHit(key, max, windowMs) { const now = Date.now(); let e = ktRateMap.get(key); if (!e || now - e.first > windowMs) e = { n: 0, first: now }; e.n++; ktRateMap.set(key, e); return e.n > max; }
function ktRateOver(key, max, windowMs) { const e = ktRateMap.get(key); return !!(e && Date.now() - e.first <= windowMs && e.n >= max); }
setInterval(() => { const now = Date.now(); for (const [k, e] of ktRateMap) { if (now - e.first > 3600000) ktRateMap.delete(k); } }, 10 * 60 * 1000).unref();
function readJson(req) {
  return new Promise((resolve) => {
    let d = '', n = 0, tooBig = false;
    req.on('data', (c) => { if (tooBig) return; n += c.length; if (n > KT_BODY_MAX) { tooBig = true; d = ''; return; } d += c; });
    req.on('error', () => resolve({}));
    req.on('end', () => { if (tooBig) return resolve({}); try { const j = d ? JSON.parse(d) : {}; resolve(j && typeof j === 'object' ? j : {}); } catch (e) { resolve({}); } });
  });
}

// TVA : taux par produit (defaut 20%). Les prix affiches sont TTC.
function vatRate(p) { return typeof p.vat === 'number' ? p.vat : 0.20; }
function computeTva(lines, brut, remise) {
  const byRate = {};
  lines.forEach((l) => { const share = brut !== 0 ? l.prix / brut : 0; const ttc = l.prix - remise * share; byRate[l.vat] = (byRate[l.vat] || 0) + ttc; });   // brut negatif = AVOIR (remise inversee au prorata)
  const ventilation = Object.keys(byRate).map((r) => {
    const rate = Number(r); const ttc = Math.round(byRate[r] * 100) / 100;
    const ht = Math.round((ttc / (1 + rate)) * 100) / 100; const tva = Math.round((ttc - ht) * 100) / 100;
    return { taux: Math.round(rate * 100) + '%', baseHT: ht, tva: tva, ttc: ttc };
  });
  const totalHT = Math.round(ventilation.reduce((a, v) => a + v.baseHT, 0) * 100) / 100;
  const totalTVA = Math.round(ventilation.reduce((a, v) => a + v.tva, 0) * 100) / 100;
  return { ventilation: ventilation, totalHT: totalHT, totalTVA: totalTVA };
}

/* --------------------------- Email facture (Brevo) ---------------------------- */
const MAIL_KEY = process.env.BREVO_API_KEY || '';
const MAIL_FROM = process.env.COMPTOIR_MAIL_FROM || '';
const MAIL_FROM_NAME = process.env.COMPTOIR_MAIL_FROM_NAME || 'KINGSTON';
function ktValidEmail(e){ e = String(e||''); var at=e.indexOf('@'); var dot=e.lastIndexOf('.'); return at>0 && dot>at+1 && dot<e.length-1 && e.indexOf(' ')<0; }
function invoiceEmailHtml(inv) {
  var sl = inv.seller || sellerFor(inv.boutiqueId);
  var E = function(x){ return String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;'); };
  var M = function(n){ return (Math.round((Number(n) || 0) * 100) / 100).toFixed(2).replace('.', ',') + ' €'; };
  var dt = new Date(inv.date);
  var rows = (inv.lines || []).map(function(l){ return '<tr><td style="padding:6px 0;border-bottom:1px solid #eee">' + E(l.produit || l.name || 'Article') + (l.detail ? '<br><span style="color:#888;font-size:12px">' + E(l.detail) + '</span>' : '') + '</td><td style="padding:6px 0;border-bottom:1px solid #eee;text-align:center;color:#555">' + (l.grams ? E(l.grams) + ' g' : (l.qty || 1)) + '</td><td style="padding:6px 0;border-bottom:1px solid #eee;text-align:right;white-space:nowrap">' + M(l.prix != null ? l.prix : l.price) + '</td></tr>'; }).join('');
  return '<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">'
    + '<div style="background:#161310;color:#e6c884;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-size:22px;font-weight:800;letter-spacing:.12em">KINGSTON</div><div style="color:#cdbf9f;font-size:12px;margin-top:2px">' + E(sl.name || 'KINGSTON') + (sl.city ? ' · ' + E(sl.city) : '') + '</div></div>'
    + '<div style="border:1px solid #ece7df;border-top:none;border-radius:0 0 14px 14px;padding:22px 24px">'
    + '<p style="margin:0 0 4px;font-size:15px">Bonjour,</p><p style="margin:0 0 16px;color:#555;font-size:14px">Voici votre facture pour votre achat chez KINGSTON. Merci de votre visite !</p>'
    + '<div style="font-size:13px;color:#777;margin-bottom:6px">Facture <b style="color:#1a1a1a">' + E(inv.num) + '</b> · ' + dt.toLocaleDateString('fr-FR') + ' ' + dt.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) + '</div>'
    + '<table style="width:100%;border-collapse:collapse;font-size:14px;margin:8px 0 4px">' + rows + '</table>'
    + (inv.remise ? '<div style="display:flex;justify-content:space-between;font-size:13px;color:#555;margin:6px 0"><span>Remise fidélité</span><span>-' + M(inv.remise) + '</span></div>' : '')
    + '<div style="display:flex;justify-content:space-between;font-weight:800;font-size:18px;margin-top:10px;padding-top:10px;border-top:2px solid #161310"><span>Total</span><span>' + M(inv.total) + '</span></div>'
    + '<div style="display:flex;justify-content:space-between;font-size:13px;color:#555;margin-top:4px"><span>Règlement</span><span>' + E(inv.payment || 'Carte') + '</span></div>'
    + '<div style="margin-top:18px;font-size:11px;color:#999">'
    + (sl.siren && sl.siren !== '000000000' ? 'SIREN ' + E(sl.siren) : '') + (sl.vat && sl.vat !== 'FR00000000000' ? ' · TVA ' + E(sl.vat) : '')
    + '<br>Données de caisse sécurisées et inaltérables.' + (inv.seal ? '<br>Sceau : ' + E(String(inv.seal).slice(0, 24)) + '…' : '') + '</div>'
    + '</div></div>';
}
function sendInvoiceEmail(toEmail, inv) {
  return new Promise(function (resolve) {
    if (!MAIL_KEY) return resolve({ ok: false, code: 'NO_KEY', error: 'Service email non configuré (BREVO_API_KEY manquante dans Coolify).' });
    if (!MAIL_FROM) return resolve({ ok: false, code: 'NO_FROM', error: 'Expediteur non configuré (COMPTOIR_MAIL_FROM manquant dans Coolify).' });
    var https = require('https');
    var payload = JSON.stringify({ sender: { name: MAIL_FROM_NAME, email: MAIL_FROM }, to: [{ email: toEmail }], subject: 'Votre facture KINGSTON ' + (inv.num || ''), htmlContent: invoiceEmailHtml(inv) });
    var rq = https.request({ hostname: 'api.brevo.com', path: '/v3/smtp/email', method: 'POST', headers: { 'api-key': MAIL_KEY, 'content-type': 'application/json', 'accept': 'application/json', 'content-length': Buffer.byteLength(payload) } }, function (r) {
      var d = ''; r.on('data', function(c){ d += c; }); r.on('end', function () { if (r.statusCode >= 200 && r.statusCode < 300) resolve({ ok: true }); else { var msg = ''; try { msg = JSON.parse(d).message || d; } catch (e) { msg = d; } resolve({ ok: false, code: 'PROVIDER', status: r.statusCode, error: 'Brevo: ' + String(msg).slice(0, 160) }); } });
    });
    rq.on('error', function (e) { resolve({ ok: false, code: 'NET', error: 'Erreur reseau email: ' + e.message }); });
    rq.write(payload); rq.end();
  });
}

/* ---- Reinitialisation de mot de passe par e-mail (reutilise Brevo) ---- */
function maskEmail(e){ e=String(e||''); var at=e.indexOf('@'); if(at<1) return '***'; var u=e.slice(0,at), d=e.slice(at+1); var mu=(u.length<=2)?(u[0]+'*'):(u.slice(0,2)+'***'); var dot=d.lastIndexOf('.'); var md=(dot>0)?(d[0]+'***'+d.slice(dot)):(d[0]+'***'); return mu+'@'+md; }
function resolveAccountByIdent(ident){
  ident = String(ident || '').trim().toLowerCase(); if (!ident) return null;
  if (ident === 'admin') return { uname: 'admin', email: adminEmail };
  if (boutiques[ident]) return { uname: ident, email: boutiques[ident].email || '' };
  if (franchisees[ident]) return { uname: ident, email: franchisees[ident].email || '', kind: 'franchise' };
  if (sellers[ident]) return { uname: ident, email: sellers[ident].email || '', kind: 'vendeur' };
  for (const id of boutiqueIds()) { const b = boutiques[id]; if (b.email && String(b.email).toLowerCase() === ident) return { uname: id, email: b.email }; }
  for (const k of Object.keys(franchisees)) { const f = franchisees[k]; if (f.email && String(f.email).toLowerCase() === ident) return { uname: k, email: f.email, kind: 'franchise' }; }
  for (const k of Object.keys(sellers)) { const s2 = sellers[k]; if (s2.email && String(s2.email).toLowerCase() === ident) return { uname: k, email: s2.email, kind: 'vendeur' }; }
  if (adminEmail && adminEmail.toLowerCase() === ident) return { uname: 'admin', email: adminEmail };
  return null;
}
function sendMail(toEmail, subject, htmlContent) {
  return new Promise(function (resolve) {
    if (!MAIL_KEY) return resolve({ ok: false, code: 'NO_KEY', error: 'Service email non configuré (BREVO_API_KEY manquante dans Coolify).' });
    if (!MAIL_FROM) return resolve({ ok: false, code: 'NO_FROM', error: 'Expediteur non configuré (COMPTOIR_MAIL_FROM manquant dans Coolify).' });
    var https = require('https');
    var payload = JSON.stringify({ sender: { name: MAIL_FROM_NAME, email: MAIL_FROM }, to: [{ email: toEmail }], subject: subject, htmlContent: htmlContent });
    var rq = https.request({ hostname: 'api.brevo.com', path: '/v3/smtp/email', method: 'POST', headers: { 'api-key': MAIL_KEY, 'content-type': 'application/json', 'accept': 'application/json', 'content-length': Buffer.byteLength(payload) } }, function (r) {
      var d = ''; r.on('data', function (c) { d += c; }); r.on('end', function () { if (r.statusCode >= 200 && r.statusCode < 300) resolve({ ok: true }); else { var msg = ''; try { msg = JSON.parse(d).message || d; } catch (e) { msg = d; } resolve({ ok: false, code: 'PROVIDER', status: r.statusCode, error: 'Brevo: ' + String(msg).slice(0, 160) }); } });
    });
    rq.on('error', function (e) { resolve({ ok: false, code: 'NET', error: 'Erreur reseau email: ' + e.message }); });
    rq.write(payload); rq.end();
  });
}
function resetEmailHtml(code, who) {
  var E = function (x) { return String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;'); };
  return '<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;color:#1a1a1a">'
    + '<div style="background:#161310;color:#e6c884;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-size:22px;font-weight:800;letter-spacing:.12em">KINGSTON</div><div style="color:#cdbf9f;font-size:12px;margin-top:2px">KINGTOOLS · Comptoir</div></div>'
    + '<div style="border:1px solid #ece7df;border-top:none;border-radius:0 0 14px 14px;padding:22px 24px">'
    + '<p style="margin:0 0 12px;font-size:15px">Bonjour,</p>'
    + '<p style="margin:0 0 8px;color:#555;font-size:14px">Voici le code pour réinitialiser le mot de passe de votre accès KINGTOOLS (' + E(who) + ') :</p>'
    + '<div style="text-align:center;margin:18px 0"><span style="display:inline-block;background:#f6f1e7;border:1px solid #e6c884;border-radius:12px;padding:14px 22px;font-size:30px;font-weight:800;letter-spacing:10px;color:#161310">' + E(code) + '</span></div>'
    + '<p style="margin:0 0 4px;color:#777;font-size:12.5px">Ce code est valable 15 minutes. Saisissez-le dans KINGTOOLS puis choisissez votre nouveau mot de passe.</p>'
    + '<p style="margin:8px 0 0;color:#999;font-size:12px">Si vous n\'êtes pas à l\'origine de cette demande, ignorez cet e-mail : votre mot de passe reste inchangé.</p>'
    + '</div></div>';
}
function royaltiesRateFor(boutiqueId){ var r=royaltiesRates[boutiqueId]; return (typeof r==='number')?r:6; }
function royaltiesRec(ym, boutiqueId){ var m=royaltiesStatus[ym]||{}; return m[boutiqueId]||{status:'a_payer',declaredAt:null,validatedAt:null}; }
// Ajustement EXCEPTIONNEL du montant du mois (admin, motif obligatoire, trace dans le JET) : { ht, auto, motif, by, at }.
function royaltiesOverride(ym, boutiqueId){ var r=royaltiesRec(ym, boutiqueId); return (r.override && typeof r.override.ht==='number') ? r.override : null; }
// Montant HT de la redevance d'un mois. Priorite : facture deja emise (figee) > ajustement manuel > calcul CA HT x taux.
function royaltiesAmount(ym, boutiqueId, precomputedCaHT){
  var caHT=precomputedCaHT===undefined?royaltiesCaHT(boutiqueId, ym):precomputedCaHT, rate=royaltiesRateFor(boutiqueId);
  var auto=Math.round(caHT*rate)/100;
  var inv=royActiveInvoice(boutiqueId, ym);
  var ov=royaltiesOverride(ym, boutiqueId);
  var ht = inv ? inv.ht : (ov ? ov.ht : auto);
  return { caHT:caHT, rate:rate, auto:auto, ht:Math.round(ht*100)/100, override: ov ? { ht:ov.ht, auto:(typeof ov.auto==='number'?ov.auto:auto), motif:ov.motif||'', by:ov.by||'', at:ov.at||null } : null, invoice: inv ? { num:inv.num, ht:inv.ht, status:inv.status } : null };
}
function royaltiesSetStatus(ym, boutiqueId, patch){ if(!royaltiesStatus[ym]) royaltiesStatus[ym]={}; var cur=royaltiesStatus[ym][boutiqueId]||{status:'a_payer',declaredAt:null,validatedAt:null}; royaltiesStatus[ym][boutiqueId]=Object.assign({},cur,patch); persist(); }
// Mois d'une facture en HEURE DE PARIS (le serveur tourne en UTC : sans ca, les ventes de debut de
// nuit glissaient sur le mauvais mois en bordure de mois).
function parisYM(dateStr){return ktParisDay(dateStr).slice(0,7);}
// HT d'une facture : la ventilation TVA enregistree si presente ; sinon recalcul ligne par ligne avec le
// taux de CHAQUE ligne (remise repartie au prorata) ; en dernier recours division par 1,2.
function invoiceHT(inv){
  var totalG = Number(inv.total) || 0;
  var estAvoir = !!(inv.avoirDe || totalG < 0);
  // VENTES : la ventilation TVA enregistree fait foi. AVOIRS : on recalcule TOUJOURS par les lignes au
  // prorata du total net — les avoirs historiques emis sur des ventes remisees portent un totalHT
  // survalue (bug corrige a l'emission) ; pour un avoir sain le recalcul donne exactement le meme HT.
  // On ne touche PAS aux factures scellees : c'est uniquement la lecture qui corrige.
  if (!estAvoir && inv.tva && typeof inv.tva.totalHT === 'number') return inv.tva.totalHT;
  var total = Number(inv.total) || 0;
  if (Array.isArray(inv.lines) && inv.lines.length) {
    var brut = 0, ht = 0, okL = true;
    inv.lines.forEach(function(l){
      var p = Number(l.prix != null ? l.prix : l.price);
      if (!isFinite(p)) { okL = false; return; }
      brut += p; ht += p / (1 + (typeof l.vat === 'number' ? l.vat : 0.2));
    });
    if (okL && brut !== 0) return ht * (total / brut);
  }
  return total / 1.2;
}
// CA HT NET du mois d'une boutique : ventes MOINS avoirs (un remboursement reduit le CA du mois ou
// l'avoir est emis — avant, l'avoir etait ignore et la vente remboursee gonflait les royalties).
function royaltiesCaHT(boutiqueId, ym){
  var sum = 0;
  invoices.forEach(function(inv){
    if (inv.boutiqueId !== boutiqueId) return;
    if (parisYM(inv.date) !== ym) return;
    sum += invoiceHT(inv);
  });
  return Math.round(sum * 100) / 100;
}

/* ------------------ KT_OFFICIELLE : boutiques officielles Kingston (paiement en fin de mois) ------------------
 * Une boutique marquee « officielle » appartient au reseau (salaries) : elle commande son reassort SANS payer a la
 * commande. La commande est validee tout de suite (preparation, etiquette, facture kingbase comme une commande
 * payee) et rejoint le RELEVE DE FIN DE MOIS de la boutique (stocks pris), regle en une fois. Les redevances restent a part.
 * Rien ne change pour les franchises. */
const KT_DEFERRED_WOO_STATUS = process.env.COMPTOIR_DEFERRED_WOO_STATUS || 'processing';
const KT_DEFERRED_LABEL = 'Paiement fin de mois (boutique Kingston)';
function ktOfficielle(bId){ return !!(bId && boutiques[bId] && boutiques[bId].officielle); }
function ktDeferredValidate(o, user){
  if (!o || o.status !== 'attente') return;
  o.deferredPay = true; o.deferredYm = parisYM(new Date(o.ts).toISOString());
  o.status = 'envoyee'; o.validatedAt = Date.now(); o.payUrl = null; o.shippingError = '';
  ktFranchiseLots(o);
}
// Cote kingbase : la commande Woo sort de « en attente de paiement » pour suivre le circuit normal (etiquette, facture).
// Non bloquant : en cas d'echec la commande reste valide dans Kingtools et la synchro est retentee.
async function ktDeferredWoo(o){
  if (!o || !o.deferredPay || o.wooPaid || !o.wooOrderId) return false;
  o.wooStatusAt = Date.now();
  if (!proPushConfigured()) { o.deferredWooError = 'Connexion kingbase non configurée'; return false; }
  try {
    var up = await royWc('PUT', '/orders/' + Number(o.wooOrderId), { status: KT_DEFERRED_WOO_STATUS, payment_method: 'kt_fin_de_mois', payment_method_title: KT_DEFERRED_LABEL, meta_data: [{ key: '_kt_paiement_fin_de_mois', value: o.deferredYm || '' }] });
    o.wooStatus = (up && up.status) || KT_DEFERRED_WOO_STATUS; o.wooPaid = true; o.deferredWooError = '';
    var ids = []; (o.items || []).forEach(function(it){ if (proStock[it.productId] != null && ids.indexOf(it.productId) < 0) ids.push(it.productId); });
    if (ids.length) schedulePushProStock(ids);   // Woo decremente aussi de son cote : on realigne les quantites de reference
    return true;
  } catch (e) { o.deferredWooError = String((e && e.message) || e).slice(0, 200); return false; }
}
function ktDeferredPaidRec(bId, ym){ var b = boutiques[bId] || {}; return (b.deferredPaid && b.deferredPaid[ym]) || null; }
// Releve d'un mois pour une boutique officielle : commandes de reassort a paiement differe (stocks uniquement).
function ktDeferredStatement(bId, ym){
  var b = boutiques[bId] || {}, r2 = function(n){ return Math.round((Number(n) || 0) * 100) / 100; };
  var list = supplyOrders.filter(function(o){ return o.boutiqueId === bId && o.deferredPay && o.status !== 'annulee' && (o.deferredYm || parisYM(new Date(o.ts).toISOString())) === ym; }).sort(function(a, c){ return a.id - c.id; });
  var orders = list.map(function(o){
    var q = o.shippingQuote || {}, ttc = r2(o.total), ht = (typeof q.totalHT === 'number') ? r2(q.totalHT) : null;
    return { id: o.id, numero: o.numero, date: new Date(o.ts).toISOString(), status: o.status, by: o.by || '', ht: ht, tva: (typeof q.tax === 'number') ? r2(q.tax) : null, ttc: ttc,
      port: r2((Number(q.shipping) || 0) + (Number(q.insurance) || 0)), mode: o.shipChoice || '', wooOrderId: o.wooOrderId || null, wooSynced: !!o.wooPaid, wooError: o.deferredWooError || o.wooError || '',
      items: (o.items || []).map(function(it){ return { name: it.name, qty: it.qty, unit: it.unit, unitPrice: it.unitPrice, lineTotal: it.lineTotal }; }) };
  });
  var stockTtc = r2(orders.reduce(function(a, x){ return a + x.ttc; }, 0));
  var stockHt = orders.every(function(x){ return x.ht != null; }) ? r2(orders.reduce(function(a, x){ return a + x.ht; }, 0)) : null;
  // Les redevances restent a part (onglet Royalties) : le releve ne porte que les stocks.
  var paid = ktDeferredPaidRec(bId, ym);
  return { boutiqueId: bId, label: b.label || bId, ym: ym, mois: royMonthLabel(ym), orders: orders, stock: { count: orders.length, ht: stockHt, ttc: stockTtc, paid: paid }, totalTtc: stockTtc, resteTtc: paid ? Math.max(0, r2(stockTtc - (Number(paid.ttc) || 0))) : stockTtc, closed: ym < royCurrentYm() };
}

/* ------------------ Factures de royalties : scellement + acces ------------------ */
// Corps scelle d'une facture de redevance : tout ce qui est IMMUABLE apres emission.
// (status / regleeAt / avoirNum sont des metadonnees de suivi, hors empreinte — comme 'source' des tickets.)
function royBody(f){ var a=[f.seq, f.num, f.type, f.boutiqueId, f.ym, f.baseAuto, f.baseRetenue, f.motif, f.rate, f.ht, f.tva, f.ttc, f.date, f.echeance, f.seller, f.buyer, f.avoirDe || null, f.prevHash]; if (f.htAuto != null) a.push(f.htAuto); /* redevance calculee (ajoutee apres coup : absente des premieres factures, d'ou le test de presence) */ return JSON.stringify(a); }
function royMonthLabel(ym){ var MO=['janvier','février','mars','avril','mai','juin','juillet','août','septembre','octobre','novembre','décembre']; var p=String(ym||'').split('-'); return (MO[(+p[1]||1)-1]||'')+' '+(p[0]||''); }
// Identite du FRANCHISEUR requise pour facturer (emetteur legal, mentions obligatoires B2B + Factur-X) : ce qui manque.
function royEntrepriseManque(){ var m=[]; if(!(entreprise.denomination||'').trim()) m.push('dénomination'); if(!(entreprise.siret||'').replace(/\D/g,'')) m.push('SIRET'); if(!(entreprise.tva||'').trim()) m.push('n° de TVA'); return m; }
function royEntrepriseMsg(m){ return 'Il manque, pour TON entreprise (le franchiseur, émetteur de la facture — pas le franchisé) : ' + m.join(', ') + '. Renseigne-le dans Réglages → Identité de l\'entreprise, puis reviens ici.'; }
// Identite du FRANCHISEUR (emetteur) figee a l'emission — celle des Reglages « Identite de l'entreprise ».
function roySellerSnapshot(){ return { name: entreprise.denomination||'', siren:(entreprise.siret||'').replace(/\D/g,'').slice(0,9), siret: entreprise.siret||'', vat: entreprise.tva||'', address: entreprise.adresse||'', zip: entreprise.codePostal||'', city: entreprise.ville||'', country:'FR', telephone: entreprise.telephone||'' }; }
// Identite du FRANCHISE (destinataire) figee a l'emission — l'identite legale de la boutique.
function royBuyerSnapshot(bId){ var b=boutiques[bId]||{}; var s=b.seller||{}; return { name: s.name||b.label||bId, siren:(s.siren||'').replace(/\D/g,'').slice(0,9), vat: s.vat||'', address: s.address||'', zip: s.zip||'', city: s.city||'', country: s.country||'FR', label: b.label||bId, email: b.email||'' }; }
// Boutiques visibles : admin -> toutes (null) ; franchise -> ses boutiques ; compte boutique/vendeur -> la sienne.
function royAllowedBoutiques(user){ if (user.role==='admin') return null; if (Array.isArray(user.boutiques)&&user.boutiques.length) return user.boutiques.map(String); return user.boutiqueId?[String(user.boutiqueId)]:[]; }
function royCanSee(user, rec){ var al=royAllowedBoutiques(user); return al===null || al.indexOf(rec.boutiqueId)>=0; }
function royPublicView(rec){ var b=boutiques[rec.boutiqueId]||{}; return { num:rec.num, type:rec.type, boutiqueId:rec.boutiqueId, label:(rec.buyer&&rec.buyer.label)||b.label||rec.boutiqueId, ym:rec.ym, baseAuto:rec.baseAuto, baseRetenue:rec.baseRetenue, motif:rec.motif||'', rate:rec.rate, htAuto:(rec.htAuto!=null?rec.htAuto:rec.ht), ht:rec.ht, tva:rec.tva, ttc:rec.ttc, date:rec.date, echeance:rec.echeance, status:rec.status, regleeAt:rec.regleeAt||null, regleePar:rec.regleePar||null, avoirDe:rec.avoirDe||null, avoirNum:rec.avoirNum||null, annuleeAt:rec.annuleeAt||null, par:rec.par||'', auto:!!rec.auto, payMode:(rec.payMode||(royAutoApplies(rec.ym)?'en_ligne':'virement')), pay:royPayView(rec), payError:(rec.payError&&rec.payError.error)||'', overdue:!!(rec.type==='facture'&&rec.status==='emise'&&royAutoApplies(rec.ym)&&!royPaid(rec)&&Date.now()>Date.parse(rec.echeance)), noBlock:!!(rec.type==='facture'&&royaltiesRec(rec.ym,rec.boutiqueId).noBlock) }; }
function royActiveInvoice(bId, ym){ return royaltyInvoices.find(function(r){ return r.type==='facture' && r.boutiqueId===bId && r.ym===ym && r.status!=='annulee'; }); }
function royCreate(fields, meta){ var body=royBody(fields); var hash=sha256(body); var rec=Object.assign({}, fields, { hash:hash, seal:sealInvoice(body,hash) }, meta||{}); royaltyInvoices.push(rec); royLastHash=hash; return rec; }
function royVerifyChain(){ var prev='GENESIS'; for (var i=0;i<royaltyInvoices.length;i++){ var r=royaltyInvoices[i]; if (r.prevHash!==prev) return false; if (sha256(royBody(r))!==r.hash) return false; prev=r.hash; } return prev===royLastHash; }

/* ================= REDEVANCES AUTOMATIQUES : facture le 1er · paiement en ligne kingbase.fr · blocage du réassort ================= */
// Regle du reseau (decision Lenny, 11/09/2026) :
//  - le 1er du mois a 6 h (heure de Paris), la facture ROY du mois precedent est emise automatiquement pour chaque boutique ;
//  - elle se paie EN LIGNE sur kingbase.fr (Base Camp), exactement comme un reassort : KINGTOOLS cree une commande WooCommerce
//    « en attente de paiement » (API REST, cles COMPTOIR_PRO_WC_KEY / _SECRET deja utilisees pour le stock) et detecte le paiement ;
//  - echeance : le 7 du mois suivant a 23:59 (Paris). Non payee a l'echeance -> Réassort pro BLOQUE pour la boutique,
//    debloque tout seul des que le paiement est detecte ;
//  - la facture ROY reste la seule piece comptable (le plugin kingbase n'emet pas de 2e facture sur ces commandes).
// Rien n'est rejoue sur les mois anterieurs a royAuto.startYm (aout 2026 et avant : ancien fonctionnement).
function royMoneyFr(n){ return (Math.round((Number(n)||0)*100)/100).toLocaleString('fr-FR',{minimumFractionDigits:2,maximumFractionDigits:2}) + ' €'; }
function royDateFr(iso){ try { return new Date(iso).toLocaleDateString('fr-FR',{ timeZone:'Europe/Paris', day:'2-digit', month:'2-digit', year:'numeric' }); } catch (e) { return String(iso||'').slice(0,10); } }
function royDateLongFr(iso){ try { return new Date(iso).toLocaleDateString('fr-FR',{ timeZone:'Europe/Paris', day:'numeric', month:'long', year:'numeric' }); } catch (e) { return String(iso||'').slice(0,10); } }
// Date/heure de Paris d'un instant (le serveur tourne en UTC).
const ktParisPartsFormatter=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Paris',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function parisParts(ms){
  var f = ktParisPartsFormatter;
  var o = {}; f.formatToParts(new Date(ms)).forEach(function(p){ o[p.type] = p.value; });
  var y = +o.year, m = +o.month, d = +o.day, h = (+o.hour) % 24, mi = +o.minute;
  return { y:y, m:m, d:d, h:h, mi:mi, ym: y + '-' + ('0'+m).slice(-2) };
}
// Instant UTC correspondant a une heure LOCALE de Paris (gere l'heure d'ete / d'hiver).
function parisToUtcMs(y, m, d, h, mi){
  var target = Date.UTC(y, m-1, d, h, mi), guess = target - 3600*1000;
  for (var i = 0; i < 4; i++){ var p = parisParts(guess); var diff = Date.UTC(p.y, p.m-1, p.d, p.h, p.mi) - target; if (!diff) break; guess -= diff; }
  return guess;
}
function royYmShift(ym, k){ var y = +String(ym).slice(0,4), m = +String(ym).slice(5,7) - 1 + k; var d = new Date(Date.UTC(y, m, 1)); return d.getUTCFullYear() + '-' + ('0'+(d.getUTCMonth()+1)).slice(-2); }
function royAutoApplies(ym){ return !!(royAuto.enabled && /^\d{4}-\d{2}$/.test(String(ym||'')) && ym >= royAuto.startYm); }
// Echeance reglementaire d'un mois : le dueDay du mois suivant a 23:59:59 (Paris).
function royDueMs(ym){ var n = royYmShift(ym, 1); return parisToUtcMs(+n.slice(0,4), +n.slice(5,7), royAuto.dueDay, 23, 59) + 59*1000; }
// Echeance a inscrire sur une facture emise maintenant : regle du 7 ; si la facture sort tard (correction par avoir,
// emission manuelle en retard), le franchise garde ROY_GRACE_DAYS jours pour payer (jusqu'a 23:59 ce jour-la).
const ROY_GRACE_DAYS = 3;
function royEcheanceFor(ym, issuedMs){
  if (!royAutoApplies(ym)) return new Date(issuedMs + 30*24*3600*1000).toISOString();   // ancien regime : 30 jours
  var due = royDueMs(ym);
  var g = parisParts(issuedMs + ROY_GRACE_DAYS*24*3600*1000);
  var grace = parisToUtcMs(g.y, g.m, g.d, 23, 59) + 59*1000;
  return new Date(Math.max(due, grace)).toISOString();
}
// Reglee ? facture marquee reglee, ou mois valide (a la main, ou par le paiement en ligne DE CETTE facture).
function royPaid(inv){
  if (!inv) return false;
  if (inv.status === 'reglee') return true;
  var rec = royaltiesRec(inv.ym, inv.boutiqueId);
  if (rec.status !== 'valide') return false;
  return !(rec.paidOnline && rec.paidOnline.num && rec.paidOnline.num !== inv.num);
}
// Premiere facture de redevance EN RETARD (regime automatique) qui bloque le reassort d'une boutique, sinon null.
function royOverdue(bId, nowMs){
  if (!royAuto.enabled || !royAuto.block || !bId) return null;
  if (ktOfficielle(bId)) return null;   // KT_OFFICIELLE : boutique Kingston, reglement en fin de mois -> jamais bloquee
  nowMs = nowMs || Date.now();
  var best = null;
  royaltyInvoices.forEach(function(r){
    if (r.type !== 'facture' || r.boutiqueId !== bId || r.status !== 'emise' || !royAutoApplies(r.ym)) return;
    if (royPaid(r)) return;
    if (royaltiesRec(r.ym, bId).noBlock) return;
    if (!(nowMs > Date.parse(r.echeance))) return;
    if (!best || r.ym < best.ym) best = r;
  });
  return best;
}
function royPayView(inv){
  var p = inv && inv.pay;
  if (!p) return null;
  return { state: p.state, url: p.state === 'pending' ? (p.url || '') : '', orderId: p.orderId || null, total: p.total, createdAt: p.createdAt || null, paidAt: p.paidAt || null, method: p.method || '', error: p.error || '' };
}
function royLog(type, inv, msg){
  royAutoLog.push({ at: new Date().toISOString(), type: type, num: inv ? inv.num : null, boutiqueId: inv ? inv.boutiqueId : null, ym: inv ? inv.ym : null, msg: String(msg || '').slice(0, 300) });
  if (royAutoLog.length > 300) royAutoLog.splice(0, royAutoLog.length - 300);
  persist();
}
function royAutoPublic(){
  var now = Date.now(), P = parisParts(now);
  var nextYm = P.ym;                                   // le mois en cours sera facture le 1er du mois suivant
  var n = royYmShift(P.ym, 1);
  var nextRun = parisToUtcMs(+n.slice(0,4), +n.slice(5,7), royAuto.invoiceDay, royAuto.invoiceHour, 0);
  var prevYm = royYmShift(P.ym, -1);
  var thisRun = parisToUtcMs(P.y, P.m, royAuto.invoiceDay, royAuto.invoiceHour, 0);
  if (now < thisRun && royAutoApplies(prevYm)) { nextYm = prevYm; nextRun = thisRun; }
  if (nextYm < royAuto.startYm) { nextYm = royAuto.startYm; var s = royYmShift(royAuto.startYm, 1); nextRun = parisToUtcMs(+s.slice(0,4), +s.slice(5,7), royAuto.invoiceDay, royAuto.invoiceHour, 0); }
  return { enabled: !!royAuto.enabled, block: !!royAuto.block, startYm: royAuto.startYm, invoiceDay: royAuto.invoiceDay, invoiceHour: royAuto.invoiceHour, dueDay: royAuto.dueDay, remindDay: royAuto.remindDay,
    payConfigured: proPushConfigured(), site: PRO_WP_URL, nextYm: nextYm, nextRunAt: new Date(nextRun).toISOString(), nextDueAt: new Date(royDueMs(nextYm)).toISOString(),
    lastTickAt: royAuto.lastTickAt || null, updatedAt: royAuto.updatedAt || null, updatedBy: royAuto.updatedBy || '' };
}

// ---- WooCommerce kingbase.fr (API REST v3) ----
function royWcAuth(){ return 'Basic ' + Buffer.from(PRO_WC_KEY + ':' + PRO_WC_SECRET).toString('base64'); }
async function royWc(method, p, body){
  var r = await wooFetch(PRO_WP_URL + '/wp-json/wc/v3' + p, { method: method, headers: { 'Authorization': royWcAuth(), 'content-type': 'application/json', 'accept': 'application/json' }, body: body ? JSON.stringify(body) : undefined }, 15000);
  var t = await r.text(), j = null; try { j = JSON.parse(t); } catch (e) {}
  if (!r.ok) { var err = new Error('kingbase HTTP ' + r.status + ' — ' + String((j && j.message) || t).replace(/\s+/g, ' ').slice(0, 160)); err.status = r.status; throw err; }
  return j;
}
// Existing Kingbase invoice, served only to the owning franchise or network admin.
// KT_INVOICE_LOT_PRIVACY_20261016
function ktCustomerLotText(it){return (it.warehouseLots||[]).map(p=>(p.kingstonCode||p.franchiseCode||'En attribution')+' ('+p.qty+' '+it.unit+')').join(', ');}
function ktSupplyPublicItems(items){return (items||[]).map(it=>({productId:it.productId,name:it.name,unit:it.unit,qty:it.qty,unitPrice:it.unitPrice,lineTotal:it.lineTotal,lot:ktCustomerLotText(it)}));}
function ktInvoiceHasSupplierOrigin(remote,order){
 const text=JSON.stringify({line_items:remote.line_items||[],meta_data:remote.meta_data||[],customer_note:remote.customer_note||''}).toLowerCase();
 const secrets=(order.items||[]).flatMap(it=>(it.warehouseLots||[]).flatMap(p=>[p.supplierCode,p.code,p.supplier])).filter(x=>typeof x==='string'&&x.trim()&&!((order.items||[]).some(it=>(it.warehouseLots||[]).some(p=>p.kingstonCode===x||p.franchiseCode===x))));
 return secrets.some(x=>text.includes(x.toLowerCase()));
}
async function ktProInvoice(order,user){
 if(!user||!(user.role==='admin'||(user.role==='manager'&&user.boutiqueId&&user.boutiqueId===order.boutiqueId)))whFail('Cette facture appartient à une autre boutique.',403);
 if(!Number.isSafeInteger(Number(order.wooOrderId))||Number(order.wooOrderId)<=0)whFail('Facture Kingbase pas encore disponible.',409);
 if(order.status==='attente'||order.status==='annulee')whFail('La facture sera disponible après confirmation du paiement.',409);
 if(!PRO_WC_KEY||!PRO_WC_SECRET)whFail('Connexion aux factures Kingbase indisponible. Contactez Kingston.',503);
 const remote=await royWc('GET','/orders/'+Number(order.wooOrderId));
 if(ktInvoiceHasSupplierOrigin(remote,order))whFail('Cette facture Kingbase contient encore une référence fournisseur interne. Basecamp doit corriger les lots sur Kingbase et régénérer le PDF avant sa diffusion.',409);
 if(Number(remote.id)!==Number(order.wooOrderId))whFail('La facture ne correspond pas à cette commande.',502);
 if(!remote.date_paid&&!remote.date_paid_gmt&&!['processing','completed'].includes(remote.status))whFail('Le paiement doit être confirmé sur Kingbase avant de télécharger la facture.',409);
 const response=await wooFetch(PRO_WP_URL+'/wp-json/wc-kingston/v1/orders/'+Number(order.wooOrderId)+'/invoice',{method:'GET',headers:{Authorization:royWcAuth(),Accept:'application/json'},redirect:'error'},30000);
 if(!response.ok)whFail('Facture indisponible sur Kingbase. Réessaie ou contacte Kingston.',502);
 const data=await response.json();
 if(Number(data.order)!==Number(order.wooOrderId)||typeof data.base64!=='string'||data.base64.length>28000000)whFail('Réponse de facture invalide.',502);
 const pdf=Buffer.from(data.base64,'base64');
 if(pdf.length<5||pdf.subarray(0,5).toString()!=='%PDF-')whFail('Kingbase n’a pas fourni un PDF valide.',502);
 return {pdf,filename:'Facture-'+String(order.numero||('PRO-'+order.id)).replace(/[^a-zA-Z0-9_-]/g,'')+'.pdf'};
}
const royPayBusy = {};
// Adresse de facturation d'une redevance, telle qu'elle DOIT partir sur kingbase.fr : fiche boutique a jour d'abord,
// instantane de la facture ensuite. Sert a detecter qu'une commande ouverte est devenue obsolete.
function royBillingFor(inv){
  var b = boutiques[inv.boutiqueId] || {}, buyer = inv.buyer || {}, sl = sellerFor(inv.boutiqueId) || {};
  var pick = function(){ for (var i = 0; i < arguments.length; i++) { var v = String(arguments[i] == null ? '' : arguments[i]).trim(); if (v) return v; } return ''; };
  return {
    company: pick(sl.name, buyer.name, b.label, inv.boutiqueId).slice(0, 100),
    address_1: pick(sl.address, buyer.address).slice(0, 50),
    postcode: pick(sl.zip, buyer.zip).replace(/\s+/g, '').slice(0, 10),
    city: pick(sl.city, buyer.city).slice(0, 50),
    country: pick(sl.country, buyer.country, 'FR').toUpperCase().slice(0, 2),
  };
}
// Balayage : aucune commande de paiement obsolete ne doit rester ouverte sur kingbase.fr.
// Un franchise peut rouvrir un vieux lien (e-mail, onglet, « Mes commandes » sur kingbase) : si cette commande
// date d'avant le format courant ou d'avant une correction de sa fiche, Monetico la refuse. On la remplace ici,
// sans attendre qu'il reclique dans KINGTOOLS.
let roySweepAt = 0;
async function roySweepPayOrders(){
  if (!proPushConfigured()) return { skipped: 'NO_CREDS' };
  roySweepAt = Date.now();
  var done = 0, errs = 0;
  var list = royaltyInvoices.filter(function(r){
    return r.type === 'facture' && r.status === 'emise' && !royPaid(r) && r.pay && r.pay.state === 'pending' && r.pay.orderId
      && (r.pay.v !== ROY_ORDER_V || (r.pay.sig && r.pay.sig !== roySig(royBillingFor(r))));
  });
  for (var i = 0; i < list.length; i++) {
    try { var out = await royEnsurePayOrder(list[i], { maxAgeMs: 60000 }); if (out && out.ok) done++; else if (out && out.code !== 'PAID') errs++; }
    catch (e) { errs++; }
  }
  if (done || errs) console.log('Redevances : ' + done + ' lien(s) de paiement régénéré(s), ' + errs + ' en échec.');
  return { checked: list.length, done: done, errs: errs };
}
function roySig(bl){ bl = bl || {}; return [bl.company, bl.address_1, bl.postcode, bl.city, bl.country].map(function(x){ return String(x||'').trim().toLowerCase(); }).join('|'); }

// Version du format des commandes de redevance sur kingbase.fr (2 = ligne produit + client + facturation complète, compatible Monetico).
const ROY_ORDER_V = 2;
// Produit virtuel masqué « Redevance de franchise » (SKU KT-REDEVANCE) : créé une fois sur kingbase.fr, puis mis en cache.
let royProductId = 0;
async function royWooRoyaltyProductId(){
  if (royProductId) return royProductId;
  var list = await royWc('GET', '/products?sku=KT-REDEVANCE&status=any');
  var p = Array.isArray(list) && list[0];
  if (!p) p = await royWc('POST', '/products', { name: 'Redevance de franchise', type: 'simple', status: 'publish', catalog_visibility: 'hidden', virtual: true, sku: 'KT-REDEVANCE', regular_price: '0', tax_status: 'none', manage_stock: false, reviews_allowed: false, short_description: 'Paiement des redevances de franchise KINGSTON (généré par KINGTOOLS).' });
  else if (p.status !== 'publish' || p.tax_status !== 'none' || !p.virtual) { try { await royWc('PUT', '/products/' + p.id, { status: 'publish', tax_status: 'none', virtual: true, catalog_visibility: 'hidden' }); } catch (e) {} }
  if (!p || !p.id) throw new Error('produit « Redevance de franchise » introuvable sur kingbase.fr');
  royProductId = p.id; return royProductId;
}
// Compte client kingbase.fr du franchisé (même e-mail) : la commande lui est rattachée et reprend son adresse de facturation.
async function royWooCustomer(email){
  try { var list = await royWc('GET', '/customers?role=all&email=' + encodeURIComponent(email)); return (Array.isArray(list) && list[0]) || null; }
  catch (e) { return null; }
}
// Cree (ou reprend) la commande de paiement kingbase.fr d'une facture de redevance -> lien de paiement.
async function royEnsurePayOrder(inv, opts){
  opts = opts || {};
  if (!inv || inv.type !== 'facture' || inv.status !== 'emise') return { ok: false, code: 'NOT_PAYABLE', error: 'Cette facture n\'est pas à régler (déjà réglée ou annulée par avoir).' };
  if (royPaid(inv)) return { ok: false, code: 'PAID', error: 'Cette redevance est déjà réglée.' };
  if (!proPushConfigured()) return { ok: false, code: 'NO_CREDS', error: 'Paiement en ligne indisponible : les clés WooCommerce de kingbase.fr ne sont pas configurées sur le serveur.' };
  if (inv.pay && inv.pay.orderId && inv.pay.state === 'pending') {
    await royRefreshPayment(inv, { maxAgeMs: opts.maxAgeMs != null ? opts.maxAgeMs : 15000 });
    if (royPaid(inv)) return { ok: false, code: 'PAID', error: 'Cette redevance vient d\'être réglée.' };
    // La commande ouverte n'est reprise que si elle est au format courant ET batie sur la fiche boutique ACTUELLE.
    var sigNow = roySig(royBillingFor(inv));
    var sigOk = !inv.pay.sig || inv.pay.sig === sigNow;
    if (inv.pay.state === 'pending' && inv.pay.url && inv.pay.v === ROY_ORDER_V && sigOk) return { ok: true, url: inv.pay.url, orderId: inv.pay.orderId };
    // Ancien format (frais sans produit) OU fiche boutique corrigée depuis : on annule et on recrée une commande conforme.
    if (inv.pay.state === 'pending' && (inv.pay.v !== ROY_ORDER_V || !sigOk)) {
      try { await royWc('PUT', '/orders/' + inv.pay.orderId, { status: 'cancelled' }); inv.pay.state = 'cancelled'; inv.pay.url = ''; royLog('pay_cancelled', inv, 'commande kingbase n° ' + inv.pay.orderId + ' annulée (' + (inv.pay.v !== ROY_ORDER_V ? 'ancien format refusé par Monetico' : 'fiche boutique mise à jour') + ') — une nouvelle commande est créée'); }
      catch (e) { if (e && e.status === 404) { inv.pay.state = 'missing'; inv.pay.url = ''; } else throw e; }
    }
  }
  if (royPayBusy[inv.num]) return { ok: false, code: 'BUSY', error: 'Préparation du paiement en cours — réessaie dans quelques secondes.' };
  royPayBusy[inv.num] = true;
  var prev = inv.pay;
  try {
    var b = boutiques[inv.boutiqueId] || {}, buyer = inv.buyer || {};
    var label = buyer.label || b.label || inv.boutiqueId;
    var email = (buyer.email && ktValidEmail(buyer.email)) ? buyer.email : ((b.email && ktValidEmail(b.email)) ? b.email : '');
    var line = 'Redevance de franchise — ' + royMonthLabel(inv.ym) + ' — ' + label + ' — facture ' + inv.num + ' (' + royMoneyFr(inv.ht) + ' HT + TVA 20 % ' + royMoneyFr(inv.tva) + ')';
    // Monetico (CIC) refuse le formulaire (« informations erronées ou incomplètes ») si la commande n'a ni produit
    // (panier vide, sous-total 0) ni adresse de facturation complète (prénom, nom, adresse, CP, ville, pays : 3-D Secure).
    // -> ligne PRODUIT « Redevance de franchise » (virtuel, masqué) + client Woo du franchisé + facturation complète.
    var ttcStr = (Math.round(inv.ttc * 100) / 100).toFixed(2);
    var cust = email ? await royWooCustomer(email) : null;
    var cb = (cust && cust.billing) || {};
    var sl = sellerFor(inv.boutiqueId) || {};
    var pick = function(){ for (var i = 0; i < arguments.length; i++) { var v = String(arguments[i] == null ? '' : arguments[i]).trim(); if (v) return v; } return ''; };
    // Identite COURANTE de la boutique (royBillingFor) : si le franchise corrige sa fiche, l'adresse suit
    // et la commande ouverte est refaite (la facture, elle, garde son instantane legal).
    var billing = Object.assign({
      first_name: pick(cb.first_name, cust && cust.first_name, 'Kingston').slice(0, 45),
      last_name: pick(cb.last_name, cust && cust.last_name, label).slice(0, 45),
    }, royBillingFor(inv));
    var phone = pick(sl.phone, cb.phone); if (phone) billing.phone = phone.slice(0, 20);
    // Sans adresse complete, Monetico refuse le formulaire : on le dit clairement AU LIEU de creer une commande impayable.
    var manque = [];
    if (!billing.address_1) manque.push('adresse');
    if (!billing.postcode) manque.push('code postal');
    if (!billing.city) manque.push('ville');
    if (manque.length) {
      var msgId = 'Complète d\'abord la fiche de ta boutique (' + manque.join(', ') + ') dans « Mon compte » : la banque refuse le paiement sans adresse complète.';
      inv.payError = { at: new Date().toISOString(), error: msgId };
      persist(); royLog('pay_error', inv, msgId);
      return { ok: false, code: 'IDENTITE', error: msgId };
    }
    var billEmail = pick(email, cb.email, cust && cust.email); if (billEmail) billing.email = billEmail;
    var productId = await royWooRoyaltyProductId();
    var body = {
      status: 'pending', set_paid: false, currency: 'EUR', billing: billing, shipping: Object.assign({}, billing, { email: undefined, phone: undefined }),
      line_items: [{ product_id: productId, name: line.slice(0, 200), quantity: 1, subtotal: ttcStr, total: ttcStr }],
      meta_data: [{ key: '_kt_royalty', value: inv.num }, { key: '_kt_royalty_ym', value: inv.ym }, { key: '_kt_royalty_boutique', value: inv.boutiqueId }, { key: '_kt_royalty_v', value: String(ROY_ORDER_V) }],
    };
    if (cust && cust.id) body.customer_id = cust.id;
    var o = await royWc('POST', '/orders', body);
    if (!o || !o.id) throw new Error('réponse inattendue de kingbase.fr');
    var total = Math.round(Number(o.total) * 100) / 100;
    var history = ((prev && prev.history) || []).concat(prev && prev.orderId ? [{ orderId: prev.orderId, state: prev.state, at: prev.createdAt }] : []).slice(-5);
    inv.pay = { v: ROY_ORDER_V, sig: roySig(royBillingFor(inv)), orderId: o.id, url: o.payment_url || '', state: 'pending', wooStatus: o.status || 'pending', total: total, createdAt: new Date().toISOString(), checkedAt: Date.now(), history: history };
    delete inv.payError;
    if (Math.abs(total - inv.ttc) >= 0.01) {
      try { await royWc('PUT', '/orders/' + o.id, { status: 'cancelled' }); } catch (e) {}
      inv.pay.state = 'error'; inv.pay.url = ''; inv.pay.error = 'Montant de la commande kingbase (' + royMoneyFr(total) + ') différent de la facture (' + royMoneyFr(inv.ttc) + ') — commande annulée.';
      persist(); royLog('pay_error', inv, inv.pay.error);
      return { ok: false, code: 'AMOUNT', error: inv.pay.error };
    }
    persist(); royLog('pay_created', inv, 'commande kingbase n° ' + o.id + ' · ' + royMoneyFr(total));
    return { ok: true, url: inv.pay.url, orderId: o.id, created: true };
  } catch (e) {
    inv.payError = { at: new Date().toISOString(), error: String((e && e.message) || e).slice(0, 300) };
    persist(); royLog('pay_error', inv, inv.payError.error);
    return { ok: false, code: 'WOO', error: 'Paiement en ligne momentanément indisponible sur kingbase.fr — réessaie dans quelques minutes.' };
  } finally { delete royPayBusy[inv.num]; }
}
// Relit l'etat de la commande de paiement sur kingbase.fr. Paiement detecte -> facture reglee + mois valide.
async function royRefreshPayment(inv, opts){
  var p = inv && inv.pay;
  if (!p || !p.orderId || p.state !== 'pending' || !proPushConfigured()) return false;
  var maxAge = (opts && opts.maxAgeMs != null) ? opts.maxAgeMs : 60000;
  if (Date.now() - (p.checkedAt || 0) < maxAge) return false;
  p.checkedAt = Date.now();
  try {
    var o = await royWc('GET', '/orders/' + p.orderId);
    p.wooStatus = o.status;
    if (o.payment_url) p.url = o.payment_url;
    if (['processing', 'completed'].indexOf(o.status) >= 0) { royMarkPaid(inv, o); return true; }
    if (['cancelled', 'refunded', 'trash'].indexOf(o.status) >= 0) {
      p.state = 'closed'; p.url = ''; royLog('pay_closed', inv, 'commande kingbase n° ' + p.orderId + ' passée « ' + o.status + ' » sur le site');
    }
    persist();
  } catch (e) {
    if (e && e.status === 404) { p.state = 'missing'; p.url = ''; persist(); royLog('pay_missing', inv, 'commande kingbase n° ' + p.orderId + ' introuvable (supprimée ?)'); }
  }
  return false;
}
function royMarkPaid(inv, o){
  var at = (o && o.date_paid_gmt) ? new Date(String(o.date_paid_gmt).replace(/Z?$/, 'Z')).toISOString() : new Date().toISOString();
  var p = inv.pay || {};
  p.state = 'paid'; p.paidAt = at; p.wooStatus = o && o.status; p.method = (o && o.payment_method_title) || ''; p.url = '';
  inv.pay = p;
  var wasCancelled = inv.status === 'annulee';
  if (inv.status === 'emise') { inv.status = 'reglee'; inv.regleeAt = at; inv.regleePar = 'Paiement en ligne kingbase.fr (commande n° ' + p.orderId + ')'; }
  royaltiesSetStatus(inv.ym, inv.boutiqueId, { status: 'valide', validatedAt: at, paidOnline: { num: inv.num, orderId: p.orderId, at: at, total: p.total } });
  logFiscalEvent('ROYALTIES_REGLEMENT', inv.boutiqueId, { numero: inv.num, statut: 'reglee', par: 'paiement en ligne kingbase.fr', commande: p.orderId, montant: p.total });
  royLog(wasCancelled ? 'paid_after_cancel' : 'paid', inv, 'commande kingbase n° ' + p.orderId + ' · ' + royMoneyFr(p.total) + (p.method ? ' · ' + p.method : ''));
  royNotifyPaid(inv, wasCancelled).catch(function(){});
  persist();
}
// Annule la commande de paiement encore ouverte d'une facture (avoir, reglement valide a la main...).
async function royCancelPayOrder(inv, reason){
  var p = inv && inv.pay;
  if (!p || !p.orderId || p.state !== 'pending' || !proPushConfigured()) return;
  try {
    var o = await royWc('GET', '/orders/' + p.orderId);
    if (['processing', 'completed'].indexOf(o.status) >= 0) { royMarkPaid(inv, o); return; }   // payee entre-temps : on le trace
    await royWc('PUT', '/orders/' + p.orderId, { status: 'cancelled' });
    p.state = 'cancelled'; p.url = ''; p.cancelReason = String(reason || '').slice(0, 200); persist();
    royLog('pay_cancelled', inv, 'commande kingbase n° ' + p.orderId + ' annulée (' + (reason || '') + ')');
  } catch (e) { p.cancelError = String((e && e.message) || e).slice(0, 200); persist(); royLog('pay_error', inv, 'annulation impossible : ' + p.cancelError); }
}
async function royRefreshBoutique(bId, maxAgeMs){
  var list = royaltyInvoices.filter(function(r){ return r.type === 'facture' && r.status === 'emise' && r.boutiqueId === bId && r.pay && r.pay.state === 'pending'; });
  for (var i = 0; i < list.length; i++) { await royRefreshPayment(list[i], { maxAgeMs: maxAgeMs }); }
}
// Borne la duree d'une operation reseau pendant une requete de l'app (la page ne doit jamais attendre kingbase).
function royWithin(promise, ms){ return Promise.race([promise, new Promise(function(r){ setTimeout(r, ms); })]).catch(function(){}); }

// ---- Emission d'une facture de redevance (manuelle ou automatique) ----
// opts : { ym, bId, base?, montant?, motif?, by, auto? } -> { status, invoice, rec } ou { status, error, code }
// Mois deja valide a la main (virement recu) au moment ou la facture sort : la facture est emise « reglee »,
// sans commande de paiement ni e-mail « a regler ».
function royMarkIssuedAsPaid(inv){
  var rec = royaltiesRec(inv.ym, inv.boutiqueId);
  inv.status = 'reglee'; inv.regleeAt = rec.validatedAt || new Date().toISOString(); inv.regleePar = 'Réception validée avant l\'émission de la facture';
  logFiscalEvent('ROYALTIES_REGLEMENT', inv.boutiqueId, { numero: inv.num, statut: 'reglee', par: 'réception déjà validée', validee: rec.validatedAt || null });
  persist();
}
// Mois de Paris en cours (AAAA-MM) : un mois ne se facture / ne se paie qu'une fois termine.
function royCurrentYm(nowMs){ return parisParts(nowMs || Date.now()).ym; }
function royTtcOf(ht){ var t = Math.round((Number(ht) || 0) * 0.20 * 100) / 100; return Math.round(((Number(ht) || 0) + t) * 100) / 100; }
// PAIEMENT DIRECT par le franchise d'un mois deja du, SANS facture (redevances d'avant le regime automatique) —
// decision Lenny 11/09/2026 : bouton « Payer ma redevance » dans son KINGTOOLS, la facture est emise au clic, pas d'e-mail.
function roySelfPayCheck(user, ym, bId){
  if (!/^\d{4}-\d{2}$/.test(ym)) return { status: 400, error: 'Mois invalide (AAAA-MM).' };
  if (!boutiques[bId]) return { status: 404, error: 'Boutique inconnue.' };
  var al = royAllowedBoutiques(user); if (al !== null && al.indexOf(bId) < 0) return { status: 403, error: 'Hors de vos boutiques.' };
  if (royActiveInvoice(bId, ym)) return { ok: true };   // facture deja emise : on reprend son lien de paiement
  if (!(ym < royCurrentYm())) return { status: 400, code: 'MOIS_EN_COURS', error: 'Le mois n\'est pas terminé : la redevance se règlera une fois le mois clos.' };
  if (royAutoApplies(ym)) return { status: 409, code: 'AUTO', error: 'La facture de ce mois est émise automatiquement le 1er à ' + royAuto.invoiceHour + ' h : le bouton de paiement apparaîtra à ce moment-là.' };
  var rec = royaltiesRec(ym, bId);
  if (rec.status === 'valide') return { status: 409, code: 'PAID', error: 'Cette redevance est déjà réglée.' };
  if (rec.status === 'declare' && user.role !== 'admin') return { status: 409, code: 'DECLARE', error: 'Tu as déclaré un virement pour ce mois : il est en attente de validation par le réseau.' };
  if (!(royaltiesAmount(ym, bId).ht > 0)) return { status: 400, code: 'ZERO', error: 'Aucune redevance à régler pour ce mois.' };
  return { ok: true };
}
// « ✅ Paiement reçu » (admin) — decision Lenny 11/09/2026 : la redevance a ete encaissee hors paiement en ligne (virement...).
//  - mois termine sans facture -> la facture ROY est emise directement « reglee » (piece comptable pour chaque paiement) ;
//  - facture ouverte -> « reglee » + lien de paiement kingbase ferme ;
//  - mois en cours -> la facture du 1er sortira deja reglee (voir royAutoTick). Aucun e-mail au franchise.
function royReceive(ym, bId, by){
  if (!/^\d{4}-\d{2}$/.test(ym)) return { status: 400, error: 'Mois invalide (AAAA-MM).' };
  if (!boutiques[bId]) return { status: 404, error: 'Boutique inconnue.' };
  var inv = royActiveInvoice(bId, ym);
  if (inv && inv.pay && inv.pay.state === 'paid') return { status: 409, code: 'PAID_ONLINE', error: 'Déjà payée en ligne (commande kingbase n° ' + inv.pay.orderId + ').' };
  var now = new Date().toISOString(), issued = null, warning = null;
  royaltiesSetStatus(ym, bId, { status: 'valide', validatedAt: now, paidOnline: null, received: { by: by, at: now } });
  if (!inv && ym < royCurrentYm() && royaltiesAmount(ym, bId).ht > 0) {
    var r = royIssueInvoice({ ym: ym, bId: bId, by: by });
    if (r.status === 201) { inv = r.rec; issued = inv.num; }
    else warning = 'Paiement enregistré, mais la facture n\'a pas pu être émise : ' + r.error;
  }
  if (inv && inv.status === 'emise') {
    inv.status = 'reglee'; inv.regleeAt = now; inv.regleePar = by + ' (paiement reçu)'; inv.regleeVia = 'recu';
    logFiscalEvent('ROYALTIES_REGLEMENT', bId, { numero: inv.num, statut: 'reglee', par: by, mode: 'paiement reçu (hors paiement en ligne)', emiseReglee: issued === inv.num });
    royCancelPayOrder(inv, 'paiement reçu, confirmé par ' + by).catch(function(){});
  }
  royLog('received', inv || { num: null, boutiqueId: bId, ym: ym }, 'confirmé par ' + by + (issued ? ' · facture ' + issued + ' émise réglée' : (inv ? ' · facture ' + inv.num + ' réglée' : (ym < royCurrentYm() ? ' · rien à facturer' : ' · la facture du 1er sortira réglée'))));
  persist();
  return { status: 200, ok: true, issued: issued, warning: warning, invoice: inv ? royPublicView(inv) : null };
}
// Annulation d'un « Paiement reçu » : retour a « a regler » (ou « virement declare » s'il y en avait un), facture repassee « emise ».
function royUnreceive(ym, bId, by){
  if (!/^\d{4}-\d{2}$/.test(ym)) return { status: 400, error: 'Mois invalide (AAAA-MM).' };
  if (!boutiques[bId]) return { status: 404, error: 'Boutique inconnue.' };
  var inv = royActiveInvoice(bId, ym);
  if (inv && inv.pay && inv.pay.state === 'paid') return { status: 409, code: 'PAID_ONLINE', error: 'Payée en ligne sur kingbase.fr : pour revenir en arrière, rembourse la commande puis émets un avoir.' };
  var rec = royaltiesRec(ym, bId);
  royaltiesSetStatus(ym, bId, { status: rec.declaredAt ? 'declare' : 'a_payer', validatedAt: null, paidOnline: null, received: null });
  if (inv && inv.status === 'reglee') {
    inv.status = 'emise'; inv.regleeAt = null; inv.regleePar = null; inv.regleeVia = null;
    logFiscalEvent('ROYALTIES_REGLEMENT', bId, { numero: inv.num, statut: 'emise', par: by, mode: 'annulation du paiement reçu' });
  }
  royLog('unreceived', inv || { num: null, boutiqueId: bId, ym: ym }, 'annulé par ' + by + (inv ? ' · facture ' + inv.num + ' repassée « émise »' : ''));
  persist();
  return { status: 200, ok: true, invoice: inv ? royPublicView(inv) : null };
}
function royIssueInvoice(opts){
  var ym = String(opts.ym || '').trim(), bId = String(opts.bId || '').trim();
  if (!/^\d{4}-\d{2}$/.test(ym)) return { status: 400, error: 'Mois invalide (AAAA-MM).' };
  if (!boutiques[bId]) return { status: 404, error: 'Boutique inconnue.' };
  var manque = royEntrepriseManque();
  if (manque.length) return { status: 400, code: 'ENTREPRISE', error: royEntrepriseMsg(manque), manque: manque };
  var exist = royActiveInvoice(bId, ym);
  if (exist) return { status: 409, code: 'EXISTS', error: 'Une facture existe déjà pour ce mois : ' + exist.num + '. Émets d\'abord un avoir pour la corriger.', num: exist.num };
  var RG2 = function(n){ return Math.round((Number(n) || 0) * 100) / 100; };
  var auto = royaltiesCaHT(bId, ym);
  var base = auto, motif = '';
  if (opts.base != null && opts.base !== '') {
    var raw = Number(opts.base);
    if (!isFinite(raw) || raw < 0) return { status: 400, error: 'Base HT invalide.' };
    base = RG2(raw);
    if (Math.abs(base - auto) >= 0.005) {
      motif = String(opts.motif || '').trim();
      if (motif.length < 3) return { status: 400, error: 'Motif obligatoire (3 caractères minimum) quand la base est ajustée à la main.' };
    }
  }
  var rate = royaltiesRateFor(bId);
  var htAuto = RG2(base * rate / 100);
  var ht = htAuto;
  var ov = royaltiesOverride(ym, bId);
  if (opts.montant != null && opts.montant !== '') {
    var mRaw = Number(opts.montant);
    if (!isFinite(mRaw) || mRaw < 0) return { status: 400, error: 'Montant HT invalide.' };
    ht = RG2(mRaw);
    if (Math.abs(ht - htAuto) >= 0.005) {
      var m2 = String(opts.motif || '').trim();
      var sameAsOv = !!(ov && Math.abs(ov.ht - ht) < 0.005 && ov.motif);
      if (m2.length < 3 && !sameAsOv) return { status: 400, error: 'Motif obligatoire (3 caractères minimum) quand le montant de la redevance est ajusté à la main.' };
      motif = m2.length >= 3 ? m2 : ov.motif;
    }
  } else if (ov) {
    ht = RG2(ov.ht);
    if (Math.abs(ht - htAuto) >= 0.005) motif = [motif, ov.motif].filter(Boolean).join(' · ');
  }
  if (!(ht > 0)) return { status: 400, code: 'ZERO', error: 'Rien à facturer : redevance nulle pour ce mois (' + base.toFixed(2).replace('.', ',') + ' € HT × ' + rate + ' %).' };
  var tva = RG2(ht * 0.20), ttc = RG2(ht + tva);
  var date = new Date();
  var ech = royEcheanceFor(ym, date.getTime());
  var seq = ++roySeq;
  var num = 'ROY-' + date.getFullYear() + '-' + String(seq).padStart(4, '0');
  var par = opts.by || 'admin';
  var rec = royCreate({
    seq: seq, num: num, type: 'facture', boutiqueId: bId, ym: ym,
    baseAuto: auto, baseRetenue: base, motif: motif, rate: rate,
    ht: ht, tva: tva, ttc: ttc, tvaRate: 0.20,
    date: date.toISOString(), echeance: ech,
    seller: roySellerSnapshot(), buyer: royBuyerSnapshot(bId),
    avoirDe: null, prevHash: royLastHash, htAuto: htAuto,
  }, { status: 'emise', par: par, auto: !!opts.auto, payMode: opts.payMode || (royAutoApplies(ym) ? 'en_ligne' : 'virement') });
  logFiscalEvent('FACTURE_ROYALTIES', bId, { numero: num, mois: ym, baseAuto: auto, baseRetenue: base, redevanceCalculee: htAuto, motif: motif, taux: rate, ht: ht, tva: tva, ttc: ttc, echeance: ech, par: par, automatique: !!opts.auto });
  persist();
  return { status: 201, invoice: royPublicView(rec), rec: rec };
}

// ---- E-mails (Brevo) ----
const KT_PUBLIC_URL = (process.env.KT_PUBLIC_URL || 'https://kingtools.fr').replace(/\/$/, '');
function royRecipients(bId){
  var out = [], b = boutiques[bId] || {};
  var add = function(e){ e = String(e || '').trim(); if (e && ktValidEmail(e) && out.map(function(x){ return x.toLowerCase(); }).indexOf(e.toLowerCase()) < 0) out.push(e); };
  add(b.email);
  Object.keys(franchisees).forEach(function(k){ var f = franchisees[k]; if (f && cleanBoutiqueList(f.boutiques).indexOf(bId) >= 0) add(f.email); });
  return out;
}
function royMailHtml(title, paras, cta, foot){
  var E = function(x){ return String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;'); };
  return '<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">'
    + '<div style="background:#161310;color:#e6c884;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-size:22px;font-weight:800;letter-spacing:.12em">KINGSTON</div><div style="color:#cdbf9f;font-size:12px;margin-top:2px">KINGTOOLS · Base Camp</div></div>'
    + '<div style="border:1px solid #ece7df;border-top:none;border-radius:0 0 14px 14px;padding:22px 24px">'
    + '<p style="margin:0 0 12px;font-size:17px;font-weight:700">' + E(title) + '</p>'
    + paras.map(function(p){ return '<p style="margin:0 0 10px;color:#3a342c;font-size:14px;line-height:1.55">' + p + '</p>'; }).join('')
    + (cta && cta.url ? '<div style="text-align:center;margin:20px 0 14px"><a href="' + E(cta.url) + '" style="display:inline-block;background:#161310;color:#e6c884;text-decoration:none;font-weight:800;font-size:15px;padding:13px 26px;border-radius:12px">' + E(cta.label) + '</a></div>' : '')
    + (foot ? '<p style="margin:10px 0 0;color:#8a8077;font-size:12px;line-height:1.5">' + foot + '</p>' : '')
    + '</div></div>';
}
function royMailSummary(inv){
  var b = boutiques[inv.boutiqueId] || {};
  return '<b>' + (String((inv.buyer && inv.buyer.label) || b.label || inv.boutiqueId).replace(/</g, '&lt;')) + '</b> · redevance de <b>' + royMonthLabel(inv.ym) + '</b><br>Facture <b>' + inv.num + '</b> : ' + royMoneyFr(inv.ht) + ' HT + TVA ' + royMoneyFr(inv.tva) + ' = <b>' + royMoneyFr(inv.ttc) + ' TTC</b>';
}
function royPayCta(inv){ return (inv.pay && inv.pay.state === 'pending' && inv.pay.url) ? { label: '💳 Payer ma redevance · ' + royMoneyFr(inv.ttc), url: inv.pay.url } : { label: 'Ouvrir KINGTOOLS › Royalties', url: KT_PUBLIC_URL + '/' }; }
async function roySendAll(list, subject, html){ var res = []; for (var i = 0; i < list.length; i++) { res.push(await sendMail(list[i], subject, html)); } return res; }
async function royNotifyInvoice(inv){
  var to = royRecipients(inv.boutiqueId); if (!to.length) { royLog('mail_missing', inv, 'aucune adresse e-mail pour la boutique'); return; }
  var html = royMailHtml('Votre redevance de ' + royMonthLabel(inv.ym) + ' est disponible', [
    royMailSummary(inv),
    'À régler en ligne sur kingbase.fr <b>avant le ' + royDateLongFr(inv.echeance) + ' à 23 h 59</b>, en vous connectant avec votre compte Base Camp (le même que pour le réassort).',
    royAuto.block ? 'Passé cette date, le <b>réassort pro sera bloqué</b> jusqu\'au paiement (déblocage automatique dès que le paiement est reçu).' : '',
  ].filter(Boolean), royPayCta(inv), 'La facture ' + inv.num + ' est consultable dans KINGTOOLS › Royalties. Le paiement sur kingbase.fr ne génère pas d\'autre facture.');
  var r = await roySendAll(to, 'Redevance ' + royMonthLabel(inv.ym) + ' — ' + royMoneyFr(inv.ttc) + ' à régler avant le ' + royDateFr(inv.echeance), html);
  inv.mailedAt = new Date().toISOString(); royLog('mail_invoice', inv, to.length + ' destinataire(s)' + (r.some(function(x){ return !x.ok; }) ? ' · échec : ' + ((r.find(function(x){ return !x.ok; }) || {}).error || '') : ''));
}
async function royNotifyReminder(inv){
  var to = royRecipients(inv.boutiqueId); if (!to.length) return;
  var html = royMailHtml('Rappel : redevance de ' + royMonthLabel(inv.ym) + ' à régler', [
    royMailSummary(inv),
    'Plus que quelques jours : paiement attendu sur kingbase.fr (compte Base Camp) <b>avant le ' + royDateLongFr(inv.echeance) + ' à 23 h 59</b>.',
    royAuto.block ? 'Sans paiement à cette date, le réassort pro de la boutique sera bloqué.' : '',
  ].filter(Boolean), royPayCta(inv), '');
  await roySendAll(to, 'Rappel — redevance ' + royMonthLabel(inv.ym) + ' à régler avant le ' + royDateFr(inv.echeance), html);
  royLog('mail_reminder', inv, to.length + ' destinataire(s)');
}
async function royNotifyBlocked(inv){
  var to = royRecipients(inv.boutiqueId);
  var label = (inv.buyer && inv.buyer.label) || (boutiques[inv.boutiqueId] || {}).label || inv.boutiqueId;
  if (to.length) {
    var html = royMailHtml('Réassort pro bloqué', [
      royMailSummary(inv),
      'L\'échéance du ' + royDateLongFr(inv.echeance) + ' est dépassée : le <b>réassort pro de la boutique est bloqué</b>.',
      'Dès que la redevance est réglée en ligne, le réassort se débloque <b>automatiquement</b>.',
    ], royPayCta(inv), '');
    await roySendAll(to, 'Réassort pro bloqué — redevance ' + royMonthLabel(inv.ym) + ' non réglée', html);
  }
  if (adminEmail && ktValidEmail(adminEmail)) {
    await sendMail(adminEmail, '⛔ Réassort bloqué : ' + label + ' (redevance ' + royMonthLabel(inv.ym) + ')', royMailHtml('Redevance impayée à l\'échéance', [royMailSummary(inv), 'Échéance : ' + royDateLongFr(inv.echeance) + '. Le réassort pro de la boutique est bloqué automatiquement jusqu\'au paiement.' + (to.length ? '' : ' ⚠️ Aucune adresse e-mail n\'est renseignée pour prévenir la boutique.')], { label: 'Ouvrir KINGTOOLS › Royalties', url: KT_PUBLIC_URL + '/' }, 'Exception possible : KINGTOOLS › Royalties › « Ne pas bloquer ce mois-ci ».'));
  }
  royLog('blocked', inv, 'échéance ' + royDateFr(inv.echeance) + ' dépassée · ' + to.length + ' destinataire(s) prévenu(s)');
}
async function royNotifyPaid(inv, afterCancel){
  var label = (inv.buyer && inv.buyer.label) || (boutiques[inv.boutiqueId] || {}).label || inv.boutiqueId;
  var to = royRecipients(inv.boutiqueId);
  if (to.length && !afterCancel) {
    await roySendAll(to, 'Redevance ' + royMonthLabel(inv.ym) + ' réglée — merci', royMailHtml('Paiement reçu, merci !', [royMailSummary(inv), 'Réglée en ligne le ' + royDateLongFr(inv.pay.paidAt) + '.' + (royOverdue(inv.boutiqueId) ? '' : ' Le réassort pro est ouvert.')], { label: 'Ouvrir KINGTOOLS', url: KT_PUBLIC_URL + '/' }, ''));
  }
  if (adminEmail && ktValidEmail(adminEmail)) {
    await sendMail(adminEmail, (afterCancel ? '⚠️ Paiement reçu sur une facture annulée : ' : '💶 Redevance payée : ') + label + ' — ' + royMonthLabel(inv.ym) + ' — ' + royMoneyFr(inv.pay.total), royMailHtml(afterCancel ? 'Paiement reçu sur une facture annulée' : 'Redevance réglée en ligne', [royMailSummary(inv), 'Commande kingbase.fr n° ' + inv.pay.orderId + (inv.pay.method ? ' · ' + inv.pay.method : '') + '.' + (afterCancel ? ' La facture avait été annulée par avoir : régularise (remboursement ou imputation sur la nouvelle facture).' : '')], { label: 'Ouvrir KINGTOOLS › Royalties', url: KT_PUBLIC_URL + '/' }, ''));
  }
}

// ---- Planificateur (toutes les 5 min + au demarrage) ----
let royTickRunning = false;
async function royAutoTick(opts){
  opts = opts || {};
  if (PG) return { error: 'mode base de données non pris en charge' };
  if (royTickRunning) return { busy: true };
  royTickRunning = true;
  var out = { at: new Date().toISOString(), paid: [], invoiced: [], skipped: [], errors: [], reminded: [], blocked: [], payOrders: [] };
  try {
    var now = Date.now(), P = parisParts(now), ym = royYmShift(P.ym, -1);
    // 1. Paiements en ligne a verifier (toutes les factures ouvertes, quel que soit le mois).
    var open = royaltyInvoices.filter(function(r){ return r.type === 'facture' && r.status === 'emise' && r.pay && r.pay.state === 'pending'; });
    for (var i = 0; i < open.length; i++) { if (await royRefreshPayment(open[i], { maxAgeMs: opts.force ? 0 : 4 * 60 * 1000 })) out.paid.push(open[i].num); }
    if (!royAuto.enabled) return out;
    // 2. Emission automatique du 1er (une seule fois par boutique et par mois ; rattrapage si le serveur etait arrete).
    var runAt = parisToUtcMs(P.y, P.m, royAuto.invoiceDay, royAuto.invoiceHour, 0);
    if (royAutoApplies(ym) && now >= runAt) {
      var ids = boutiqueIds();
      for (var k = 0; k < ids.length; k++) {
        var bId = ids[k], rec = royaltiesRec(ym, bId);
        if (rec.auto && rec.auto.at) continue;
        var existing = royActiveInvoice(bId, ym);
        if (existing) { royaltiesSetStatus(ym, bId, { auto: { at: new Date().toISOString(), result: 'deja_emise', num: existing.num } }); continue; }
        var r = royIssueInvoice({ ym: ym, bId: bId, by: 'KINGTOOLS (automatique)', auto: true });
        if (r.status !== 201) {
          if (r.code === 'ZERO') { royaltiesSetStatus(ym, bId, { auto: { at: new Date().toISOString(), result: 'rien_a_facturer' } }); out.skipped.push(bId); }
          else { out.errors.push({ boutiqueId: bId, error: r.error }); if (!rec.autoErrorAt) { royaltiesSetStatus(ym, bId, { autoErrorAt: new Date().toISOString(), autoError: r.error }); royLog('invoice_error', { num: null, boutiqueId: bId, ym: ym }, r.error); } }
          continue;
        }
        royaltiesSetStatus(ym, bId, { auto: { at: new Date().toISOString(), result: 'emise', num: r.rec.num } });
        out.invoiced.push(r.rec.num);
        if (royPaid(r.rec)) { royMarkIssuedAsPaid(r.rec); royLog('invoiced', r.rec, royMoneyFr(r.rec.ttc) + ' TTC · déjà réglée (réception validée avant le 1er) : ni lien ni e-mail'); continue; }
        royLog('invoiced', r.rec, royMoneyFr(r.rec.ttc) + ' TTC · échéance ' + royDateFr(r.rec.echeance));
        var pr = await royEnsurePayOrder(r.rec);
        if (pr.ok) out.payOrders.push(r.rec.num);
        await royNotifyInvoice(r.rec);
      }
    }
    // 3. Suivi des factures du regime automatique : lien de paiement manquant, rappel, blocage.
    var list = royaltyInvoices.filter(function(r){ return r.type === 'facture' && r.status === 'emise' && royAutoApplies(r.ym) && !royPaid(r); });
    for (var j = 0; j < list.length; j++) {
      var inv = list[j], ech = Date.parse(inv.echeance), rc = royaltiesRec(inv.ym, inv.boutiqueId);
      var canRetry = !(inv.pay && (inv.pay.state === 'pending' || inv.pay.state === 'error' || (inv.pay.history || []).length >= 4));
      if (canRetry && (!inv.payRetryAt || now - inv.payRetryAt > 30 * 60 * 1000)) {
        inv.payRetryAt = now; var pr2 = await royEnsurePayOrder(inv); if (pr2.ok) out.payOrders.push(inv.num);
      }
      var n1 = royYmShift(inv.ym, 1);
      var remindAt = parisToUtcMs(+n1.slice(0, 4), +n1.slice(5, 7), royAuto.remindDay, 9, 0);
      if (!inv.remindedAt && now >= remindAt && now <= ech && Date.parse(inv.date) < remindAt) {
        inv.remindedAt = new Date().toISOString(); persist(); await royNotifyReminder(inv); out.reminded.push(inv.num);
      }
      if (royAuto.block && now > ech && !rc.noBlock && !inv.blockNotifiedAt && !ktOfficielle(inv.boutiqueId)) {
        inv.blockNotifiedAt = new Date().toISOString(); persist(); await royNotifyBlocked(inv); out.blocked.push(inv.num);
      }
    }
  } catch (e) {
    console.error('Redevances automatiques :', (e && e.message) || e); out.errors.push({ error: String((e && e.message) || e) });
  } finally {
    royTickRunning = false; royAuto.lastTickAt = new Date().toISOString(); persist();
  }
  return out;
}
// Apercu (admin) de ce que le prochain lancement emettrait — rien n'est cree.
function royAutoPreview(ym){
  var manque = royEntrepriseManque();
  return boutiqueIds().map(function(id){
    var b = boutiques[id] || {}, am = royaltiesAmount(ym, id), inv = royActiveInvoice(id, ym), rec = royaltiesRec(ym, id);
    var ht = inv ? inv.ht : am.ht;
    return { id: id, label: b.label || id, caHT: am.caHT, rate: am.rate, ht: ht, ttc: Math.round(ht * 120) / 100, override: !!am.override, invoice: inv ? inv.num : null, auto: rec.auto || null,
      emails: royRecipients(id), action: inv ? 'déjà émise' : (ht > 0 ? (manque.length ? 'bloquée : identité entreprise incomplète' : 'sera émise') : 'rien à facturer') };
  });
}

// KT_DURCI_20261210 : toute erreur d'une requete (y compris sur les routes publiques) est rattrapee ici —
// une requete malformee ne doit JAMAIS arreter le serveur des caisses.
const server = http.createServer((req, res) => {
  ktHandleRequest(req, res).catch((e) => {
    console.error('[requete] ' + req.method + ' ' + String(req.url || '').slice(0, 120) + ' -> ' + ((e && e.stack) || e));
    try { if (!res.headersSent) send(res, 500, { error: 'Erreur interne' }); else res.end(); } catch (e2) {}
  });
});
process.on('unhandledRejection', (e) => { console.error('[unhandledRejection] ' + ((e && e.stack) || e)); });
process.on('uncaughtException', (e) => { console.error('[uncaughtException] ' + ((e && e.stack) || e)); });
async function ktHandleRequest(req, res) {
  res._cors = corsFor(req);
  applySecurityHeaders(req, res);
  let u; try { u = new URL(req.url, 'http://localhost'); } catch (e) { return send(res, 400, { error: 'Adresse invalide' }); }
  const path = u.pathname;

  if (req.method === 'OPTIONS') { res.writeHead(204, res._cors); return res.end(); }

  // Front-end (app + borne) servi en statique
  if (req.method === 'GET' && STATIC[path]) return serveStatic(res, STATIC[path]);
  // Photos produits
  if (req.method === 'GET' && path.indexOf('/img/') === 0) return serveImage(res, path.slice(5));

  if (path === '/api/health') {
    return send(res, 200, { ok: true, service: 'Comptoir API', fidelite: LOYALTY_MODE, factures: invoices.length });
  }

  // --- Commandes : routes publiques (borne + ecran centre de commande sur le reseau local).
  // En prod, proteger par un jeton de borne/ecran ; ici, scope par boutique.
  // Ticket / reçu client : page imprimable (rouleau 80 mm). Public — la borne l'affiche après la commande.
  if (req.method === 'GET' && path === '/api/receipt') {
    const num = u.searchParams.get('facture') || '';
    const inv = invoices.find((i) => i.num === num);
    if (!inv) { res.writeHead(404, Object.assign({ 'content-type': 'text/html; charset=utf-8' }, res._cors || COMMON_CORS)); return res.end('<!doctype html><meta charset="utf-8"><p style="font-family:sans-serif;padding:20px">Ticket introuvable.</p>'); }
    const sl = inv.seller || sellerFor(inv.boutiqueId);
    const E = (x) => String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const M = (n) => (Math.round((Number(n) || 0) * 100) / 100).toFixed(2).replace('.', ',') + ' €';
    const dt = new Date(inv.date);
    const lignes = (inv.lines || []).map((l) => '<tr><td>' + E(l.produit || l.name || 'Article') + (l.detail ? '<br><span class="d">' + E(l.detail) + '</span>' : '') + '</td><td class="q">' + (l.qty || 1) + '</td><td class="p">' + M(l.prix != null ? l.prix : l.price) + '</td></tr>').join('');
    const tva = inv.tva || null;
    const ht = tva && typeof tva.totalHT === 'number' ? '<div class="rowt"><span>Total HT</span><span>' + M(tva.totalHT) + '</span></div>' : '';
    const tvaRows = tva && Array.isArray(tva.ventilation) ? tva.ventilation.map((v) => '<div class="rowt"><span>dont TVA ' + E(String(v.taux)) + '</span><span>' + M(v.tva) + '</span></div>').join('') : '';
    const html = '<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ticket ' + E(inv.num) + '</title>'
      + '<style>@page{size:80mm auto;margin:0}body{font-family:ui-monospace,Menlo,Consolas,monospace;color:#111;margin:0 auto;padding:14px;max-width:330px}'
      + 'h1{font-family:Arial,sans-serif;font-size:21px;letter-spacing:.16em;text-align:center;margin:0 0 2px}.c{text-align:center}.muted{color:#555;font-size:11px}'
      + 'table{width:100%;border-collapse:collapse;margin:10px 0;font-size:12.5px}td{padding:3px 0;vertical-align:top}.q{text-align:center;width:30px}.p{text-align:right;white-space:nowrap}.d{color:#666;font-size:11px}'
      + 'hr{border:0;border-top:1px dashed #aaa;margin:8px 0}.rowt{display:flex;justify-content:space-between;font-size:12px;margin:2px 0}.tot{display:flex;justify-content:space-between;font-weight:bold;font-size:16px;margin-top:6px}'
      + '.seal{font-size:9px;color:#888;word-break:break-all;margin-top:8px}.btn{display:block;width:100%;margin:16px 0 0;padding:13px;font-size:14px;border:0;border-radius:9px;background:#111;color:#fff;font-family:Arial,sans-serif;cursor:pointer}@media print{.btn{display:none}}</style></head><body>'
      + '<h1>KINGSTON</h1><div class="c muted">' + E(sl.name || 'KINGSTON') + (sl.city ? ' · ' + E(sl.city) : '') + '</div>'
      + '<div class="c muted">' + (sl.siren && sl.siren !== '000000000' ? 'SIREN ' + E(sl.siren) : '') + (sl.vat && sl.vat !== 'FR00000000000' ? ' · TVA ' + E(sl.vat) : '') + '</div>'
      + '<hr><div class="muted">Ticket <b>' + E(inv.num) + '</b><br>' + dt.toLocaleDateString('fr-FR') + ' ' + dt.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) + (inv.source ? ' · ' + E(inv.source) : '') + '</div>'
      + '<table>' + lignes + '</table><hr>' + ht + tvaRows
      + (inv.remise ? '<div class="rowt"><span>Remise fidélité</span><span>-' + M(inv.remise) + '</span></div>' : '')
      + '<div class="tot"><span>TOTAL</span><span>' + M(inv.total) + '</span></div>'
      + '<div class="rowt"><span>Règlement</span><span>' + E(inv.payment || 'Carte') + '</span></div>'
      + '<hr><div class="c muted">Merci de ta visite ! Conserve ce ticket.</div>'
      + '<div class="muted" style="margin-top:6px;text-align:center">Données de caisse sécurisées et inaltérables.</div>'
      + (inv.seal ? '<div class="seal">Sceau : ' + E(String(inv.seal).slice(0, 32)) + '…</div>' : '')
      + '<button class="btn" onclick="window.print()">Imprimer le ticket</button>'
      + '</body></html>';
    res.writeHead(200, Object.assign({ 'content-type': 'text/html; charset=utf-8' }, res._cors || COMMON_CORS));
    return res.end(html);
  }
  if (req.method === 'GET' && path === '/api/orders/stream') {
    const boutique = u.searchParams.get('boutique') || '';
    if (orderClients.length >= 400) return send(res, 503, { error: 'Trop d\'écrans connectés' });
    res.writeHead(200, Object.assign({
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    }, res._cors));
    res.write('retry: 3000\n\n');
    const client = { res, boutique };
    orderClients.push(client);
    const open = orders.filter((o) => (!boutique || o.boutiqueId === boutique) && o.status !== 'servie');
    sseSend(client, 'snapshot', open);
    const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch (e) {} }, 25000);
    req.on('close', () => { clearInterval(ka); const i = orderClients.indexOf(client); if (i >= 0) orderClients.splice(i, 1); });
    return;
  }
  if (req.method === 'GET' && path === '/api/orders') {
    const boutique = u.searchParams.get('boutique') || '';
    return send(res, 200, { orders: orders.filter((o) => !boutique || o.boutiqueId === boutique) });
  }
  if (req.method === 'POST' && path === '/api/orders') {
    const body = await readJson(req);
    // KT_DURCI : lignes normalisees (quantite et prix numeriques, textes bornes) — rien de brut n'est stocke ni reaffiche.
    const items = (Array.isArray(body.items) ? body.items : []).filter((it) => it && typeof it === 'object' && !Array.isArray(it)).slice(0, 200).map((it) => {
      const o = Object.assign({}, it);
      const q = Number(it.qty); o.qty = (Number.isFinite(q) && q > 0) ? Math.min(q, 100000) : 1;
      const pr = Number(it.price); o.price = Number.isFinite(pr) ? pr : 0;
      Object.keys(o).forEach((k) => { if (typeof o[k] === 'string') o[k] = o[k].slice(0, 300); });
      return o;
    });
    const orderKey = (typeof body.orderKey === 'string' && /^[A-Za-z0-9_-]{10,80}$/.test(body.orderKey)) ? body.orderKey : '';
    if (orderKey) { const dup = orders.slice(-500).find((o) => o.orderKey === orderKey); if (dup) return send(res, 201, { id: dup.id, numero: dup.numero, status: dup.status, facture: dup.facture || null, montants: { brut: dup.brut, remise: dup.remise, total: dup.total }, fidelite: 'client borne', replayed: true }); }
    // Sous-total calcule a partir des lignes envoyees par la borne (prix * quantite).
    let brut = items.reduce((a, it) => a + (Number(it.price) || 0) * (Number(it.qty) || 1), 0);
    brut = Math.round(brut * 100) / 100;
    // Coupon fidelite : remise fixe en EUR contre un cout en points fixe (meme regle que la caisse).
    let remise = 0, pointsUtilises = 0;
    if (body.customerRef && body.couponEur && body.couponPoints) {
      remise = Math.round(Math.min(brut, Number(body.couponEur)) * 100) / 100;
      pointsUtilises = Math.max(0, Math.floor(Number(body.couponPoints)));
    }
    const total = Math.round((brut - remise) * 100) / 100;
    const boutiqueId = body.boutiqueId || 'aix';

    // Vente borne -> vraie facture comptable (chainee, avec TVA) : elle entre dans le Journal,
    // exactement comme une vente caisse. TVA 20% par defaut (modifiable par ligne via it.vat).
    let facture = null;
    if (items.length && brut > 0) {
      try {
        const invLines = items.map((it) => ({
          produit: it.name || 'Article',
          detail: it.detail || ((Number(it.qty) || 1) + ' x'),
          prix: Math.round((Number(it.price) || 0) * (Number(it.qty) || 1) * 100) / 100,
          qty: Number(it.qty) || 1,
          vat: typeof it.vat === 'number' ? it.vat : 0.20,
        }));
        const tvaB = computeTva(invLines, brut, remise);
        const inv = createInvoice(boutiqueId, total, invLines, body.customerRef || 'Client borne', body.payment || 'Carte (borne)', 'borne');
        inv.tva = tvaB; inv.remise = remise; inv.couponPoints = pointsUtilises;
        facture = inv.num;
      } catch (e) { console.error('Facture borne impossible :', e.message); }
    }

    const order = {
      id: orderSeq,
      numero: 'CMD-' + String(orderSeq).padStart(3, '0'),
      boutiqueId: boutiqueId,
      borneId: String(body.borneId || 'B1').slice(0, 40),
      orderKey: orderKey || undefined,
      items: items,
      brut: brut,
      remise: remise,
      couponPoints: pointsUtilises,
      total: total,
      customerRef: body.customerRef || null,
      customerName: body.customerName || null,
      payment: body.payment || 'Carte (borne)',
      facture: facture,
      status: 'nouveau',
      paid: true,
      ts: Date.now(),
      updatedAt: Date.now(),
    };
    orderSeq++;
    orders.push(order);
    persist();
    // Fidelite en best-effort : ne doit JAMAIS bloquer l'affichage cuisine si myCred est indisponible.
    let pointsGagnes = 0, nouveauSolde = null;
    if (body.customerRef) {
      const refB = (facture || order.numero) + '@' + new Date().toISOString().slice(0, 10);
      try {
        if (pointsUtilises > 0) await loyalty.redeem(body.customerRef, pointsUtilises, refB + '-R');
        const r = await loyalty.earnFromSale(body.customerRef, total, refB);
        pointsGagnes = Math.round(total * POINTS_PER_EURO);
        nouveauSolde = r && typeof r.points === 'number' ? r.points : null;
      } catch (e) { /* fidelite indisponible : on conserve la commande */ }
    }
    broadcastOrder(order, 'order');
    return send(res, 201, {
      id: order.id, numero: order.numero, status: order.status, facture: facture,
      montants: { brut: brut, remise: remise, total: total },
      fidelite: body.customerRef ? { membre: body.customerRef, pointsUtilises: pointsUtilises, pointsGagnes: pointsGagnes, nouveauSolde: nouveauSolde } : 'client borne',
    });
  }
  const mOStatus = path.match(/^\/api\/orders\/(\d+)\/status$/);
  if (req.method === 'POST' && mOStatus) {
    const body = await readJson(req);
    const order = orders.find((o) => o.id === parseInt(mOStatus[1], 10));
    if (!order) return send(res, 404, { error: 'Commande introuvable' });
    const allowed = ['nouveau', 'preparation', 'prete', 'servie', 'annulee'];
    if (allowed.indexOf(body.status) < 0) return send(res, 400, { error: 'Statut invalide' });
    order.status = body.status;
    order.updatedAt = Date.now();
    persist();
    broadcastOrder(order, 'update');
    return send(res, 200, order);
  }

  // Menu public (borne libre-service) : catalogue sans authentification ni stock.
  if (req.method === 'GET' && path === '/api/menu') {
    const bId = u.searchParams.get('boutique') || 'aix';        // stock affiche selon la boutique de la borne
    // « Populaire » : best-sellers calcules sur les VRAIES ventes (lignes de factures, hors avoirs).
    const sales = {};
    for (const inv of invoices) { if (inv.total < 0) continue; for (const ln of (inv.lines || [])) { const nm = String(ln.name || '').toLowerCase(); if (nm) sales[nm] = (sales[nm] || 0) + (ln.qty || 1); } }
    const ranked = Object.keys(sales).sort((a, b) => sales[b] - sales[a]).slice(0, 5);
    const list = allCatalog().filter((p) => !p.inventoryOnly && (!p.boutiqueId || p.boutiqueId === bId)).map((p) => {
      const o = { id: p.id, name: p.name, cat: p.cat, unit: p.unit, img: p.img || '', desc: p.desc || '', custom: !!p.custom, new: !!p.new, popular: ranked.indexOf(String(p.name || '').toLowerCase()) >= 0 };
      const sk = (stock[bId] || {})[p.id];
      if (p.unit === 'g') { o.tiers = p.tiers; o.stockG = totalGrams(sk); }
      else { o.price = p.price; if (Array.isArray(p.packs) && p.packs.length) o.packs = p.packs; o.stockU = sk ? (sk.units || 0) : 0; }
      return o;
    });
    return send(res, 200, { boutique: bId, products: list });
  }

  // Identification client sur la borne via QR (route publique). Le QR peut contenir un e-mail,
  // un numero de membre, ou une URL ; on en extrait un identifiant et on lit le solde myCred.
  if (req.method === 'POST' && path === '/api/borne/identify') {
    const body = await readJson(req);
    let code = String((body && body.code) || '').trim();
    if (!code) return send(res, 400, { found: false, error: 'Code vide' });
    let ref = code;
    if (/^https?:\/\//i.test(code)) {
      try {
        const cu = new URL(code);
        ref = cu.searchParams.get('user') || cu.searchParams.get('email') || cu.searchParams.get('id') ||
              cu.searchParams.get('code') || cu.searchParams.get('token') || cu.searchParams.get('member') ||
              (cu.pathname.split('/').filter(Boolean).pop()) || code;
      } catch (e) { /* garde le code brut */ }
    }
    try { ref = decodeURIComponent(ref); } catch (e) {}
    ref = ref.trim();
    try {
      const bal = await loyalty.getBalance(ref);
      if (bal && bal.points != null) {
        return send(res, 200, {
          found: true,
          ref: bal.email || ref,
          email: bal.email || (ref.indexOf('@') >= 0 ? ref : null),
          name: bal.name || bal.email || ref,
          points: Math.round(bal.points),
        });
      }
      return send(res, 404, { found: false, error: 'Client introuvable' });
    } catch (e) { return send(res, 404, { found: false, error: 'Client introuvable' }); }
  }

  // Connexion : renvoie un jeton selon les identifiants (route publique)
  // Liste PUBLIQUE volontairement limitee aux BOUTIQUES (enseignes physiques, deja publiques) pour le
  // selecteur optionnel de l'ecran de connexion. Ni admin, ni comptes franchises, ni vendeurs : eux tapent leur identifiant.
  if (req.method === 'GET' && path === '/api/login-boutiques') {
    const list = boutiqueIds().map((id) => ({ key: id, label: (boutiques[id].label || id) }));
    return send(res, 200, { boutiques: list });
  }
  if (req.method === 'GET' && path === '/api/login-accounts') {
    // Plus de liste publique : l'ecran de connexion demande identifiant + mot de passe.
    // La liste reste disponible pour une session deja connectee (outillage/admin).
    const laUser = sessionUser(req.headers['x-comptoir-token']);
    if (!laUser) return send(res, 401, { error: 'Réservé aux sessions connectées.' });
    const list = Object.keys(accounts).map((k) => {
      const a = accounts[k];
      const label = a.role === 'admin' ? (a.name + ' \u2014 Admin r\u00e9seau') : ('Manager \u2014 ' + ((boutiques[a.boutiqueId] && boutiques[a.boutiqueId].label) || a.boutiqueId));
      return { key: k, label: label };
    });
    for (const k of Object.keys(franchisees)) list.push({ key: k, label: 'Franchis\u00e9 \u2014 ' + (franchisees[k].name || k) });
    for (const k of Object.keys(sellers)) list.push({ key: k, label: 'Vendeur \u2014 ' + (sellers[k].name || k) });
    return send(res, 200, { accounts: list });
  }
  if (req.method === 'POST' && path === '/api/login') {
    const gate = loginThrottle(req);
    if (gate.blocked) {
      res.setHeader('Retry-After', String(gate.retry));
      return send(res, 429, { error: 'Trop de tentatives de connexion. Reessaie dans ' + Math.ceil(gate.retry / 60) + ' min.' });
    }
    const body = await readJson(req);
    if (PG) {
      const r = await PG.authenticate(body && body.user, body && body.password);
      if (!r) { loginFail(gate.ip); return send(res, 401, { error: 'Identifiants invalides' }); }
      loginOk(gate.ip);
      return send(res, 200, r);
    }
    const uname = body && body.user;
    // Comptes FRANCHISE / VENDEUR : session role "manager" avec boutique ACTIVE validee -> toutes les routes
    // existantes gardent exactement la meme isolation par boutique, sans modification.
    const lkey = String(uname || '').trim().toLowerCase();
    if (!accounts[uname] && (franchisees[lkey] || sellers[lkey])) {
      const isFr = !!franchisees[lkey];
      const rec = franchisees[lkey] || sellers[lkey];
      if (!(rec.cred && rec.cred.salt) || !verifyStoredPass(rec.cred, (body && body.password) || '')) { loginFail(gate.ip); return send(res, 401, { error: 'Identifiants invalides' }); }
      const bqs = cleanBoutiqueList(rec.boutiques);
      if (!bqs.length) { loginOk(gate.ip); return send(res, 403, { error: 'Aucune boutique associée à ce compte — contacte l\'administrateur réseau.' }); }
      loginOk(gate.ip);
      const active = bqs[0];
      const ktoken = crypto.randomBytes(24).toString('hex');
      sessions[ktoken] = { name: rec.name || lkey, role: 'manager', boutiqueId: active, kind: isFr ? 'franchise' : 'vendeur', uname: lkey, boutiques: bqs, tabs: isFr ? null : cleanTabList(rec.tabs), exp: Date.now() + SESSION_TTL };
      persist();
      return send(res, 200, {
        token: ktoken, name: rec.name || lkey, role: 'manager', kind: isFr ? 'franchise' : 'vendeur',
        boutiqueId: active, label: (boutiques[active].label || active),
        boutiques: bqs.map((id) => ({ id: id, label: (boutiques[id].label || id) })),
        tabs: isFr ? null : cleanTabList(rec.tabs),
        mustChangePassword: !!rec.mustChangePw,
      });
    }
    if (!accounts[uname] || !checkPass(uname, body && body.password)) { loginFail(gate.ip); return send(res, 401, { error: 'Identifiants invalides' }); }
    loginOk(gate.ip);
    const token = newSession(uname);
    const a = accounts[uname];
    const mustChangePassword = !!(credentials[uname] && credentials[uname].isDefault);
    const bqLabel = a.boutiqueId ? ((boutiques[a.boutiqueId] && boutiques[a.boutiqueId].label) || a.boutiqueId) : null;
    return send(res, 200, { token: token, name: a.name, role: a.role, boutiqueId: a.boutiqueId, label: bqLabel, mustChangePassword: mustChangePassword });
  }

  // ---- Mot de passe oublie (PUBLIC) : demande d'un code a 6 chiffres envoye par e-mail ----
  if (req.method === 'POST' && path === '/api/account/forgot') {
    const gate = loginThrottle(req);
    if (gate.blocked) { res.setHeader('Retry-After', String(gate.retry)); return send(res, 429, { error: 'Trop de demandes. Réessaie dans ' + Math.ceil(gate.retry / 60) + ' min.' }); }
    const body = await readJson(req);
    if (ktRateHit('forgot:' + gate.ip, 6, 60 * 60 * 1000)) { res.setHeader('Retry-After', '3600'); return send(res, 429, { error: 'Trop de demandes. Réessaie dans une heure.' }); }
    const acc = resolveAccountByIdent(body && body.identifier);
    if (acc && ktRateHit('forgotacc:' + acc.uname, 4, 60 * 60 * 1000)) { res.setHeader('Retry-After', '3600'); return send(res, 429, { error: 'Trop de demandes. Réessaie dans une heure.' }); }
    let hint = null;
    if (acc && acc.email && ktValidEmail(acc.email)) {
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      resetCodes[acc.uname] = { stored: makeStoredPass(code), exp: Date.now() + 15 * 60 * 1000, tries: 0, email: acc.email };
      const who = acc.uname === 'admin' ? 'Admin réseau'
        : acc.kind === 'franchise' ? ('Compte franchisé ' + ((franchisees[acc.uname] && franchisees[acc.uname].name) || acc.uname))
        : acc.kind === 'vendeur' ? ('Compte vendeur ' + ((sellers[acc.uname] && sellers[acc.uname].name) || acc.uname))
        : ('Boutique ' + ((boutiques[acc.uname] && boutiques[acc.uname].label) || acc.uname));
      hint = maskEmail(acc.email);
      sendMail(acc.email, 'Code de réinitialisation KINGTOOLS', resetEmailHtml(code, who)).then(function (r) { if (!r.ok) console.error('Envoi code reinit echoue:', r.error || r.code); }, function () {});
    }
    return send(res, 200, { ok: true, sentHint: hint });   // hint = e-mail masque si un compte correspond ; null sinon
  }

  // ---- Reinitialisation (PUBLIC) : code + nouveau mot de passe ----
  if (req.method === 'POST' && path === '/api/account/reset') {
    const gate = loginThrottle(req);
    if (gate.blocked) { res.setHeader('Retry-After', String(gate.retry)); return send(res, 429, { error: 'Trop de tentatives. Réessaie dans ' + Math.ceil(gate.retry / 60) + ' min.' }); }
    const body = await readJson(req);
    const acc = resolveAccountByIdent(body && body.identifier);
    const code = String((body && body.code) || '').trim();
    const nw = String((body && body.newPassword) || '');
    const rc = acc && resetCodes[acc.uname];
    if (!rc || rc.exp < Date.now()) { if (acc && resetCodes[acc.uname]) delete resetCodes[acc.uname]; loginFail(gate.ip); return send(res, 400, { error: 'Code expiré ou invalide. Redemande un nouveau code.' }); }
    if (rc.tries >= 5) { delete resetCodes[acc.uname]; loginFail(gate.ip); return send(res, 429, { error: 'Trop d\'essais sur ce code. Redemande un nouveau code.' }); }
    rc.tries++;
    if (!verifyStoredPass(rc.stored, code)) { loginFail(gate.ip); return send(res, 400, { error: 'Code incorrect.' }); }
    if (nw.length < 6) return send(res, 400, { error: 'Nouveau mot de passe : 6 caractères minimum.' });
    if (nw.toLowerCase() === DEFAULT_PASS) return send(res, 400, { error: 'Choisis un mot de passe différent de celui par défaut.' });
    if (acc.uname === 'admin') { adminCred = makeStoredPass(nw); }
    else if (acc.kind === 'franchise' && franchisees[acc.uname]) { franchisees[acc.uname].cred = makeStoredPass(nw); franchisees[acc.uname].mustChangePw = false; }
    else if (acc.kind === 'vendeur' && sellers[acc.uname]) { sellers[acc.uname].cred = makeStoredPass(nw); sellers[acc.uname].mustChangePw = false; }
    else { if (!boutiques[acc.uname]) return send(res, 404, { error: 'Compte inconnu' }); boutiques[acc.uname].cred = makeStoredPass(nw); boutiques[acc.uname].mustChangePw = false; }
    delete resetCodes[acc.uname];
    if (acc.kind) { killKindSessions(acc.kind, acc.uname); }
    else for (const t of Object.keys(sessions)) { const s = sessions[t]; if (s && !s.kind && ((acc.uname === 'admin' && s.role === 'admin' && !s.boutiqueId) || s.boutiqueId === acc.uname)) delete sessions[t]; }
    rebuildAccounts();
    persist();
    loginOk(gate.ip);
    return send(res, 200, { ok: true });
  }

  // ---- Installateur AUTO du pont (libre-service) : source du pont + installateur pre-rempli par jeton ----
  if (req.method === 'GET' && path === '/pont-paiement.js') {
    try {
      const src = fs.readFileSync(pathmod.join(__dirname, 'pont-paiement.js'), 'utf8');
      res.writeHead(200, Object.assign({ 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' }, res._cors || COMMON_CORS));
      return res.end(src);
    } catch (e) { return send(res, 404, { error: 'pont indisponible' }); }
  }
  // Script de configuration d'un pont Raspberry clone pour une boutique (multi-boutique).
  if (req.method === 'GET' && path === '/boutique-setup.sh') {
    try {
      const sh = fs.readFileSync(pathmod.join(__dirname, 'boutique-setup.sh'), 'utf8');
      res.writeHead(200, Object.assign({ 'content-type': 'text/x-shellscript; charset=utf-8', 'cache-control': 'no-store' }, res._cors || COMMON_CORS));
      return res.end(sh);
    } catch (e) { return send(res, 404, { error: 'script indisponible' }); }
  }
  // Outil web "Installe-Pont" : page qui ecrit le code+wifi sur la cle USB d'un nouveau Raspberry.
  if (req.method === 'GET' && (path === '/installe-pont' || path === '/installe-pont.html')) {
    try {
      const h = fs.readFileSync(pathmod.join(__dirname, 'installe-pont.html'), 'utf8');
      res.writeHead(200, Object.assign({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, res._cors || COMMON_CORS));
      return res.end(h);
    } catch (e) { return send(res, 404, { error: 'outil indisponible' }); }
  }
  // Script d'onboarding a poser UNE FOIS sur le Raspberry maitre (lit kt-install.txt, resout le code, s'appaire).
  if (req.method === 'GET' && path === '/kt-onboard-install.sh') {
    try {
      const sh = fs.readFileSync(pathmod.join(__dirname, 'kt-onboard-install.sh'), 'utf8');
      res.writeHead(200, Object.assign({ 'content-type': 'text/x-shellscript; charset=utf-8', 'cache-control': 'no-store' }, res._cors || COMMON_CORS));
      return res.end(sh);
    } catch (e) { return send(res, 404, { error: 'script indisponible' }); }
  }
  if (req.method === 'GET' && path === '/pont/installer') {
    const tok = String(u.searchParams.get('token') || '').trim();
    if (!boutiqueByPontToken(tok)) return send(res, 404, { error: 'Jeton inconnu' });
    const base = 'https://' + (req.headers.host || 'kingtools.fr');
    const sh = pontInstallerScript(base, tok);
    if (u.searchParams.get('format') === 'zip') {
      // .zip contenant le .command en mode 0755 -> double-clic du .zip = fichier executable (le double-clic marche).
      const zip = zipSingleFile('Installer-Pont-KINGSTON.command', sh, 0o100755);
      res.writeHead(200, Object.assign({ 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="Installer-Pont-KINGSTON.zip"' }, res._cors || COMMON_CORS));
      return res.end(zip);
    }
    res.writeHead(200, Object.assign({ 'content-type': 'text/x-shellscript; charset=utf-8', 'content-disposition': 'attachment; filename="Installer-Pont-KINGSTON.command"' }, res._cors || COMMON_CORS));
    return res.end(sh);
  }

  // ---- Resolution d'un code d'installation (PUBLIC) : un nouveau Pi tape son code -> recoit le jeton de sa boutique.
  if (req.method === 'GET' && path === '/api/pont/resolve') {
    const code = String(u.searchParams.get('code') || '').trim().toUpperCase().replace(/\s+/g, '');
    const rk = 'pontcode:' + clientIp(req);
    if (ktRateOver(rk, 8, 15 * 60 * 1000)) return send(res, 429, { ok: false, error: 'Trop d\'essais. Réessaie dans 15 minutes.' });
    const bId = boutiqueByInstallCode(code);
    if (!bId) { ktRateHit(rk, 8, 15 * 60 * 1000); return send(res, 404, { ok: false, error: 'Code inconnu' }); }
    return send(res, 200, { ok: true, boutiqueId: bId, label: (boutiques[bId].label || bId), token: pontTokenFor(bId) });
  }

  // ---- Pont de paiement : appairage initie par le pont (routes publiques) ----
  // Le pont s'annonce avec son deviceId ; le serveur lui donne un code court a saisir dans Kingtools.
  if (req.method === 'POST' && path === '/api/pont/hello') {
    let b = {}; try { b = await readJson(req); } catch (e) {}
    const id = String((b && b.deviceId) || '').trim();
    if (!id) return send(res, 400, { error: 'deviceId requis' });
    let dev = pontDevices[id];
    if (!dev) { dev = pontDevices[id] = { code: genShortCode(), boutiqueId: null, ip: '', tcpPort: 8888, lastSeen: Date.now() }; persist(); }
    dev.lastSeen = Date.now();
    // AUTO-APPAIRAGE LIBRE-SERVICE : si le pont porte un jeton de boutique valide, il s'appaire TOUT SEUL (zero action admin).
    const tokBoutique = boutiqueByPontToken(b && b.setupToken);
    if (tokBoutique && dev.boutiqueId !== tokBoutique) {
      dev.boutiqueId = tokBoutique;
      for (const k of Object.keys(pontDevices)) { if (pontDevices[k] !== dev && pontDevices[k].boutiqueId === tokBoutique) delete pontDevices[k]; } // un seul pont par boutique
    }
    if (dev.boutiqueId) { // le pont remonte l'IP du terminal qu'il a detecte tout seul -> on la memorise (auto-cicatrisant)
      if (typeof (b && b.terminalIp) === 'string' && b.terminalIp.trim()) dev.ip = b.terminalIp.trim();
      if (b && b.terminalPort) dev.tcpPort = parseInt(b.terminalPort, 10) || dev.tcpPort;
    }
    persist();
    return send(res, 200, { claimed: !!dev.boutiqueId, code: dev.code, boutique: dev.boutiqueId || null, terminalIp: dev.ip || '', terminalPort: dev.tcpPort || 8888 });
  }
  if (req.method === 'GET' && path === '/api/pont/poll') {
    const dev = pontDevices[req.headers['x-pont-device'] || ''];
    if (!dev || !dev.boutiqueId) return send(res, 401, { error: 'Pont non appaire' });
    dev.lastSeen = Date.now(); const bId = dev.boutiqueId;
    const q = pontCmds[bId] || (pontCmds[bId] = []);
    const cmd = q.find((c) => c.status === 'pending');
    if (cmd) { cmd.status = 'sent'; cmd.sentAt = Date.now(); return send(res, 200, { command: { id: cmd.id, amount: cmd.amount, ref: cmd.ref } }); }
    return send(res, 200, { command: null });
  }
  if (req.method === 'POST' && path === '/api/pont/result') {
    const dev = pontDevices[req.headers['x-pont-device'] || ''];
    if (!dev || !dev.boutiqueId) return send(res, 401, { error: 'Pont non appaire' });
    dev.lastSeen = Date.now(); const bId = dev.boutiqueId;
    let b = {}; try { b = await readJson(req); } catch (e) {}
    const cmd = (pontCmds[bId] || []).find((c) => c.id === (b && b.id));
    if (cmd) { cmd.status = 'done'; cmd.approved = !!(b && b.approved); cmd.codeReponse = (b && b.codeReponse) || null; cmd.echec = (b && b.echec) || null; cmd.doneAt = Date.now(); }
    return send(res, 200, { ok: true });
  }

  // ---- Borne (kiosque client, public) : paiement carte via le MEME relais que la caisse ----
  // La borne n'a pas de session : endpoints publics, mais on n'agit que si un pont est appaire
  // a la boutique (sinon rien). Cela ne fait qu'afficher un montant sur le TPE : aucun fonds ne
  // bouge sans une vraie carte presentee au terminal.
  if (req.method === 'POST' && path === '/api/borne/pay') {
    let b = {}; try { b = await readJson(req); } catch (e) {}
    const bId = String((b && b.boutiqueId) || 'aix');
    if (!boutiques[bId]) return send(res, 404, { error: 'Boutique inconnue' });
    const amount = Math.round(Number(b && b.amount) * 100) / 100;
    if (!(amount > 0)) return send(res, 400, { error: 'Montant invalide' });
    if (!pontPaired(bId)) return send(res, 200, { commandId: null, pontPaired: false, pontOnline: false });
    const q = pontCmds[bId] || (pontCmds[bId] = []);
    const cmd = { id: pontCmdSeq++, amount: amount, ref: String((b && b.ref) || 'BORNE-' + Date.now()), status: 'pending', ts: Date.now() };
    q.push(cmd);
    pontCmds[bId] = q.filter((c) => Date.now() - c.ts < 180000);
    return send(res, 200, { commandId: cmd.id, pontPaired: true, pontOnline: pontOnline(bId) });
  }
  const mBorneCmd = path.match(/^\/api\/borne\/cmd\/(\d+)$/);
  if (req.method === 'GET' && mBorneCmd) {
    const cid = parseInt(mBorneCmd[1], 10);
    let found = null;
    for (const id of Object.keys(pontCmds)) { const c = (pontCmds[id] || []).find((x) => x.id === cid); if (c) { found = c; break; } }
    if (!found) return send(res, 404, { error: 'Commande inconnue (expiree ?)' });
    return send(res, 200, { id: found.id, status: found.status, approved: !!found.approved, codeReponse: found.codeReponse || null, echec: found.echec || null });
  }

  if (req.method === 'POST' && path === '/api/borne/receipt-email') {
    var bb = await readJson(req);
    var fnum = (bb && bb.facture ? String(bb.facture) : '').trim();
    var bemail = (bb && bb.email ? String(bb.email) : '').trim();
    if (!ktValidEmail(bemail)) return send(res, 400, { error: 'Adresse email invalide.' });
    var binv = invoices.find(function (i) { return i.num === fnum; });
    if (!binv) return send(res, 404, { error: 'Facture introuvable.' });
    if (binv.source !== 'borne') return send(res, 403, { error: 'Non autorise.' });
    if (Date.now() - new Date(binv.date).getTime() > 30 * 60 * 1000) return send(res, 410, { error: 'Facture trop ancienne.' });
    if ((binv._mailCount || 0) >= 3) return send(res, 429, { error: 'Limite atteinte.' });
    binv._mailCount = (binv._mailCount || 0) + 1;
    var ber = await sendInvoiceEmail(bemail, binv);
    if (!ber.ok) return send(res, (ber.code === 'NO_KEY' || ber.code === 'NO_FROM') ? 503 : 502, { error: ber.error });
    return send(res, 200, { ok: true });
  }

  // Authentification (prototype : un jeton -> un utilisateur avec role + boutique)
  const user = PG ? await PG.contextFromToken(req.headers['x-comptoir-token']) : sessionUser(req.headers['x-comptoir-token']);
  if (!user) return send(res, 401, { error: 'Session expirée ou invalide — reconnecte-toi.' });
  res._hideSupplier=user.role!=='admin';

  // ---- Comptes VENDEURS : les onglets non autorises sont bloques ICI aussi, pas seulement caches a l'ecran ----
  if (user.kind === 'vendeur') {
    const needTabs = vendeurTabsForPath(req.method, path);
    if (needTabs && !needTabs.some(function (t) { return (user.tabs || []).indexOf(t) >= 0; })) {
      return send(res, 403, { error: 'Accès non autorisé pour ce compte vendeur.' });
    }
  }

  try {
    // KT_DURCI : deconnexion reelle — le jeton de session est detruit cote serveur.
    if (req.method === 'POST' && path === '/api/logout') {
      const tk = String(req.headers['x-comptoir-token'] || '');
      if (tk && Object.prototype.hasOwnProperty.call(sessions, tk)) { delete sessions[tk]; persist(); }
      return send(res, 200, { ok: true });
    }
    // ---- Boutique ACTIVE d'un compte multi-boutiques (franchise, ou vendeur rattache a plusieurs) ----
    if (req.method === 'POST' && path === '/api/session/boutique') {
      if (!(user.kind === 'franchise' || user.kind === 'vendeur') || !Array.isArray(user.boutiques)) return send(res, 400, { error: 'Réservé aux comptes multi-boutiques' });
      const sb = await readJson(req);
      const sbId = String((sb && sb.boutiqueId) || '').trim().toLowerCase();
      if (user.boutiques.indexOf(sbId) < 0 || !boutiques[sbId]) return send(res, 403, { error: 'Boutique non associée à ce compte' });
      user.boutiqueId = sbId;   // user EST l'objet session vivant -> persiste avec les sessions
      persist();
      return send(res, 200, { ok: true, boutiqueId: sbId, label: (boutiques[sbId].label || sbId) });
    }

    // ---------------- Gestion des comptes : franchises (admin) + vendeurs (admin / franchise / boutique) ----------------
    const canManageSellers = user.role === 'admin' || (user.role === 'manager' && user.kind !== 'vendeur');
    const sellerScope = user.role === 'admin' ? null : (user.kind === 'franchise' ? cleanBoutiqueList(user.boutiques) : [user.boutiqueId]);
    const inScope = (bqs) => !sellerScope || (bqs.length > 0 && bqs.every((b) => sellerScope.indexOf(b) >= 0));

    if (req.method === 'GET' && path === '/api/accounts') {
      if (!canManageSellers) return send(res, 403, { error: 'Réservé aux gérants' });
      const isAdm = user.role === 'admin';
      const out = { tabs: SELLER_TABS, sellers: [] };
      if (isAdm) out.franchisees = Object.keys(franchisees).map((k) => { const f = franchisees[k]; return { id: k, name: f.name || k, email: f.email || '', boutiques: cleanBoutiqueList(f.boutiques), pending: !!f.mustChangePw }; });
      out.sellers = Object.keys(sellers).map((k) => { const s2 = sellers[k]; return { id: k, name: s2.name || k, email: s2.email || '', boutiques: cleanBoutiqueList(s2.boutiques), tabs: cleanTabList(s2.tabs), pending: !!s2.mustChangePw, createdBy: s2.createdBy || '' }; })
        .filter((s2) => isAdm || s2.boutiques.some((b) => sellerScope.indexOf(b) >= 0));
      return send(res, 200, out);
    }

    if (req.method === 'POST' && path === '/api/franchisees') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const b = await readJson(req);
      const name = String((b && b.name) || '').trim();
      if (!name) return send(res, 400, { error: 'Nom du franchisé requis' });
      const fid = slugAccountId((b && b.id) || name);
      if (!fid) return send(res, 400, { error: 'Identifiant de connexion invalide' });
      if (accountIdTaken(fid)) return send(res, 409, { error: 'Identifiant déjà pris : ' + fid });
      const bqs = cleanBoutiqueList(b && b.boutiques);
      if (!bqs.length) return send(res, 400, { error: 'Coche au moins une boutique' });
      const em = String((b && b.email) || '').trim();
      if (em && !ktValidEmail(em)) return send(res, 400, { error: 'E-mail invalide' });
      const tp = genTempPass();
      franchisees[fid] = { id: fid, name: name, email: em, boutiques: bqs, cred: makeStoredPass(tp), mustChangePw: true, createdAt: new Date().toISOString() };
      persist();
      return send(res, 201, { ok: true, franchisee: { id: fid, name: name, email: em, boutiques: bqs }, tempPassword: tp });
    }
    { const mFr = /^\/api\/franchisees\/([A-Za-z0-9_-]+)(\/reset-password)?$/.exec(path);
      if (mFr) {
        if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
        const fid = mFr[1].toLowerCase();
        const rec = franchisees[fid];
        if (!rec) return send(res, 404, { error: 'Compte franchisé inconnu' });
        if (req.method === 'POST' && mFr[2]) {
          const tp = genTempPass();
          rec.cred = makeStoredPass(tp); rec.mustChangePw = true;
          killKindSessions('franchise', fid); persist();
          return send(res, 200, { ok: true, tempPassword: tp });
        }
        if (req.method === 'PUT' && !mFr[2]) {
          const b = await readJson(req);
          if (b && b.name != null) { const nn = String(b.name).trim(); if (!nn) return send(res, 400, { error: 'Nom requis' }); rec.name = nn; }
          if (b && b.email != null) { const em = String(b.email).trim(); if (em && !ktValidEmail(em)) return send(res, 400, { error: 'E-mail invalide' }); rec.email = em; }
          if (b && b.boutiques != null) { const bqs = cleanBoutiqueList(b.boutiques); if (!bqs.length) return send(res, 400, { error: 'Coche au moins une boutique' }); rec.boutiques = bqs; }
          refreshKindSessions('franchise', fid, rec); persist();
          return send(res, 200, { ok: true, franchisee: { id: fid, name: rec.name, email: rec.email || '', boutiques: cleanBoutiqueList(rec.boutiques) } });
        }
        if (req.method === 'DELETE' && !mFr[2]) {
          delete franchisees[fid]; killKindSessions('franchise', fid); persist();
          return send(res, 200, { ok: true });
        }
        return send(res, 405, { error: 'Méthode non autorisée' });
      } }

    if (req.method === 'POST' && path === '/api/sellers') {
      if (!canManageSellers) return send(res, 403, { error: 'Réservé aux gérants' });
      const b = await readJson(req);
      const name = String((b && b.name) || '').trim();
      if (!name) return send(res, 400, { error: 'Nom du vendeur requis' });
      const sid = slugAccountId((b && b.id) || name);
      if (!sid) return send(res, 400, { error: 'Identifiant de connexion invalide' });
      if (accountIdTaken(sid)) return send(res, 409, { error: 'Identifiant déjà pris : ' + sid });
      const bqs = cleanBoutiqueList(b && b.boutiques && b.boutiques.length ? b.boutiques : (sellerScope || []));
      if (!bqs.length) return send(res, 400, { error: 'Coche au moins une boutique' });
      if (!inScope(bqs)) return send(res, 403, { error: 'Boutique hors de ton périmètre' });
      const em = String((b && b.email) || '').trim();
      if (em && !ktValidEmail(em)) return send(res, 400, { error: 'E-mail invalide' });
      const tabs = cleanTabList(b && b.tabs);
      const tp = genTempPass();
      sellers[sid] = { id: sid, name: name, email: em, boutiques: bqs, tabs: tabs, cred: makeStoredPass(tp), mustChangePw: true, createdAt: new Date().toISOString(), createdBy: user.role === 'admin' ? 'admin' : (user.kind === 'franchise' ? ('franchisé ' + (user.uname || '')) : ('boutique ' + user.boutiqueId)) };
      persist();
      return send(res, 201, { ok: true, seller: { id: sid, name: name, email: em, boutiques: bqs, tabs: tabs }, tempPassword: tp });
    }
    { const mSl = /^\/api\/sellers\/([A-Za-z0-9_-]+)(\/reset-password)?$/.exec(path);
      if (mSl) {
        if (!canManageSellers) return send(res, 403, { error: 'Réservé aux gérants' });
        const sid = mSl[1].toLowerCase();
        const rec = sellers[sid];
        if (!rec) return send(res, 404, { error: 'Compte vendeur inconnu' });
        if (!inScope(cleanBoutiqueList(rec.boutiques))) return send(res, 403, { error: 'Ce vendeur dépend d\'une boutique hors de ton périmètre' });
        if (req.method === 'POST' && mSl[2]) {
          const tp = genTempPass();
          rec.cred = makeStoredPass(tp); rec.mustChangePw = true;
          killKindSessions('vendeur', sid); persist();
          return send(res, 200, { ok: true, tempPassword: tp });
        }
        if (req.method === 'PUT' && !mSl[2]) {
          const b = await readJson(req);
          if (b && b.name != null) { const nn = String(b.name).trim(); if (!nn) return send(res, 400, { error: 'Nom requis' }); rec.name = nn; }
          if (b && b.email != null) { const em = String(b.email).trim(); if (em && !ktValidEmail(em)) return send(res, 400, { error: 'E-mail invalide' }); rec.email = em; }
          if (b && b.boutiques != null) { const bqs = cleanBoutiqueList(b.boutiques); if (!bqs.length) return send(res, 400, { error: 'Coche au moins une boutique' }); if (!inScope(bqs)) return send(res, 403, { error: 'Boutique hors de ton périmètre' }); rec.boutiques = bqs; }
          if (b && b.tabs != null) rec.tabs = cleanTabList(b.tabs);
          refreshKindSessions('vendeur', sid, rec); persist();
          return send(res, 200, { ok: true, seller: { id: sid, name: rec.name, email: rec.email || '', boutiques: cleanBoutiqueList(rec.boutiques), tabs: cleanTabList(rec.tabs) } });
        }
        if (req.method === 'DELETE' && !mSl[2]) {
          delete sellers[sid]; killKindSessions('vendeur', sid); persist();
          return send(res, 200, { ok: true });
        }
        return send(res, 405, { error: 'Méthode non autorisée' });
      } }

    if (req.method === 'POST' && path === '/api/facture/email') {
      var bMail = await readJson(req);
      var numMail = (bMail && bMail.num ? String(bMail.num) : '').trim();
      var emailMail = (bMail && bMail.email ? String(bMail.email) : '').trim();
      if (!ktValidEmail(emailMail)) return send(res, 400, { error: 'Adresse email invalide.' });
      var invMail = invoices.find(function (i) { return i.num === numMail; });
      if (!invMail) return send(res, 404, { error: 'Facture introuvable.' });
      if (user.role !== 'admin' && invMail.boutiqueId !== user.boutiqueId) return send(res, 403, { error: 'Non autorisé.' });
      var erMail = await sendInvoiceEmail(emailMail, invMail);
      if (!erMail.ok) return send(res, (erMail.code === 'NO_KEY' || erMail.code === 'NO_FROM') ? 503 : 502, { error: erMail.error });
      return send(res, 200, { ok: true, sentTo: emailMail });
    }
    // ---- Supervision des ponts TPE (onglet « Ponts TPE ») : etat en direct par boutique ----
    if (req.method === 'GET' && path === '/api/ponts') {
      var pIds = boutiqueIds(); if (user.role !== 'admin') pIds = pIds.filter(function (id) { return id === user.boutiqueId; });
      var pList = pIds.map(function (id) {
        var pb = boutiques[id] || {};
        var pd = pontDeviceForBoutique(id);
        return { id: id, label: (pb.label || id), paired: !!pd, online: pontOnline(id), lastSeenMs: (pd && pd.lastSeen) ? (Date.now() - pd.lastSeen) : null, terminalIp: (pd && pd.ip) || '', terminalPort: (pd && pd.tcpPort) || null, code: (pd && pd.code) || null, installCode: installCodeFor(id) };
      });
      pList.sort(function (a, b) { var ra = a.online ? 2 : (a.paired ? 0 : 1); var rb = b.online ? 2 : (b.paired ? 0 : 1); return ra - rb; });
      return send(res, 200, { role: user.role, count: pList.length, online: pList.filter(function (x) { return x.online; }).length, ponts: pList });
    }

    if (req.method === 'GET' && path === '/api/royalties') {
      var rym = (u.searchParams.get('ym') || '').trim(); if(!rym){ var dN=new Date(); rym=dN.getFullYear()+'-'+('0'+(dN.getMonth()+1)).slice(-2); }
      var rids = boutiqueIds(); if (user.role !== 'admin') rids = rids.filter(function(id){ return id===user.boutiqueId; });
      // Paiements en ligne : relecture rapide des commandes kingbase ouvertes (bornee a 4 s, la page n'attend jamais le site).
      await royWithin(Promise.all(rids.map(function(id){ return royRefreshBoutique(id, 60000); })), 4000);
      var rlist = rids.map(function(id){ var b=boutiques[id]||{}; var am=royaltiesAmount(rym, id); var rec=royaltiesRec(rym,id); var inv=royActiveInvoice(id, rym); var od=royOverdue(id); return { id:id, label:(b.label||id), rate:am.rate, caHT:am.caHT, royalty:am.ht, royaltyAuto:am.auto, override:am.override, invoice: inv ? royPublicView(inv) : null, status:(inv&&royPaid(inv))?'valide':rec.status, declaredAt:rec.declaredAt||null, validatedAt:rec.validatedAt||(inv&&inv.regleeAt)||null, paidOnline:rec.paidOnline||null, noBlock:rec.noBlock||null, autoApplies:royAutoApplies(rym), closed: rym < royCurrentYm(), ttcDue: royTtcOf(am.ht), selfPay: !!(!inv && rym < royCurrentYm() && !royAutoApplies(rym) && rec.status==='a_payer' && am.ht > 0 && proPushConfigured()), received: rec.received||null, dueAt:(royAutoApplies(rym)?new Date(royDueMs(rym)).toISOString():null), blockedBy: od ? { num:od.num, ym:od.ym, mois:royMonthLabel(od.ym), ttc:od.ttc, echeance:od.echeance } : null, manualBlocked: proManualBlockedFor({ role:'manager', boutiqueId:id }), emails: user.role==='admin' ? royRecipients(id) : undefined }; });
      var rtot = rlist.reduce(function(a,x){ a.caHT+=x.caHT; a.royalties+=x.royalty; if(x.status==='valide')a.encaisse+=x.royalty; else a.attente+=x.royalty; return a; }, {caHT:0,royalties:0,encaisse:0,attente:0});
      Object.keys(rtot).forEach(function(k){ rtot[k]=Math.round(rtot[k]*100)/100; });
      return send(res, 200, { role:user.role, ym:rym, boutiques:rlist, totals:rtot, auto: royAutoPublic() });
    }
    // Detail du calcul des royalties d'un mois : reconciliation TTC brut -> avoirs -> net -> CA HT.
    // Admin : n'importe quelle boutique ; manager : uniquement la sienne (transparence des deux cotes).
    if (req.method === 'GET' && path === '/api/royalties/detail') {
      var dym = String(u.searchParams.get('ym') || '').trim();
      if (!/^\d{4}-\d{2}$/.test(dym)) return send(res, 400, { error: 'Mois invalide (AAAA-MM).' });
      var dbid = user.role === 'admin' ? String(u.searchParams.get('boutique') || '') : user.boutiqueId;
      if (!boutiques[dbid]) return send(res, 404, { error: 'Boutique inconnue.' });
      var drows = [], dbrut = 0, davoirs = 0, dht = 0;
      invoices.forEach(function (inv) {
        if (inv.boutiqueId !== dbid) return;
        if (parisYM(inv.date) !== dym) return;
        var h = invoiceHT(inv);
        var t = Number(inv.total) || 0;
        dht += h;
        var estAvoir = !!(inv.avoirDe || t < 0);
        if (estAvoir) davoirs += t; else dbrut += t;
        drows.push({ numero: inv.num, date: inv.date, totalTTC: Math.round(t * 100) / 100, ht: Math.round(h * 100) / 100, avoir: estAvoir });
      });
      drows.sort(function (a, b) { return a.date < b.date ? -1 : 1; });
      var drate = royaltiesRateFor(dbid);
      var dca = Math.round(dht * 100) / 100;
      var dam = royaltiesAmount(dym, dbid);
      return send(res, 200, {
        ym: dym, boutiqueId: dbid, label: (boutiques[dbid].label || dbid),
        bruteTTC: Math.round(dbrut * 100) / 100, avoirsTTC: Math.round(davoirs * 100) / 100,
        netTTC: Math.round((dbrut + davoirs) * 100) / 100, caHT: dca,
        rate: drate, royalty: Math.round(dca * drate) / 100,
        montantRetenu: dam.ht, override: dam.override, invoice: dam.invoice,
        nbVentes: drows.filter(function (r) { return !r.avoir; }).length,
        nbAvoirs: drows.filter(function (r) { return r.avoir; }).length,
        factures: drows.slice(0, 2000),
      });
    }
    if (req.method === 'POST' && path === '/api/royalties/rate') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Action reservee a l administrateur.' });
      var rrb = await readJson(req); var rrid=String((rrb&&rrb.boutiqueId)||''); var rrate=Math.max(0,Math.min(100,Number(rrb&&rrb.rate)||0));
      if(!boutiques[rrid]) return send(res, 404, { error: 'Boutique inconnue.' });
      royaltiesRates[rrid]=rrate; persist();
      return send(res, 200, { ok:true });
    }
    if (req.method === 'POST' && path === '/api/royalties/declare') {
      var rdb = await readJson(req); var rdym=String((rdb&&rdb.ym)||''); var rdid=String((rdb&&rdb.boutiqueId)||'');
      if (user.role !== 'admin' && rdid !== user.boutiqueId) return send(res, 403, { error: 'Non autorise.' });
      if(!boutiques[rdid]) return send(res, 404, { error: 'Boutique inconnue.' });
      if (user.role !== 'admin' && royAutoApplies(rdym)) return send(res, 409, { error: 'Pour ce mois, la redevance se règle en ligne : utilise le bouton « Payer ma redevance ».' });
      royaltiesSetStatus(rdym, rdid, { status:'declare', declaredAt:new Date().toISOString() });
      return send(res, 200, { ok:true });
    }
    if (req.method === 'POST' && path === '/api/royalties/status') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Action reservee a l administrateur.' });
      var rsb = await readJson(req); var rsst=String((rsb&&rsb.status)||'a_payer'); if(['a_payer','declare','valide'].indexOf(rsst)<0) rsst='a_payer';
      var rpatch={status:rsst}; if(rsst==='a_payer'){rpatch.declaredAt=null;rpatch.validatedAt=null;} if(rsst==='valide'){rpatch.validatedAt=new Date().toISOString();} if(rsst==='declare'){rpatch.validatedAt=null;}
      if (rsst!=='valide') rpatch.paidOnline=null;
      royaltiesSetStatus(String((rsb&&rsb.ym)||''), String((rsb&&rsb.boutiqueId)||''), rpatch);
      if (rsst==='valide') { var rsInv=royActiveInvoice(String((rsb&&rsb.boutiqueId)||''), String((rsb&&rsb.ym)||'')); if (rsInv) royCancelPayOrder(rsInv, 'réception validée à la main par ' + (user.name||'admin')).catch(function(){}); }
      return send(res, 200, { ok:true });
    }
    // Ajustement EXCEPTIONNEL du montant du mois (admin) : montant HT retenu + motif obligatoire, trace dans le JET.
    // ht = null -> retour au calcul automatique. Impossible une fois la facture du mois emise (montant fige -> avoir).
    if (req.method === 'POST' && path === '/api/royalties/override') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Action réservée à l\'administrateur.' });
      var rob = await readJson(req);
      var roYm = String((rob&&rob.ym)||'').trim(); var roId = String((rob&&rob.boutiqueId)||'').trim();
      if (!/^\d{4}-\d{2}$/.test(roYm)) return send(res, 400, { error: 'Mois invalide (AAAA-MM).' });
      if (!boutiques[roId]) return send(res, 404, { error: 'Boutique inconnue.' });
      var roInv = royActiveInvoice(roId, roYm);
      if (roInv) return send(res, 409, { error: 'La facture ' + roInv.num + ' est déjà émise pour ce mois : le montant est figé. Émets un avoir pour la corriger.' });
      var roMotif = String((rob&&rob.motif)||'').trim();
      var roAuto = Math.round(royaltiesCaHT(roId, roYm) * royaltiesRateFor(roId)) / 100;
      var roBy = user.name || 'admin', roAt = new Date().toISOString();
      if (rob && (rob.ht === null || rob.ht === '')) {   // retour au calcul automatique
        var roPrev = royaltiesOverride(roYm, roId);
        royaltiesSetStatus(roYm, roId, { override: null });
        if (roPrev) logFiscalEvent('ROYALTIES_AJUSTEMENT_ANNULE', roId, { mois: roYm, calcule: roAuto, ancienRetenu: roPrev.ht, motif: roMotif, par: roBy });
        return send(res, 200, { ok:true, override: null, royalty: roAuto });
      }
      var roHt = Number(rob && rob.ht);
      if (!isFinite(roHt) || roHt < 0) return send(res, 400, { error: 'Montant HT invalide.' });
      roHt = Math.round(roHt * 100) / 100;
      if (roMotif.length < 3) return send(res, 400, { error: 'Motif obligatoire (3 caractères minimum) pour ajuster le montant.' });
      var roOv = { ht: roHt, auto: roAuto, motif: roMotif, by: roBy, at: roAt };
      royaltiesSetStatus(roYm, roId, { override: roOv });
      logFiscalEvent('ROYALTIES_AJUSTEMENT', roId, { mois: roYm, calcule: roAuto, retenu: roHt, motif: roMotif, par: roBy });
      return send(res, 200, { ok:true, override: roOv, royalty: roHt });
    }

    // ================== FACTURATION DES ROYALTIES (factures scellees ROY-AAAA-NNNN) ==================
    // Liste des factures de redevance. Admin : tout le reseau ; boutique / franchise / vendeur : ses boutiques.
    if (req.method === 'GET' && path === '/api/royalties/invoices') {
      var rfYm = String(u.searchParams.get('ym')||'').trim();
      var rfBq = String(u.searchParams.get('boutique')||'').trim();
      var rfAl = royAllowedBoutiques(user);
      var rfList = royaltyInvoices.filter(function(r){
        if (rfAl !== null && rfAl.indexOf(r.boutiqueId) < 0) return false;
        if (rfYm && r.ym !== rfYm) return false;
        if (rfBq && r.boutiqueId !== rfBq) return false;
        return true;
      }).map(royPublicView);
      rfList.sort(function(a,b){ return a.date < b.date ? 1 : -1; });
      var rfManque = royEntrepriseManque();
      return send(res, 200, { role:user.role, invoices:rfList, chainOk: royVerifyChain(), entrepriseOk: rfManque.length === 0, entrepriseManque: rfManque });
    }
    // Donnees completes d'UNE facture de redevance (pour la facture imprimable cote client).
    if (req.method === 'GET' && path === '/api/royalties/invoice') {
      var rvNum = String(u.searchParams.get('num')||'').trim();
      var rvRec = royaltyInvoices.find(function(r){ return r.num === rvNum; });
      if (!rvRec) return send(res, 404, { error:'Facture introuvable.' });
      if (!royCanSee(user, rvRec)) return send(res, 403, { error:'Hors de vos boutiques.' });
      var rvView = royPublicView(rvRec);
      rvView.seller = rvRec.seller; rvView.buyer = rvRec.buyer; rvView.moisLabel = royMonthLabel(rvRec.ym); rvView.hash = rvRec.hash;
      return send(res, 200, rvView);
    }
    // Generation A LA DEMANDE (admin) : base = CA HT du mois calcule automatiquement, ajustable a la main
    // avec MOTIF OBLIGATOIRE (les deux montants restent traces). Taux de la boutique FIGE a l'emission.
    // TVA 20 % — echeance a 30 jours — immuable ensuite (correction par avoir uniquement).
    if (req.method === 'POST' && path === '/api/royalties/invoice') {
      if (user.role !== 'admin') return send(res, 403, { error:'Action réservée à l\'administrateur.' });
      var rgB = await readJson(req);
      var rgR = royIssueInvoice({ ym: rgB && rgB.ym, bId: rgB && rgB.boutiqueId, base: rgB && rgB.base, montant: rgB && rgB.montant, motif: rgB && rgB.motif, by: user.name || 'admin' });
      if (rgR.status !== 201) return send(res, rgR.status, { error: rgR.error, manque: rgR.manque, num: rgR.num });
      // Regime automatique : lien de paiement kingbase + e-mail a la boutique (en tache de fond, la reponse n'attend pas le site).
      if (royPaid(rgR.rec)) royMarkIssuedAsPaid(rgR.rec);
      else if (royAutoApplies(rgR.rec.ym)) { (async function(){ await royEnsurePayOrder(rgR.rec); await royNotifyInvoice(rgR.rec); })().catch(function(){}); }
      return send(res, 201, { ok:true, invoice: royPublicView(rgR.rec) });
    }
    // AVOIR sur une facture de redevance : l'original passe « annulée » (trace), l'avoir est scelle a son tour.
    if (req.method === 'POST' && path === '/api/royalties/invoice/avoir') {
      if (user.role !== 'admin') return send(res, 403, { error:'Action réservée à l\'administrateur.' });
      var raB = await readJson(req);
      var raNum = String((raB&&raB.num)||'').trim();
      var raMotif = String((raB&&raB.motif)||'').trim();
      if (raMotif.length < 3) return send(res, 400, { error:'Motif obligatoire (3 caractères minimum) pour émettre un avoir.' });
      var raOrig = royaltyInvoices.find(function(r){ return r.num === raNum; });
      if (!raOrig) return send(res, 404, { error:'Facture introuvable.' });
      if (raOrig.type !== 'facture') return send(res, 400, { error:'Un avoir ne peut viser qu\'une facture.' });
      if (raOrig.status === 'annulee') return send(res, 409, { error:'Cette facture est déjà annulée par l\'avoir '+(raOrig.avoirNum||'')+'.' });
      var raDate = new Date();
      var raSeq = ++roySeq;
      var raNewNum = 'ROY-' + raDate.getFullYear() + '-' + String(raSeq).padStart(4,'0');
      var raRec = royCreate({
        seq: raSeq, num: raNewNum, type: 'avoir', boutiqueId: raOrig.boutiqueId, ym: raOrig.ym,
        baseAuto: -raOrig.baseRetenue, baseRetenue: -raOrig.baseRetenue, motif: raMotif, rate: raOrig.rate,
        ht: -raOrig.ht, tva: -raOrig.tva, ttc: -raOrig.ttc, tvaRate: 0.20,
        date: raDate.toISOString(), echeance: raDate.toISOString(),
        seller: raOrig.seller, buyer: raOrig.buyer,
        avoirDe: raOrig.num, prevHash: royLastHash, htAuto: (typeof raOrig.htAuto === 'number' ? -raOrig.htAuto : undefined),
      }, { status: 'emise', par: user.name || 'admin' });
      raOrig.status = 'annulee'; raOrig.annuleeAt = raDate.toISOString(); raOrig.avoirNum = raNewNum;
      logFiscalEvent('AVOIR_ROYALTIES', raOrig.boutiqueId, { numero: raNewNum, factureOrigine: raOrig.num, mois: raOrig.ym, motif: raMotif, ht: -raOrig.ht, ttc: -raOrig.ttc, par: user.name || 'admin' });
      royCancelPayOrder(raOrig, 'avoir ' + raNewNum).catch(function(){});
      return send(res, 201, { ok:true, invoice: royPublicView(raRec), origine: royPublicView(raOrig) });
    }
    // Suivi de reglement : émise <-> réglée (jamais sur une facture annulee ni sur un avoir).
    if (req.method === 'POST' && path === '/api/royalties/invoice/status') {
      if (user.role !== 'admin') return send(res, 403, { error:'Action réservée à l\'administrateur.' });
      var rsB2 = await readJson(req);
      var rsNum = String((rsB2&&rsB2.num)||'').trim();
      var rsSt = String((rsB2&&rsB2.status)||'');
      if (['emise','reglee'].indexOf(rsSt) < 0) return send(res, 400, { error:'Statut invalide (emise | reglee).' });
      var rsRec = royaltyInvoices.find(function(r){ return r.num === rsNum; });
      if (!rsRec) return send(res, 404, { error:'Facture introuvable.' });
      if (rsRec.type !== 'facture') return send(res, 400, { error:'Le statut ne se change que sur une facture (pas un avoir).' });
      if (rsRec.status === 'annulee') return send(res, 409, { error:'Facture annulée par avoir — statut figé.' });
      if (rsSt === 'reglee') { rsRec.status='reglee'; rsRec.regleeAt=new Date().toISOString(); rsRec.regleePar=user.name||'admin'; royCancelPayOrder(rsRec, 'réglée à la main par ' + (user.name||'admin')).catch(function(){}); }
      else { rsRec.status='emise'; rsRec.regleeAt=null; rsRec.regleePar=null; }
      logFiscalEvent('ROYALTIES_REGLEMENT', rsRec.boutiqueId, { numero: rsRec.num, statut: rsSt, par: user.name || 'admin' });
      return send(res, 200, { ok:true, invoice: royPublicView(rsRec) });
    }
    // ---- Paiement EN LIGNE d'une facture de redevance (kingbase.fr) : cree / reprend la commande et renvoie le lien ----
    if (req.method === 'POST' && path === '/api/royalties/pay') {
      var rpB = await readJson(req) || {};
      var rpNum = String(rpB.num||'').trim(), rpRec = null;
      if (rpNum) {
        rpRec = royaltyInvoices.find(function(r){ return r.num === rpNum; });
        if (!rpRec) return send(res, 404, { error:'Facture introuvable.' });
        if (!royCanSee(user, rpRec)) return send(res, 403, { error:'Hors de vos boutiques.' });
      } else {
        // Paiement direct d'un mois deja du sans facture : la facture est emise au clic, puis la commande kingbase est creee.
        var rpYm = String(rpB.ym||'').trim(), rpId = String(rpB.boutiqueId||'').trim();
        var rpChk = roySelfPayCheck(user, rpYm, rpId);
        if (!rpChk.ok) return send(res, rpChk.status, { error: rpChk.error, code: rpChk.code });
        rpRec = royActiveInvoice(rpId, rpYm);
        if (!rpRec) {
          if (!proPushConfigured()) return send(res, 503, { error:'Paiement en ligne indisponible pour le moment.', code:'NO_CREDS' });
          var rpIss = royIssueInvoice({ ym: rpYm, bId: rpId, by: (user.name || rpId) + ' (paiement en ligne)', payMode: 'en_ligne' });
          if (rpIss.status !== 201) return send(res, rpIss.status, { error: rpIss.code === 'ENTREPRISE' ? 'Paiement en ligne indisponible pour le moment (facture impossible à émettre) : préviens le réseau.' : rpIss.error, code: rpIss.code });
          rpRec = rpIss.rec;
          royLog('invoice_selfpay', rpRec, royMoneyFr(rpRec.ttc) + ' TTC · émise au clic « Payer ma redevance » (' + (user.name || user.role) + ')');
        }
      }
      var rpR = await royEnsurePayOrder(rpRec, { maxAgeMs: 5000 });
      if (!rpR.ok) return send(res, rpR.code === 'PAID' ? 409 : (rpR.code === 'NOT_PAYABLE' ? 400 : 503), { error: rpR.error, code: rpR.code, invoice: royPublicView(rpRec) });
      return send(res, 200, { ok:true, url: rpR.url, orderId: rpR.orderId, invoice: royPublicView(rpRec) });
    }
    // « ✅ Paiement reçu » (admin) : { ym, boutiqueId } ; { on:false } pour annuler.
    if (req.method === 'POST' && path === '/api/royalties/received') {
      if (user.role !== 'admin') return send(res, 403, { error:'Action réservée à l\'administrateur.' });
      var rvB = await readJson(req) || {};
      var rvR = (rvB.on === false ? royUnreceive : royReceive)(String(rvB.ym||'').trim(), String(rvB.boutiqueId||'').trim(), user.name || 'admin');
      var rvSt = rvR.status; delete rvR.status;
      return send(res, rvSt, rvR);
    }
    // ---- Reglage + suivi du regime automatique (admin) ----
    if (req.method === 'GET' && path === '/api/royalties/auto') {
      if (user.role !== 'admin') return send(res, 403, { error:'Action réservée à l\'administrateur.' });
      var raCfg = royAutoPublic();
      var raYm = String(u.searchParams.get('ym')||'').trim(); if (!/^\d{4}-\d{2}$/.test(raYm)) raYm = raCfg.nextYm;
      var raBlocked = boutiqueIds().map(function(id){ var od=royOverdue(id); return od ? { id:id, label:(boutiques[id]&&boutiques[id].label)||id, num:od.num, ym:od.ym, mois:royMonthLabel(od.ym), ttc:od.ttc, echeance:od.echeance } : null; }).filter(Boolean);
      return send(res, 200, { config: raCfg, previewYm: raYm, preview: royAutoPreview(raYm), blocked: raBlocked, log: royAutoLog.slice(-60).reverse(), entrepriseManque: royEntrepriseManque() });
    }
    if (req.method === 'POST' && path === '/api/royalties/auto') {
      if (user.role !== 'admin') return send(res, 403, { error:'Action réservée à l\'administrateur.' });
      var rcB = await readJson(req) || {};
      if (typeof rcB.enabled === 'boolean') royAuto.enabled = rcB.enabled;
      if (typeof rcB.block === 'boolean') royAuto.block = rcB.block;
      if (rcB.startYm != null) { if (!/^\d{4}-\d{2}$/.test(String(rcB.startYm))) return send(res, 400, { error:'Mois de départ invalide (AAAA-MM).' }); royAuto.startYm = String(rcB.startYm); }
      royAuto.updatedAt = new Date().toISOString(); royAuto.updatedBy = user.name || 'admin';
      royLog('config', null, 'automatique ' + (royAuto.enabled ? 'activé' : 'désactivé') + ' · blocage ' + (royAuto.block ? 'activé' : 'désactivé') + ' · depuis ' + royMonthLabel(royAuto.startYm) + ' · par ' + (user.name || 'admin'));
      logFiscalEvent('ROYALTIES_AUTOMATIQUE', null, { actif: royAuto.enabled, blocage: royAuto.block, depuis: royAuto.startYm, par: user.name || 'admin' });
      persist();
      return send(res, 200, { ok:true, config: royAutoPublic() });
    }
    if (req.method === 'POST' && path === '/api/royalties/auto/run') {
      if (user.role !== 'admin') return send(res, 403, { error:'Action réservée à l\'administrateur.' });
      var rrOut = await royAutoTick({ force: true });
      return send(res, 200, { ok:true, result: rrOut, config: royAutoPublic() });
    }
    // Exception (admin) : ne pas bloquer le reassort d'une boutique pour la redevance d'un mois (litige, accord de paiement...).
    if (req.method === 'POST' && path === '/api/royalties/noblock') {
      if (user.role !== 'admin') return send(res, 403, { error:'Action réservée à l\'administrateur.' });
      var rnB = await readJson(req) || {};
      var rnYm = String(rnB.ym||'').trim(), rnId = String(rnB.boutiqueId||'').trim();
      if (!/^\d{4}-\d{2}$/.test(rnYm)) return send(res, 400, { error:'Mois invalide (AAAA-MM).' });
      if (!boutiques[rnId]) return send(res, 404, { error:'Boutique inconnue.' });
      var rnMotif = String(rnB.motif||'').trim().slice(0, 200);
      if (rnB.on) {
        royaltiesSetStatus(rnYm, rnId, { noBlock: { by: user.name || 'admin', at: new Date().toISOString(), motif: rnMotif } });
        royLog('noblock_on', { num: (royActiveInvoice(rnId, rnYm)||{}).num || null, boutiqueId: rnId, ym: rnYm }, 'exception accordée par ' + (user.name || 'admin') + (rnMotif ? ' — ' + rnMotif : ''));
      } else {
        royaltiesSetStatus(rnYm, rnId, { noBlock: null });
        royLog('noblock_off', { num: (royActiveInvoice(rnId, rnYm)||{}).num || null, boutiqueId: rnId, ym: rnYm }, 'exception retirée par ' + (user.name || 'admin'));
      }
      logFiscalEvent('ROYALTIES_EXCEPTION_BLOCAGE', rnId, { mois: rnYm, exception: !!rnB.on, motif: rnMotif, par: user.name || 'admin' });
      return send(res, 200, { ok:true, noBlock: royaltiesRec(rnYm, rnId).noBlock || null, blockedBy: royOverdue(rnId) ? royOverdue(rnId).num : null });
    }
    // Export Factur-X (XML CII / EN16931) d'une facture de redevance — le coeur de la facture electronique 2026.
    if (req.method === 'GET' && path === '/api/royalties/invoice/facturx') {
      var rxNum = String(u.searchParams.get('num')||'').trim();
      var rxRec = royaltyInvoices.find(function(r){ return r.num === rxNum; });
      if (!rxRec) return send(res, 404, { error:'Facture introuvable.' });
      if (!royCanSee(user, rxRec)) return send(res, 403, { error:'Hors de vos boutiques.' });
      var rxAvoir = rxRec.type === 'avoir';
      var rxLabel = 'Redevance de franchise — ' + royMonthLabel(rxRec.ym) + ' — ' + ((rxRec.buyer&&rxRec.buyer.label)||rxRec.boutiqueId) + (rxAvoir ? (' (avoir sur ' + (rxRec.avoirDe||'') + ')') : '');
      var rxXml = efacture.facturxXML({
        number: rxRec.num,
        typeCode: rxAvoir ? 381 : 380,          // 380 = facture, 381 = avoir (EN16931)
        date: (rxRec.date||'').slice(0,10).replace(/-/g,''),
        seller: { name: rxRec.seller.name, siren: rxRec.seller.siren, vat: rxRec.seller.vat, address: rxRec.seller.address, zip: rxRec.seller.zip, city: rxRec.seller.city, country: 'FR' },
        buyer: { name: rxRec.buyer.name, siren: rxRec.buyer.siren, address: rxRec.buyer.address, zip: rxRec.buyer.zip, city: rxRec.buyer.city, country: rxRec.buyer.country || 'FR' },
        lines: [{ label: rxLabel, qty: 1, ttc: Math.abs(rxRec.ttc), vat: 0.20 }],
      });
      res.writeHead(200, Object.assign({ 'content-type':'application/xml; charset=utf-8', 'content-disposition':'attachment; filename="'+rxRec.num+'.xml"' }, res._cors));
      return res.end(rxXml);
    }

    // ---- Terminal de paiement via le relais (caisse -> serveur -> pont -> TPE) ----
    if (req.method === 'POST' && path === '/api/terminal/pay') {
      if (user.role !== 'admin' && user.role !== 'manager') return send(res, 403, { error: 'Non autorise' });
      const b = await readJson(req);
      const bId = user.role === 'admin' ? (b.boutiqueId || 'aix') : user.boutiqueId;
      const amount = Math.round(Number(b.amount) * 100) / 100;
      if (!(amount > 0)) return send(res, 400, { error: 'Montant invalide' });
      const q = pontCmds[bId] || (pontCmds[bId] = []);
      const cmd = { id: pontCmdSeq++, amount: amount, ref: (b.ref || 'CAISSE-' + Date.now()), status: 'pending', ts: Date.now() };
      q.push(cmd);
      pontCmds[bId] = q.filter((c) => Date.now() - c.ts < 180000);
      return send(res, 200, { commandId: cmd.id, pontOnline: pontOnline(bId) });
    }
    const mTermCmd = path.match(/^\/api\/terminal\/cmd\/(\d+)$/);
    if (req.method === 'GET' && mTermCmd) {
      const cid = parseInt(mTermCmd[1], 10);
      let found = null, foundB = null;
      for (const id of Object.keys(pontCmds)) { const c = (pontCmds[id] || []).find((x) => x.id === cid); if (c) { found = c; foundB = id; break; } }
      if (!found) return send(res, 404, { error: 'Commande inconnue (expiree ?)' });
      if (user.role !== 'admin' && foundB !== user.boutiqueId) return send(res, 403, { error: 'Non autorise' });
      return send(res, 200, { id: found.id, status: found.status, approved: !!found.approved, codeReponse: found.codeReponse || null, echec: found.echec || null });
    }
    if (req.method === 'POST' && path === '/api/terminal/claim-pont') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Reserve a l administrateur' });
      const b = await readJson(req);
      if (!boutiques[b.boutiqueId]) return send(res, 404, { error: 'Boutique inconnue' });
      const code = String((b && b.code) || '').trim();
      const dev = code ? pontDeviceByCode(code) : pontDeviceForBoutique(b.boutiqueId);   // sans code : met a jour le pont deja connecte de cette boutique
      if (!dev) return send(res, 404, { error: code ? 'Code inconnu — le pont est-il allume et connecte a internet ?' : 'Aucun pont connecte pour cette boutique. Entre le code affiche par le pont.' });
      dev.boutiqueId = b.boutiqueId;
      if (typeof (b && b.ip) === 'string' && b.ip.trim()) dev.ip = b.ip.trim(); // ne pas effacer l'IP si non fournie
      dev.tcpPort = parseInt(b && b.tcpPort, 10) || dev.tcpPort || 8888;
      // un seul pont par boutique : on retire les anciennes inscriptions (ponts reinstalles) qui visaient la meme boutique
      for (const k of Object.keys(pontDevices)) { if (pontDevices[k] !== dev && pontDevices[k].boutiqueId === b.boutiqueId) delete pontDevices[k]; }
      persist();
      return send(res, 200, { ok: true, boutique: b.boutiqueId, online: pontOnline(b.boutiqueId) });
    }
    if (req.method === 'GET' && path === '/api/terminal/status') {
      const ids = user.role === 'admin' ? boutiqueIds() : [user.boutiqueId];
      const stt = {};
      ids.forEach((id) => { stt[id] = { online: pontOnline(id), paired: pontPaired(id) }; });
      return send(res, 200, { terminals: stt });
    }
    if (req.method === 'GET' && path === '/api/terminal/diag') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Reserve admin' });
      const dids = boutiqueIds();
      const dout = {};
      dids.forEach((id) => {
        const dd = pontDeviceForBoutique(id);
        const cc = (pontCmds[id] || []).slice(-8).map((c) => ({ amount: c.amount, status: c.status, approved: !!c.approved, echec: c.echec || null, codeReponse: c.codeReponse || null, ageSec: Math.round((Date.now() - (c.ts||0)) / 1000), latencyMs: (c.doneAt && c.sentAt) ? (c.doneAt - c.sentAt) : null }));
        dout[id] = { paired: !!dd, online: !!dd && (Date.now() - (dd.lastSeen || 0)) < 12000, lastSeenSecAgo: dd ? Math.round((Date.now() - (dd.lastSeen || 0)) / 1000) : null, terminalIp: dd ? (dd.ip || '') : '', terminalPort: dd ? (dd.tcpPort || 8888) : null, recentCommands: cc };
      });
      return send(res, 200, { diag: dout });
    }
    // Jeton + lien d'installateur PRE-REMPLI pour une boutique (installation libre-service du pont).
    if (req.method === 'GET' && path === '/api/pont/setup-token') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Reserve a l administrateur reseau' });
      const bId = u.searchParams.get('boutique') || '';
      if (!boutiques[bId]) return send(res, 404, { error: 'Boutique inconnue' });
      const token = pontTokenFor(bId);
      const base = 'https://' + (req.headers.host || 'kingtools.fr');
      return send(res, 200, { boutique: bId, token: token, installerUrl: base + '/pont/installer?token=' + encodeURIComponent(token), online: pontOnline(bId), paired: pontPaired(bId) });
    }
    if (req.method === 'POST' && path === '/api/pont/setup-token/rotate') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Reserve a l administrateur reseau' });
      const b = await readJson(req);
      if (!boutiques[b.boutiqueId]) return send(res, 404, { error: 'Boutique inconnue' });
      boutiques[b.boutiqueId].pontToken = crypto.randomBytes(18).toString('hex'); persist();
      return send(res, 200, { ok: true, token: boutiques[b.boutiqueId].pontToken });
    }
    if (req.method === 'GET' && path === '/api/products') {
      if (PG) { const d = await PG.getProducts(user, u.searchParams.get('boutique')); return send(res, 200, Object.assign({}, d, ktCategoryView(d.boutique || user.boutiqueId, d.products || []))); }
      const bId = user.role === 'admin' ? (u.searchParams.get('boutique') || 'aix') : user.boutiqueId;
      // Catalogue = base KINGSTON (+ produits reseau) + catalogue SECONDAIRE propre a la boutique (p.boutiqueId).
      const products = allCatalog().filter((p) => !p.boutiqueId || p.boutiqueId === bId).map((p) => {
        const s = (stock[bId] || {})[p.id];
        const base = { id: p.id, name: p.name, cat: p.cat, unit: p.unit, img: p.img || '', desc: p.desc || '', custom: !!p.custom };
        base.inventoryOnly = !!p.inventoryOnly;
        if (p.boutiqueId) base.boutiqueId = p.boutiqueId;
        if (p.vat != null) base.vat = p.vat;
        if (p.new) base.new = true;
        if (p.unit === 'g') { base.tiers = p.tiers; base.stockG = totalGrams(s); }
        else { base.price = p.price; base.stockU = s ? s.units : 0; if (Array.isArray(p.packs) && p.packs.length) base.packs = p.packs; }
        base.posLots=(p.unit==='g'?((s||{}).lots||[]):((s||{}).unitLots||[])).filter(l=>(p.unit==='g'?l.g:l.qty)>0).map(l=>({code:l.lot||'__KT_LEGACY__',qty:p.unit==='g'?l.g:l.qty,expiry:ktLotExpiry(l)||'',expired:!!ktLotExpiry(l)&&ktLotExpiry(l)<ktParisDay(Date.now())}));
        if(p.unit!=='g'&&s){const residual=Math.max(0,s.units-(s.unitLots||[]).reduce((n,l)=>n+l.qty,0));if(residual>0)base.posLots.push({code:'__KT_LEGACY__',qty:residual,expiry:'',expired:false});}
        return base;
      });
      return send(res, 200, Object.assign({ boutique: bId, posOrder: posOrder[bId] || {} }, ktCategoryView(bId, products)));
    }

    if (req.method === 'POST' && path === '/api/products/categories') {
      if (!['admin', 'manager'].includes(user.role)) return send(res, 403, { error: 'Réservé au responsable de la boutique' });
      if (PG) return send(res, 409, { error: 'Gestion des catégories indisponible dans ce mode de stockage.' });
      const b = await readJson(req);
      const bId = user.role === 'admin' ? String(b.boutiqueId || 'aix') : user.boutiqueId;
      if (!boutiques[bId]) return send(res, 404, { error: 'Boutique inconnue' });
      const name = String(b.name || '').trim().replace(/\s+/g, ' '), key = ktCategoryKey(name);
      if (!name || name.length > 60 || ['tout', '__proto__', 'constructor', 'prototype'].includes(key)) return send(res, 400, { error: 'Choisis un nom de catégorie de 1 à 60 caractères, différent de Tout.' });
      const cfg = JSON.parse(JSON.stringify(posCategories[bId] || { names: [], removed: [], assignments: {} }));
      const rows = allCatalog().filter(p => !p.boutiqueId || p.boutiqueId === bId);
      const view = ktCategoryView(bId, rows);
      const existing = view.categories.find(c => ktCategoryKey(c) === key);
      if (b.action === 'add') {
        if (existing) return send(res, 409, { error: 'Cette catégorie existe déjà.' });
        cfg.names.push(name); cfg.removed = cfg.removed.filter(k => k !== key);
      } else if (b.action === 'delete') {
        if (!existing || key === 'sans categorie') return send(res, 400, { error: 'Cette catégorie ne peut pas être supprimée.' });
        cfg.names = cfg.names.filter(c => ktCategoryKey(c) !== key);
        if (!cfg.removed.includes(key)) cfg.removed.push(key);
        view.products.filter(p => ktCategoryKey(p.cat) === key).forEach(p => { cfg.assignments[p.id] = 'Sans catégorie'; });
      } else if (b.action === 'assign') {
        if (!existing || !rows.some(p => p.id === b.productId)) return send(res, 400, { error: 'Produit ou catégorie inconnus dans cette boutique.' });
        cfg.assignments[b.productId] = existing;
      } else return send(res, 400, { error: 'Action inconnue' });
      posCategories[bId] = cfg; persist();
      return send(res, 200, { ok: true });
    }

    // ---- Ordre d'affichage de la caisse (mode « rangement ») : PAR boutique, par gamme. ----
    // Manager / franchise / vendeur (onglet caisse) : sa boutique active. Admin : la boutique choisie (defaut aix).
    if (req.method === 'POST' && path === '/api/pos-order') {
      if (user.role !== 'admin' && user.role !== 'manager') return send(res, 403, { error: 'Réservé au personnel' });
      const b = await readJson(req);
      const bId = user.role === 'admin' ? String((b && b.boutiqueId) || 'aix') : user.boutiqueId;
      if (!boutiques[bId]) return send(res, 404, { error: 'Boutique inconnue' });
      const cat = String((b && b.cat) || '').trim().slice(0, 60);
      if (!cat || cat === 'Tout') return send(res, 400, { error: 'Choisis une gamme (pas « Tout »).' });
      const ids = Array.isArray(b && b.ids) ? b.ids.map(String).filter((x, i, a) => x && a.indexOf(x) === i).slice(0, 500) : null;
      if (!ids) return send(res, 400, { error: 'Liste de produits invalide' });
      if (!posOrder[bId]) posOrder[bId] = {};
      if (ids.length) posOrder[bId][cat] = ids; else delete posOrder[bId][cat];   // liste vide = retour a l'ordre du catalogue
      persist();
      return send(res, 200, { ok: true, boutique: bId, posOrder: posOrder[bId] });
    }

    // ---------------- Produits : photo, ajout, edition, suppression (admin) ----------------
    // Upload d'une photo (data URL) -> enregistree dans img/ -> renvoie son URL servie par /img/.
    if (req.method === 'POST' && path === '/api/products/image') {
      if (user.role !== 'admin' && user.role !== 'manager') return send(res, 403, { error: 'Réservé au personnel' });
      const b = await readJson(req);
      const m = /^data:(image\/(png|jpe?g|webp|gif));base64,(.+)$/.exec(b.dataUrl || '');
      if (!m) return send(res, 400, { error: 'Image invalide (png, jpg, webp ou gif attendu)' });
      const ext = m[2] === 'jpeg' ? 'jpg' : m[2];
      const buf = Buffer.from(m[3], 'base64');
      if (buf.length > 4 * 1024 * 1024) return send(res, 400, { error: 'Image trop lourde (max 4 Mo)' });
      const fname = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + '.' + ext;
      try { if (!fs.existsSync(IMG_DIR)) fs.mkdirSync(IMG_DIR, { recursive: true }); fs.writeFileSync(pathmod.join(IMG_DIR, fname), buf); }
      catch (e) { return send(res, 500, { error: 'Enregistrement image impossible : ' + e.message }); }
      return send(res, 201, { url: '/img/' + fname });
    }

    if (req.method === 'POST' && path === '/api/products') {
      if (user.role !== 'admin' && user.role !== 'manager') return send(res, 403, { error: 'Réservé au personnel' });
      const b = await readJson(req);
      const name = (b.name || '').trim();
      if (!name) return send(res, 400, { error: 'Nom du produit requis' });
      const unit = b.unit === 'g' ? 'g' : 'u';
      const p = { id: 'cp' + Date.now().toString(36), name: name, cat: (b.cat || 'Divers').trim(), unit: unit, custom: true, img: b.img || '', desc: (b.desc || '').trim() };
      // Portee : un MANAGER cree toujours un produit propre a SA boutique (catalogue secondaire, ex. cafe).
      // L'admin cree par defaut pour tout le reseau, ou pour une boutique precise via forBoutique.
      if (user.role === 'manager') p.boutiqueId = user.boutiqueId;
      else if (b.forBoutique) { const fb = String(b.forBoutique).trim().toLowerCase(); if (!boutiques[fb]) return send(res, 400, { error: 'Boutique inconnue : ' + fb }); p.boutiqueId = fb; }
      if (typeof b.proPrice === 'number' && user.role === 'admin') p.proPrice = Math.round(b.proPrice * 100) / 100;   // prix de gros (réassort) : admin uniquement
      if (typeof b.vat === 'number') p.vat = b.vat;
      if (b.new) p.new = true;
      if (unit === 'g') {
        const tiers = (Array.isArray(b.tiers) ? b.tiers : []).map((t) => [Number(t[0]), Number(t[1])]).filter((t) => t[0] > 0 && t[1] >= 0);
        if (!tiers.length) return send(res, 400, { error: 'Ajoute au moins un palier : poids (g) + prix (€)' });
        p.tiers = tiers;
      } else {
        p.price = Math.round((Number(b.price) || 0) * 100) / 100;
        const packs = (Array.isArray(b.packs) ? b.packs : []).map((k) => ({ qty: Math.floor(Number(k.qty)), price: Math.round((Number(k.price) || 0) * 100) / 100 })).filter((k) => k.qty > 1 && k.price >= 0);
        if (packs.length) p.packs = packs;
      }
      if (b.inventoryOnly === true) { if (unit !== 'u') return send(res,400,{error:'Les emballages sont suivis à la pièce.'}); p.inventoryOnly=true; p.price=0; delete p.packs; }
      customProducts.push(p);
      ensureStock(p);
      const bId = user.role === 'admin' ? (p.boutiqueId || b.boutiqueId || 'aix') : user.boutiqueId;   // produit de boutique -> stock initial CHEZ ELLE
      const init = Number(b.initStock) || 0;
      if (init > 0) {
        if (unit === 'g') stock[bId][p.id] = { lots: [{ lot: name.replace(/\s/g, '').slice(0, 6).toUpperCase() + '-INIT', g: init, exp: '2099-01' }] };
        else stock[bId][p.id] = { units: init };
      }
      persist();
      return send(res, 201, { ok: true, product: p });
    }

    const mProd = path.match(/^\/api\/products\/([^/]+)$/);
    if (mProd && mProd[1] !== 'import-site' && mProd[1] !== 'image' && (req.method === 'POST' || req.method === 'DELETE')) {
      if (user.role !== 'admin' && user.role !== 'manager') return send(res, 403, { error: 'Réservé au personnel' });
      const id = decodeURIComponent(mProd[1]);
      const p = customProducts.find((x) => x.id === id);
      if (!p) return send(res, 404, { error: 'Seuls les produits ajoutés depuis l\'app sont modifiables ici.' });
      // Un manager ne peut modifier/supprimer QUE les produits de SA boutique (jamais le catalogue KINGSTON).
      if (user.role === 'manager' && p.boutiqueId !== user.boutiqueId) return send(res, 403, { error: 'Ce produit appartient au catalogue KINGSTON (ou à une autre boutique) : seul l\'admin réseau peut le modifier.' });
      if (req.method === 'DELETE') {
        customProducts = customProducts.filter((x) => x.id !== id);
        persist();
        return send(res, 200, { ok: true, deleted: id });
      }
      const b = await readJson(req);
      if (b.inventoryOnly === true && p.unit !== 'u') return send(res,400,{error:'Les emballages sont suivis à la pièce.'});
      if (b.name) p.name = b.name.trim();
      if (b.cat) p.cat = b.cat.trim();
      if (b.img != null) p.img = b.img;
      if (b.desc != null) p.desc = b.desc.trim();
      if (typeof b.vat === 'number') p.vat = b.vat;
      if ('new' in b) p.new = !!b.new;
      if (user.role === 'admin') { if (typeof b.proPrice === 'number') p.proPrice = Math.round(b.proPrice * 100) / 100; else if (b.proPrice === null) delete p.proPrice; } // prix de gros (réassort), réglé par l'admin
      if (p.unit === 'g' && Array.isArray(b.tiers)) {
        const t = b.tiers.map((x) => [Number(x[0]), Number(x[1])]).filter((x) => x[0] > 0 && x[1] >= 0);
        if (t.length) p.tiers = t;
      }
      if (p.unit === 'u') {
        if (b.price != null) p.price = Math.round((Number(b.price) || 0) * 100) / 100;
        if (Array.isArray(b.packs)) p.packs = b.packs.map((k) => ({ qty: Math.floor(Number(k.qty)), price: Math.round((Number(k.price) || 0) * 100) / 100 })).filter((k) => k.qty > 1 && k.price >= 0);
      }
      if ('inventoryOnly' in b) { if (b.inventoryOnly && p.unit !== 'u') return send(res,400,{error:'Les emballages sont suivis à la pièce.'}); p.inventoryOnly=b.inventoryOnly===true; }
      if (p.inventoryOnly) { p.price=0; delete p.packs; }
      persist();
      return send(res, 200, { ok: true, product: p });
    }

    // Import du catalogue depuis le site WooCommerce (Store API publique). Remplace la démo.
    if (req.method === 'POST' && path === '/api/products/import-site') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const body = await readJson(req);
      const bId = user.role === 'admin' ? (body.boutiqueId || 'aix') : user.boutiqueId;
      const defStock = body.stock === 'zero' ? 0 : (Number(body.defaultStock) || 200);
      const r = await syncWooCatalog({ siteUrl: body.siteUrl, boutiqueId: bId, defaultStock: defStock });
      if (r && r.error) return send(res, 502, r);
      return send(res, 200, Object.assign({ ok: true, hideBase: true, lastSync: lastWooSync }, r));
    }

    // KT_NO_BULK_RESTOCK_20261008 : old clients must never overwrite real inventory.
    if (req.method === 'POST' && path === '/api/stock/restock-all') {
      return send(res, 410, { error: 'Le réapprovisionnement global est désactivé. Ouvrez Stock, choisissez un produit et saisissez la quantité réellement restante. Pour une livraison Basecamp, validez la réception de la commande.' });
    }

    if(req.method==='POST' && path.startsWith('/api/loyalty/king-spin/')) {
      res.setHeader('Cache-Control','private, no-store');
      if(PG)throw Error('King Spin nécessite le stockage caisse habituel.');
      if(user.role==='vendeur' && !(user.tabs||[]).includes('pos'))return send(res,403,{error:'Accès caisse requis.'});
      const op=path.split('/').pop(),body=await readJson(req),bId=ksShop(user,body),ref=String(body.customerRef||'').trim().toLowerCase();
      if(['options','reserve'].includes(op)) {
        const bal=await ksBalance(ref),spin=bal.king_spin.spin,lock='member:'+bal.user_id;
        if(kingSpinBusy.has(lock))throw Error('Vérification du cadeau en cours. Réessaie.');
        kingSpinBusy.add(lock);
        try {
          let c=Object.values(kingSpinClaims).find(x=>x.uid===bal.user_id&&['preparing','reserved'].includes(x.state));
          if(c) {
            if(c.bId!==bId)throw Error('Cadeau déjà réservé à '+((boutiques[c.bId]||{}).label||c.bId)+'. Retire-le de ce ticket pour le libérer.');
            if(op==='options')return send(res,200,{claim:ksPublic(c)});
            if(kingSpinBusy.has(c.id))throw Error('Cadeau en cours de traitement.');
          }else{
            if(!spin||!spin.redeemable)throw Error('Cadeau déjà utilisé, réservé ou expiré.');
            const options=ksOptions(spin,body.items,bId);
            if(op==='options')return send(res,200,{options});
            const selected=options.find(x=>x.productId===body.productId);
            if(!selected)throw Error('Choisis le produit offert.');
            c={...selected,id:crypto.randomUUID(),uid:bal.user_id,ref,bId,spin:spin.id,state:'preparing',seller:user.name||user.uname||user.role,createdAt:Date.now()};
            ksStockCheck(c,body.items,bId);
            kingSpinClaims[c.id]=c;
            try{writeDataFileNow();}catch(e){delete kingSpinClaims[c.id];throw e;}
          }
          kingSpinBusy.add(c.id);
          try{await ksRemote(c,'reserve');c.state='reserved';writeDataFileNow();return send(res,200,{claim:ksPublic(c)});}
          finally{kingSpinBusy.delete(c.id);}
        }finally{kingSpinBusy.delete(lock);}
      }
      if(['release','check'].includes(op)) {
        const c=ksOwn(user,body);
        if(kingSpinBusy.has(c.id))throw Error('Cadeau en cours de traitement. Réessaie.');
        kingSpinBusy.add(c.id);
        try{
          if(c.state==='sold')throw Error('Cadeau déjà utilisé sur le ticket '+c.receipt+'.');
          if(op==='release'){
            await ksRemote(c,'release');c.state='released';writeDataFileNow();return send(res,200,{ok:true});
          }
          if(c.state!=='reserved')throw Error('Réservation à reprendre ou à retirer avant de payer.');
          ksStockCheck(c,body.items,bId);await ksRemote(c,'check');
          return send(res,200,{ok:true,claim:ksPublic(c)});
        }finally{kingSpinBusy.delete(c.id);}
      }
      return send(res,404,{error:'Action King Spin inconnue.'});
    }

    // KT_KING_SPIN_V1 — existing authenticated loyalty connection, no reward mutation.
    if (req.method === 'GET' && path === '/api/loyalty/king-spin') {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      const ref = String(u.searchParams.get('user') || '').trim();
      if (!ref || ref.length > 254) return send(res, 400, { error: 'Client requis' });
      try {
        const balance = await loyalty._call('/balance?user=' + encodeURIComponent(ref) + '&type=' + encodeURIComponent(loyalty.pointType), { timeoutMs: 8000 });
        if (!balance || !balance.king_spin || balance.king_spin.available !== true) return send(res, 503, { error: 'King Spin indisponible' });
        const bId=user.role==='admin'?(u.searchParams.get('boutique')||'aix'):user.boutiqueId;
        const held=Object.values(kingSpinClaims).find(c=>c.uid===balance.user_id&&c.bId===bId&&['preparing','reserved'].includes(c.state));
        return send(res, 200, {...balance.king_spin,claim:held?ksPublic(held):null});
      } catch (e) { return send(res, 502, { error: 'Impossible de vérifier King Spin. Réessaie dans un instant.' }); }
    }

    const mC = path.match(/^\/api\/customers\/(.+)$/);
    if (req.method === 'GET' && mC) {
      const ref = decodeURIComponent(mC[1]);
      const bal = await loyalty.getBalance(ref);
      return send(res, 200, bal);
    }

    // Ajustement manuel des points d'un client : amount > 0 credite, < 0 debite. Ecrit dans myCred.
    if (req.method === 'POST' && path === '/api/loyalty/adjust') {
      const b = await readJson(req);
      const ref = (b.customerRef || '').trim();
      const amount = Math.round(Number(b.amount));
      if (!ref) return send(res, 400, { error: 'Client requis' });
      if (!amount) return send(res, 400, { error: 'Montant de points non nul requis' });
      try {
        const reason = b.reason || (amount > 0 ? 'Points ajoutés (Comptoir)' : 'Points retirés (Comptoir)');
        const r = await loyalty.adjust(ref, amount, reason, 'ADJ-' + Date.now());
        let soldeApres = null; try { const bal = await loyalty.getBalance(ref); soldeApres = bal && bal.points; } catch (e2) {}
        return send(res, 200, { ok: true, ref: ref, ajuste: amount, points: r && typeof r.points === 'number' ? r.points : null, soldeApres: soldeApres, reponse: r });
      } catch (e) { return send(res, 502, { ok: false, error: String(e.message || e) }); }
    }

    // ---- Historique d'achats + notes internes d'un client fidélité (fiche client de la caisse) ----
    // Achats : tous les tickets / factures du réseau rattachés à son e-mail (caisse + borne), plus récents d'abord.
    if (req.method === 'GET' && path === '/api/loyalty/history') {
      const ref = String(u.searchParams.get('ref') || '').trim().toLowerCase();
      if (!ref || ref.length > 200) return send(res, 400, { error: 'Client requis' });
      const notes = (clientNotes[ref] || []).slice().sort((x, y) => (x.date < y.date ? 1 : -1));
      if (PG) return send(res, 200, { ref: ref, disponible: false, achats: [], stats: null, notes: notes });
      const mine = invoices.filter((i) => i && typeof i.client === 'string' && i.client.trim().toLowerCase() === ref);
      const ventes = mine.filter((i) => i.total >= 0), avoirs = mine.filter((i) => i.total < 0);
      const totalNet = Math.round(mine.reduce((t, i) => t + (Number(i.total) || 0), 0) * 100) / 100;
      const sorted = mine.slice().sort((x, y) => (x.date < y.date ? 1 : -1));
      const lim = Math.min(200, Math.max(1, parseInt(u.searchParams.get('limit') || '50', 10) || 50));
      const achats = sorted.slice(0, lim).map((i) => ({
        num: i.num, date: i.date, total: i.total, payment: i.payment || '', source: i.source || 'caisse',
        boutiqueId: i.boutiqueId, boutique: (boutiques[i.boutiqueId] && boutiques[i.boutiqueId].label) || i.boutiqueId,
        lignes: (i.lines || []).map((l) => ({ produit: l.produit || l.label || l.name || '', detail: l.detail || '', prix: l.prix != null ? l.prix : l.price })),
      }));
      const stats = {
        nbAchats: ventes.length, nbAvoirs: avoirs.length, totalNet: totalNet,
        panierMoyen: ventes.length ? Math.round(ventes.reduce((t, i) => t + i.total, 0) / ventes.length * 100) / 100 : 0,
        premier: sorted.length ? sorted[sorted.length - 1].date : null, dernier: sorted.length ? sorted[0].date : null,
      };
      return send(res, 200, { ref: ref, disponible: true, achats: achats, total: mine.length, stats: stats, notes: notes });
    }
    // Ajouter une note interne sur un client (visible par toutes les boutiques du réseau, jamais par le client).
    if (req.method === 'POST' && path === '/api/loyalty/notes') {
      const b = await readJson(req);
      const ref = String(b.customerRef || '').trim().toLowerCase();
      const text = String(b.text || '').replace(/\r/g, '').trim().slice(0, 1000);
      if (!ref || ref.length > 200) return send(res, 400, { error: 'Client requis' });
      if (!text) return send(res, 400, { error: 'Note vide' });
      const bId = user.role === 'admin' ? (b.boutiqueId || user.boutiqueId || null) : user.boutiqueId;
      const note = { id: crypto.randomUUID(), text: text, date: new Date().toISOString(), author: String(user.name || user.role || '').slice(0, 80), role: user.role, boutiqueId: bId || null, bqLabel: (bId && boutiques[bId] && boutiques[bId].label) || (user.role === 'admin' ? 'Réseau' : '') };
      if (!clientNotes[ref]) clientNotes[ref] = [];
      clientNotes[ref].push(note);
      if (clientNotes[ref].length > 200) clientNotes[ref] = clientNotes[ref].slice(-200);
      persist();
      return send(res, 201, { ok: true, note: note });
    }
    // Supprimer une note : l'admin réseau, ou la boutique qui l'a écrite.
    if (req.method === 'POST' && path === '/api/loyalty/notes/delete') {
      const b = await readJson(req);
      const ref = String(b.customerRef || '').trim().toLowerCase();
      const list = clientNotes[ref] || [];
      const idx = list.findIndex((n) => n.id === b.id);
      if (idx < 0) return send(res, 404, { error: 'Note introuvable' });
      if (user.role !== 'admin' && list[idx].boutiqueId !== user.boutiqueId) return send(res, 403, { error: 'Seule la boutique qui a écrit la note (ou l\'admin) peut la supprimer' });
      list.splice(idx, 1);
      if (!list.length) delete clientNotes[ref];
      persist();
      return send(res, 200, { ok: true });
    }

    // État de la liaison fidélité (sans exposer la clé secrète)
    if (req.method === 'GET' && path === '/api/loyalty/status') {
      return send(res, 200, { mode: LOYALTY_MODE, wpUrl: process.env.COMPTOIR_WP_URL || null, pointsParEuro: POINTS_PER_EURO });
    }

    // Régler le taux de points par euro (réservé admin) — persisté, prioritaire sur l'env au redémarrage.
    if (req.method === 'POST' && path === '/api/loyalty/config') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const body = await readJson(req);
      const v = Number(body.pointsPerEuro);
      if (!isFinite(v) || v < 0) return send(res, 400, { error: 'Taux invalide (nombre positif attendu)' });
      POINTS_PER_EURO = Math.round(v * 100) / 100;
      if (loyalty) loyalty.pointsPerEuro = POINTS_PER_EURO;
      persist();
      return send(res, 200, { ok: true, pointsParEuro: POINTS_PER_EURO });
    }

    // Liste des clients du site (ecran Fidelite + recherche caisse)
    if (req.method === 'GET' && path === '/api/loyalty/customers') {
      const search = u.searchParams.get('search') || '';
      const page = parseInt(u.searchParams.get('page') || '1', 10) || 1;
      const list = await loyalty.listCustomers({ search: search, page: page, perPage: 50 });
      return send(res, 200, list);
    }

    if (req.method === 'POST' && path === '/api/sales') {
      const body = await readJson(req);
      let ksClaim=null,ksAttempt=null;
      if(body.kingSpinClaim){
        if(PG)throw Error('King Spin indisponible avec ce stockage.');
        if(user.role==='vendeur'&&!(user.tabs||[]).includes('pos'))throw Error('Accès caisse requis.');
        ksClaim=ksOwn(user,body);
        if(kingSpinBusy.has(ksClaim.id))throw Error('Ce cadeau est déjà en cours de traitement. Réessaie.');
        if(ksClaim.state==='sold'){
          const done=invoices.find(i=>i.kingSpinClaim===ksClaim.id);
          if(!done)throw Error('Ticket du cadeau à vérifier dans le journal.');
          return send(res,201,{facture:{numero:done.num,total:done.total,date:done.date,boutique:done.boutiqueId,empreinte:done.hash.slice(0,16)+'...'},lignes:done.lines.map(l=>({produit:l.produit,detail:l.detail,prix:l.prix})),replayed:true});
        }
        if(ksClaim.state!=='reserved')throw Error('Cadeau non réservé.');
        kingSpinBusy.add(ksClaim.id);
      }
      try {
      // SECURITE anti-double-paiement : si cette vente (meme cle) a deja ete encaissee, on renvoie le MEME resultat sans creer de 2e vente.
      const _saleKey = body && body.saleKey ? (user.role==='admin'?(body.boutiqueId||'aix'):user.boutiqueId)+':'+String(body.saleKey).slice(0,80) : '';
      if(_saleKey&&!PG){const done=invoices.find(i=>i.saleKey===_saleKey);if(done)return send(res,201,{facture:{numero:done.num,total:done.total,date:done.date,boutique:done.boutiqueId,empreinte:done.hash.slice(0,16)+'...'},lignes:done.lines.map(l=>({produit:l.produit,detail:l.detail,prix:l.prix})),replayed:true});}
      if (_saleKey) { pruneRecentSales(); const _prev = recentSales[_saleKey]; if (_prev) return send(res, _prev.status, _prev.json); }
      const finish = (status, jsonObj) => { if (_saleKey) recentSales[_saleKey] = { status: status, json: jsonObj, exp: Date.now() + 2 * 60 * 1000 }; return send(res, status, jsonObj); };
      if (PG && (body.items||[]).some(it=>it.lotCode!=null))throw new Error('La sélection de lot n’est pas disponible sur ce stockage');
      if (PG) {
        const out = await PG.recordSale(user, { items: body.items || [], customerEmail: body.customerRef, payment: body.payment || 'Carte Monetico', boutiqueId: body.boutiqueId });
        let fidelite = 'client au comptoir';
        if (body.customerRef) {
          const r = await loyalty.earnFromSale(body.customerRef, out.facture.total, out.facture.numero);
          fidelite = { membre: body.customerRef, pointsGagnes: Math.round(out.facture.total * POINTS_PER_EURO), nouveauSolde: r.points };
        }
        const lignes = out.lignes.map((l) => ({ produit: l.label, detail: l.grams ? l.grams + ' g' : (l.qty + ' x'), prix: l.price }));
        return finish(201, { facture: out.facture, lignes: lignes, fidelite: fidelite });
      }
      const bId = user.role === 'admin' ? (body.boutiqueId || 'aix') : user.boutiqueId;
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) throw new Error('Aucun article dans la vente');

      if(ksClaim){ksStockCheck(ksClaim,items,bId);ksAttempt=crypto.randomUUID();await ksRemote(ksClaim,'begin',ksAttempt);}
      const stockBefore=JSON.parse(JSON.stringify(stock[bId]||{}));
      const lines = [];
      let brut = 0;
      try { for (const it of items) {
        if (it.productId === 'libre') { const _p = Math.round(Number(it.price)*100)/100; if(!(_p>0)) throw new Error('Montant prix libre invalide'); brut += _p; lines.push({ produit: (it.name||'Article divers'), detail: 'Prix libre', prix: _p, productId: 'libre', qty: 1, vat: 0.20 }); continue; }
        const p = findProduct(it.productId);
        if (!p) throw new Error('Produit inconnu : ' + it.productId);
        if (p.inventoryOnly) throw new Error('Emballage non vendu en caisse : ' + p.name);
        const rate = vatRate(p);
        if (p.unit === 'g') {
          const grams = Math.round(Number(it.grams) * 1000) / 1000; // Précision identique au popup et au stock : 0,001 g
          if (!(grams > 0) || grams > 100000) throw new Error('Grammage invalide pour ' + p.name);
          const tier = (p.tiers || []).find((t) => t[0] === grams);
          // Palier exact -> prix du palier ; sinon grammage LIBRE saisi en caisse -> prix calcule
          // d'apres les paliers programmes (regle du palier atteint, plafonnee). Le serveur reste
          // l'autorite du prix : la caisse n'envoie que les grammes.
          const prixG = tier ? tier[1] : tierPriceForGrams(p.tiers, grams);
          if (prixG == null) throw new Error('Palier de grammes invalide pour ' + p.name);
          const lots=decrementFEFO(bId, p.id, grams, it.lotCode);
          brut += prixG;
          lines.push({ produit: p.name, detail: grams + ' g', prix: prixG, productId: p.id, grams: grams, vat: rate, lots:lots });
        } else if (it.packQty && Array.isArray(p.packs)) {
          // Vente par PACK : prix du pack (autoritatif, lu sur le produit), stock = qty du pack x nombre de packs.
          const packQ = Math.floor(Number(it.packQty));
          const count = Math.max(1, Math.floor(Number(it.count) || 1));
          const pack = p.packs.find((k) => Number(k.qty) === packQ);
          if (!pack) throw new Error('Pack invalide pour ' + p.name);
          const unitsTotal = packQ * count;
          const lots=decrementUnits(bId, p.id, unitsTotal, it.lotCode);
          const prix = Math.round(pack.price * count * 100) / 100;
          brut += prix;
          lines.push({ produit: p.name, detail: 'Pack de ' + packQ + (count > 1 ? ' ×' + count : ''), prix: prix, productId: p.id, qty: unitsTotal, vat: rate, lots:lots });
        } else {
          const qty = Number(it.qty || 1);
          const lots=decrementUnits(bId, p.id, qty, it.lotCode);
          const prix = Math.round(p.price * qty * 100) / 100;
          brut += prix;
          lines.push({ produit: p.name, detail: qty + ' x', prix: prix, productId: p.id, qty: qty, vat: rate, lots:lots });
        }
      }
      if(ksClaim)lines.push(ksGiftLine(ksClaim,bId));
      }catch(e){stock[bId]=stockBefore;throw e;}
      brut = Math.round(brut * 100) / 100;

      // Remise fidelite : coupon (remise fixe en EUR pour un cout en points fixe) OU lineaire (100 pts = 1 EUR).
      let remise = 0, pointsUtilises = 0;
      if (body.customerRef && body.couponEur && body.couponPoints) {
        remise = Math.round(Math.min(brut, Number(body.couponEur)) * 100) / 100;
        pointsUtilises = Math.max(0, Math.floor(Number(body.couponPoints)));
      } else if (body.usePoints && body.customerRef) {
        pointsUtilises = Math.max(0, Math.floor(Number(body.usePoints)));
        remise = Math.round(Math.min(brut, pointsUtilises / 100) * 100) / 100;
      }
      const total = Math.round((brut - remise) * 100) / 100;
      const tva = computeTva(lines, brut, remise);

      const fiscalBefore={length:invoices.length,lastHash,seq:{...seqByB},gt:{...gtByB},avoir:{...gtAvoirsByB},total:gtPerpetuel,totalAvoir:gtPerpetuelAvoirs};
      let inv;
      try{inv=createInvoice(bId,total,lines,body.customerRef||'Comptoir',body.payment||'Carte Monetico','caisse');
        inv.tva=tva;inv.remise=remise;inv.couponPoints=pointsUtilises;inv.saleKey=_saleKey;if(ksClaim){inv.kingSpinClaim=ksClaim.id;ksClaim.state='sold';ksClaim.attempt=ksAttempt;ksClaim.receipt=bId+':'+inv.num+'@'+inv.date;ksClaim.synced=false;}writeDataFileNow();
      }catch(e){if(ksClaim){ksClaim.state='reserved';delete ksClaim.receipt;delete ksClaim.synced;delete ksClaim.attempt;}stock[bId]=stockBefore;invoices.length=fiscalBefore.length;lastHash=fiscalBefore.lastHash;seqByB=fiscalBefore.seq;gtByB=fiscalBefore.gt;gtAvoirsByB=fiscalBefore.avoir;gtPerpetuel=fiscalBefore.total;gtPerpetuelAvoirs=fiscalBefore.totalAvoir;throw e;}


      // Fidelite en BEST-EFFORT : une vente deja encaissee ne doit JAMAIS echouer a cause de myCred.
      // Le ref inclut la date -> jamais confondu avec une vente d'une session precedente (anti-faux-doublon).
      let pointsEarned = 0, newBalance = null, fidErreur = null;
      if (body.customerRef) {
        const refBase = inv.num + '@' + (inv.date || '').slice(0, 10);
        try {
          if (pointsUtilises > 0) { await loyalty.redeem(body.customerRef, pointsUtilises, refBase + '-R'); }
          const r = await loyalty.earnFromSale(body.customerRef, total, refBase);
          pointsEarned = Math.round(total * POINTS_PER_EURO);
          newBalance = r && typeof r.points === 'number' ? r.points : null;
        } catch (e) { fidErreur = String(e.message || e); console.error('Fidelite caisse :', fidErreur); }
      }

      return finish(201, {
        facture: { numero: inv.num, total: inv.total, date: inv.date, boutique: bId, empreinte: inv.hash.slice(0, 16) + '...' },
        lignes: lines.map((l) => ({ produit: l.produit, detail: l.detail, prix: l.prix })),
        montants: { brut: brut, remise: remise, totalTTC: total, totalHT: tva.totalHT, totalTVA: tva.totalTVA, ventilationTVA: tva.ventilation },
        fidelite: body.customerRef ? { membre: body.customerRef, pointsUtilises: pointsUtilises, pointsGagnes: pointsEarned, nouveauSolde: newBalance, taux: POINTS_PER_EURO, erreur: fidErreur } : 'client au comptoir',
      });
      }finally{if(ksClaim){if(ksClaim.state!=='sold'&&ksAttempt)await ksAbort(ksClaim,ksAttempt);kingSpinBusy.delete(ksClaim.id);if(ksClaim.state==='sold')void ksCommit(ksClaim);}}
    }

    if (req.method === 'POST' && path === '/api/refund') {
      if (PG) return send(res, 501, { error: 'Remboursement non disponible en mode PostgreSQL (prototype)' });
      const body = await readJson(req);
      const orig = invoices.find((i) => i.num === body.invoice && i.total >= 0);
      if (!orig) return send(res, 404, { error: 'Facture introuvable' });
      if (user.role !== 'admin' && orig.boutiqueId !== user.boutiqueId) return send(res, 403, { error: 'Hors de votre boutique' });
      if (orig.refunded) return send(res, 400, { error: 'Facture deja remboursee' });
      // Retours : les ACCESSOIRES (unités) reviennent en stock vendable ; les FLEURS (au gramme),
      // périssables, ne sont PAS remises en vente automatiquement (mises en quarantaine, hors stock vendable).
      // COMPTOIR_RESTOCK_FLEURS=1 pour réautoriser la remise en stock des fleurs.
      const restockFleurs = process.env.COMPTOIR_RESTOCK_FLEURS === '1';
      orig.lines.forEach((l) => {
        const s = (stock[orig.boutiqueId] || {})[l.productId];
        if (l.grams && s && s.lots) {
          if (restockFleurs) s.lots.push({ lot: 'RETOUR-' + orig.num, g: l.grams, exp: '2099-01' });
          else { s.quarantaine = (s.quarantaine || 0) + l.grams; } // tracé hors stock vendable
        } else if (l.qty && s && typeof s.units === 'number') {s.units+=l.qty;s.unitLots=s.unitLots||[];for(const part of l.lots||[]){s.unitLots.push({lot:part.lot,qty:part.qty,warehouseLotId:part.warehouseLotId,supplierLot:part.supplierLot,kingstonLot:part.kingstonLot,supplier:part.supplier,ddm:part.ddm,supplierExpiry:part.expiry,supplyOrder:part.supplyOrder,receiptId:part.receiptId,receiptDate:part.receiptDate,originKnown:part.originKnown});}}
      });
      orig.refunded = true;
      const avoirLines = orig.lines.map((l) => ({ produit: l.produit, detail: l.detail, prix: -l.prix, productId: l.productId, grams: l.grams, qty: l.qty, vat: l.vat }));
      const inv = createInvoice(orig.boutiqueId, -orig.total, avoirLines, orig.client, 'Avoir / remboursement', 'avoir');
      inv.avoirDe = orig.num;
      // TVA de l'avoir : brut REEL des lignes + remise d'origine inversee. (Avant : brut = -total net et
      // remise = 0, donc sur une vente AVEC remise fidelite le HT de l'avoir etait surevalue — les
      // royalties du franchise etaient reduites a tort a chaque remboursement de vente remisee.)
      const avoirBrut = avoirLines.reduce((a, l) => a + (Number(l.prix) || 0), 0);
      if (orig.tva) inv.tva = computeTva(avoirLines, avoirBrut, -(orig.remise || 0));
      // Correction par nouvel enregistrement (jamais par suppression) -> tracée au journal des événements.
      logFiscalEvent('CORRECTION_AVOIR', orig.boutiqueId, { avoir: inv.num, factureOrigine: orig.num, montant: inv.total });
      return send(res, 201, { avoir: { numero: inv.num, total: inv.total, refDe: orig.num, empreinte: inv.hash.slice(0, 16) + '...' } });
    }

    if (req.method === 'GET' && path === '/api/invoices') {
      if (PG) return send(res, 200, await PG.listInvoices(user));
      const bId = user.role === 'admin' ? (u.searchParams.get('boutique') || null) : user.boutiqueId;
      const list = invoices
        .filter((i) => (bId ? i.boutiqueId === bId : true))
        .map((i) => ({ numero: i.num, date: i.date, boutique: i.boutiqueId, total: i.total, client: i.client, paiement: i.payment }));
      return send(res, 200, { count: list.length, factures: list });
    }

    // ---------------- FRANCHISES / BOUTIQUES (reseau) ----------------
    // Liste : identite + URLs pretes a partager. Un manager ne voit QUE sa boutique.
    // ---------------- KT_OFFICIELLE : boutiques officielles + releves de fin de mois (admin reseau) ----------------
    if (path === '/api/boutiques/officielle' || path.indexOf('/api/deferred/') === 0) {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      if (req.method === 'POST' && path === '/api/boutiques/officielle') {
        const b = await readJson(req); const id = String(b.id || '').trim().toLowerCase();
        if (!boutiques[id]) return send(res, 404, { error: 'Boutique inconnue' });
        if (b.officielle) boutiques[id].officielle = true; else delete boutiques[id].officielle;
        persist();
        return send(res, 200, { ok: true, id: id, officielle: !!boutiques[id].officielle });
      }
      if (req.method === 'GET' && path === '/api/deferred/statements') {
        let ym = String(u.searchParams.get('ym') || '').trim(); if (!/^\d{4}-\d{2}$/.test(ym)) ym = royCurrentYm();
        // Boutiques affichees : les officielles + celles qui ont deja des commandes a paiement differe ce mois-la.
        const ids = boutiqueIds().filter((id) => ktOfficielle(id) || supplyOrders.some((o) => o.boutiqueId === id && o.deferredPay && o.status !== 'annulee' && (o.deferredYm || '') === ym));
        const list = ids.map((id) => Object.assign(ktDeferredStatement(id, ym), { officielle: ktOfficielle(id) }));
        const tot = list.reduce((a, x) => { a.stock += x.stock.ttc; a.reste += x.resteTtc; a.regle += x.stock.ttc - x.resteTtc; return a; }, { stock: 0, regle: 0, reste: 0 });
        Object.keys(tot).forEach((k) => { tot[k] = Math.round(tot[k] * 100) / 100; });
        return send(res, 200, { ym: ym, mois: royMonthLabel(ym), currentYm: royCurrentYm(), statements: list, totals: tot, officielles: boutiqueIds().filter(ktOfficielle).length, kingbase: proPushConfigured() });
      }
      if (req.method === 'POST' && path === '/api/deferred/paid') {
        const b = await readJson(req); const id = String(b.boutiqueId || '').trim().toLowerCase(); const ym = String(b.ym || '').trim();
        if (!boutiques[id]) return send(res, 404, { error: 'Boutique inconnue' });
        if (!/^\d{4}-\d{2}$/.test(ym)) return send(res, 400, { error: 'Mois invalide' });
        if (b.paid === false) { if (boutiques[id].deferredPaid) delete boutiques[id].deferredPaid[ym]; }
        else {
          const stt = ktDeferredStatement(id, ym);
          if (!stt.stock.count) return send(res, 400, { error: 'Aucune commande à régler sur ce mois' });
          if (!boutiques[id].deferredPaid) boutiques[id].deferredPaid = {};
          boutiques[id].deferredPaid[ym] = { at: new Date().toISOString(), by: user.name || 'admin', ttc: stt.stock.ttc, orders: stt.orders.map((o) => o.numero) };
        }
        persist();
        return send(res, 200, { ok: true, statement: ktDeferredStatement(id, ym) });
      }
      return send(res, 404, { error: 'Route inconnue' });
    }

    if (req.method === 'GET' && path === '/api/boutiques') {
      const all = boutiqueIds().map((id) => {
        const b = boutiques[id];
        const hasPass = !!(process.env['COMPTOIR_PASS_' + id.toUpperCase()] || (b.cred && b.cred.salt));
        return { id: id, label: b.label || id, prefix: b.prefix || id.toUpperCase().slice(0, 4), seller: b.seller || SELLER_DEFAULT, motDePasseDefini: hasPass, email: b.email || '', pending: !!b.mustChangePw, officielle: !!b.officielle };
      });
      const list = user.role === 'admin' ? all : all.filter((b) => b.id === user.boutiqueId);
      return send(res, 200, { boutiques: list });
    }

    // Ajouter / mettre a jour une franchise (identite legale + mot de passe manager). Admin reseau uniquement.
    if (req.method === 'POST' && path === '/api/boutiques') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const b = await readJson(req);
      let id = (b.id || '').toString().trim().toLowerCase().replace(/[^a-z0-9]/g, '');
      if (!id) id = (b.label || '').toString().trim().toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 20);
      if (!id) return send(res, 400, { error: 'Identifiant de boutique requis (ex. lyon)' });
      if (id === 'admin') return send(res, 400, { error: 'Identifiant réservé' });
      if (!boutiques[id] && (franchisees[id] || sellers[id])) return send(res, 409, { error: 'Identifiant déjà utilisé par un compte (franchisé ou vendeur) : ' + id });
      const ex = boutiques[id] || {};
      const exSeller = ex.seller || {};
      const seller = {
        name: (b.name != null ? String(b.name) : exSeller.name || ('KINGSTON ' + id)).trim(),
        siren: (b.siren != null ? String(b.siren) : exSeller.siren || '').replace(/\s/g, ''),
        vat: (b.vat != null ? String(b.vat) : exSeller.vat || '').replace(/\s/g, ''),
        address: b.address != null ? String(b.address) : (exSeller.address || ''),
        zip: b.zip != null ? String(b.zip) : (exSeller.zip || ''),
        city: b.city != null ? String(b.city) : (exSeller.city || ''),
        country: 'FR',
      };
      const rec = {
        id: id,
        label: (b.label != null ? String(b.label) : ex.label || ('KINGSTON ' + id)).trim(),
        prefix: (b.prefix || ex.prefix || id).toString().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5) || id.toUpperCase(),
        seller: seller,
      };
      if (ex.cred) rec.cred = ex.cred;                                   // conserver le mot de passe existant
      if (b.password) rec.cred = makeStoredPass(b.password);             // (re)definir le mot de passe manager
      if (ex.email) rec.email = ex.email;                                // conserver l'e-mail rattache
      if (ex.mustChangePw) rec.mustChangePw = true;                      // conserver l'etat « 1re connexion en attente »
      if (ex.officielle) rec.officielle = true;                          // KT_OFFICIELLE : conserver la mention « boutique Kingston »
      if (ex.deferredPaid) rec.deferredPaid = ex.deferredPaid;           // KT_OFFICIELLE : conserver les releves regles
      if (typeof b.officielle === 'boolean') { if (b.officielle) rec.officielle = true; else delete rec.officielle; }
      if (b.email != null) { const _em = String(b.email).trim(); if (_em && !ktValidEmail(_em)) return send(res, 400, { error: 'E-mail invalide.' }); rec.email = _em; }
      let tempPassword = null;
      if (b.password) { tempPassword = String(b.password); rec.mustChangePw = true; }                              // rec.cred deja defini ci-dessus : mot de passe temporaire a changer
      else if (b.regenPassword || (!boutiques[id] && !rec.cred)) { tempPassword = genTempPass(); rec.cred = makeStoredPass(tempPassword); rec.mustChangePw = true; }   // nouveau compte / reinitialisation : mot de passe temporaire genere
      boutiques[id] = rec;
      if (!stock[id]) stock[id] = {};                                    // stock de la boutique
      fb(id);                                                            // etat fiscal de la boutique
      rebuildAccounts();                                                 // compte manager cree/mis a jour
      persist();
      const resp = { ok: true, boutique: { id: id, label: rec.label, prefix: rec.prefix, seller: rec.seller, email: rec.email || '', motDePasseDefini: !!(rec.cred || process.env['COMPTOIR_PASS_' + id.toUpperCase()]), pending: !!rec.mustChangePw, officielle: !!rec.officielle } };
      if (tempPassword) resp.tempPassword = tempPassword;   // affiche UNE seule fois a l'admin, a communiquer au franchise
      return send(res, 200, resp);
    }

    // Supprimer une franchise (OPERATION SENSIBLE) : admin reseau uniquement, avec confirmation explicite.
    // On retire l'acces manager, l'identite active et les compteurs OPERATIONNELS de la boutique.
    // Les factures et evenements fiscaux DEJA emis restent archives (obligation legale) : ils ne sont pas effaces.
    if (req.method === 'DELETE' && path.indexOf('/api/boutiques/') === 0) {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const id = decodeURIComponent(path.slice('/api/boutiques/'.length)).trim().toLowerCase();
      if (!id || !boutiques[id]) return send(res, 404, { error: 'Boutique inconnue' });
      if (boutiqueIds().length <= 1) return send(res, 400, { error: 'Impossible de supprimer la dernière boutique du réseau.' });
      // Double confirmation : le client doit renvoyer l'identifiant exact (corps JSON { confirm } ou ?confirm=).
      let confirm = '';
      try { const body = await readJson(req); if (body && body.confirm != null) confirm = String(body.confirm); } catch (e) {}
      if (!confirm) { const cu = u.searchParams.get('confirm'); if (cu) confirm = String(cu); }
      if (confirm.trim().toLowerCase() !== id) return send(res, 400, { error: 'Confirmation invalide : renvoie l\'identifiant exact de la boutique.' });
      const label = boutiques[id].label || id;
      delete boutiques[id];                                             // registre des franchises
      delete stock[id];                                                 // stock de la boutique
      delete seqByB[id]; delete gtByB[id]; delete gtAvoirsByB[id]; delete clotureSeqByB[id];   // compteurs fiscaux operationnels
      delete royaltiesRates[id]; delete royaltiesStatus[id];            // royalties
      delete posOrder[id];                                                // ordre d'affichage caisse
      for (const t of Object.keys(sessions)) { if (sessions[t] && sessions[t].boutiqueId === id) delete sessions[t]; }  // revoquer les sessions du manager
      rebuildAccounts();                                                // supprime le compte manager de la boutique
      persist();
      return send(res, 200, { ok: true, deleted: id, label: label });
    }

    // Ouvrir l'espace d'une franchise EN TANT QU'ADMIN, sans connaitre ni modifier le mot de passe du franchise.
    // Cree une session « manager » temporaire pour la boutique demandee. Admin reseau uniquement.
    // Le mot de passe et l'e-mail du franchise ne sont JAMAIS touches ; sa propre 1re connexion reste inchangee.
    if (req.method === 'POST' && path === '/api/admin/enter-boutique') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const body = await readJson(req);
      const id = String((body && body.id) || '').trim().toLowerCase();
      if (!id || !boutiques[id] || !accounts[id]) return send(res, 404, { error: 'Boutique inconnue' });
      const token = newSession(id);                          // session manager de la boutique (n'affecte pas le mot de passe)
      if (sessions[token]) sessions[token].viaAdmin = true;  // marqueur d'audit : espace ouvert par l'administrateur
      const a = accounts[id];
      return send(res, 200, { token: token, name: a.name, role: a.role, boutiqueId: a.boutiqueId, label: (boutiques[id].label || id), impersonating: true });
    }

    // Diagnostic e-mail : envoie un e-mail de test et renvoie le resultat EXACT de Brevo (pour comprendre pourquoi un envoi echoue). Admin uniquement.
    if (req.method === 'POST' && path === '/api/admin/test-email') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const body = await readJson(req);
      const to = String((body && body.to) || '').trim();
      if (!ktValidEmail(to)) return send(res, 400, { error: 'Indique une adresse e-mail valide.' });
      const html = '<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;color:#1a1a1a"><div style="background:#161310;color:#e6c884;padding:20px 24px;border-radius:14px 14px 0 0"><div style="font-size:22px;font-weight:800;letter-spacing:.12em">KINGSTON</div></div><div style="border:1px solid #ece7df;border-top:none;border-radius:0 0 14px 14px;padding:22px 24px"><p style="font-size:15px">Test d\'envoi réussi ✓</p><p style="color:#555;font-size:14px">Si tu reçois cet e-mail, la configuration d\'envoi de KINGTOOLS fonctionne : tes franchisés pourront recevoir leur code de réinitialisation de mot de passe.</p></div></div>';
      const r = await sendMail(to, 'Test d\'envoi KINGTOOLS', html);
      if (r.ok) return send(res, 200, { ok: true, to: to, from: MAIL_FROM, fromName: MAIL_FROM_NAME });
      return send(res, 200, { ok: false, code: r.code || null, status: r.status || null, error: r.error || 'Échec inconnu', from: MAIL_FROM });
    }

    // Sauvegardes : etat, declenchement manuel vers le stockage externe, telechargement local. Admin uniquement.
    if (req.method === 'GET' && path === '/api/admin/backup') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      let localData = null;
      try { if (!PG && fs.existsSync(DATA_FILE)) { const st = fs.statSync(DATA_FILE); localData = { bytes: st.size, modifiedAt: st.mtime.toISOString() }; } } catch (e) {}
      return send(res, 200, { configured: bkConfigured(), pg: !!PG, endpoint: bkConfigured() ? BK.endpoint : '', bucket: bkConfigured() ? BK.bucket : '', prefix: BK.prefix, running: bkRunning, state: backupState, localData: localData });
    }
    if (req.method === 'POST' && path === '/api/admin/backup/run') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const r = await bkRun('manuel');
      return send(res, 200, r);
    }
    if (req.method === 'GET' && path === '/api/admin/backup/download') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const env = bkBuildEnvelope();
      if (!env.ok) return send(res, 400, { error: env.error });
      const name = 'kingtools-sauvegarde-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json';
      res.writeHead(200, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'content-disposition': 'attachment; filename="' + name + '"', 'cache-control': 'no-store' }, res._cors || COMMON_CORS));
      return res.end(env.json);
    }

    // Changer SON PROPRE mot de passe (tout compte connecte). Sert au « mot de passe obligatoire a la 1re connexion ».
    if (req.method === 'POST' && path === '/api/account/password') {
      const body = await readJson(req);
      // Comptes franchise / vendeur : le mot de passe change dans LEUR fiche, jamais dans celle de la boutique active.
      if (user.kind === 'franchise' || user.kind === 'vendeur') {
        const rec = user.kind === 'franchise' ? franchisees[user.uname] : sellers[user.uname];
        if (!rec || !(rec.cred && rec.cred.salt)) return send(res, 400, { error: 'Compte inconnu' });
        if (!verifyStoredPass(rec.cred, (body && body.currentPassword) || '')) return send(res, 403, { error: 'Mot de passe actuel incorrect' });
        const knw = String((body && body.newPassword) || '');
        if (knw.length < 6) return send(res, 400, { error: 'Nouveau mot de passe : 6 caractères minimum.' });
        if (knw.toLowerCase() === DEFAULT_PASS) return send(res, 400, { error: 'Choisis un mot de passe différent de celui par défaut.' });
        if (body && body.email != null) { const em = String(body.email).trim(); if (em) { if (!ktValidEmail(em)) return send(res, 400, { error: 'E-mail invalide.' }); rec.email = em; } }
        if (user.kind === 'franchise' && !(rec.email && ktValidEmail(rec.email))) return send(res, 400, { error: 'E-mail valide requis (pour récupérer ton mot de passe en cas d\'oubli).' });
        rec.cred = makeStoredPass(knw); rec.mustChangePw = false;
        persist();
        return send(res, 200, { ok: true });
      }
      const uname = user.role === 'admin' ? 'admin' : user.boutiqueId;
      if (!uname || !credentials[uname]) return send(res, 400, { error: 'Compte inconnu' });
      if (!checkPass(uname, (body && body.currentPassword) || '')) return send(res, 403, { error: 'Mot de passe actuel incorrect' });
      const nw = String((body && body.newPassword) || '');
      if (nw.length < 6) return send(res, 400, { error: 'Nouveau mot de passe : 6 caractères minimum.' });
      if (nw.toLowerCase() === DEFAULT_PASS) return send(res, 400, { error: 'Choisis un mot de passe différent de celui par défaut.' });
      if (user.role === 'admin') {
        adminCred = makeStoredPass(nw);
        if (body && body.email != null) { const em = String(body.email).trim(); if (em) { if (!ktValidEmail(em)) return send(res, 400, { error: 'E-mail invalide.' }); adminEmail = em; } }
      } else {
        if (!boutiques[uname]) return send(res, 404, { error: 'Boutique inconnue' });
        const em = String((body && body.email) || boutiques[uname].email || '').trim();
        if (!ktValidEmail(em)) return send(res, 400, { error: 'E-mail valide requis (pour récupérer ton mot de passe en cas d\'oubli).' });
        boutiques[uname].cred = makeStoredPass(nw); boutiques[uname].email = em; boutiques[uname].mustChangePw = false;
      }
      rebuildAccounts();
      persist();
      return send(res, 200, { ok: true });
    }

    // « Mon compte » du compte connecte (surtout l'ADMIN reseau) : lire/modifier l'e-mail de recuperation et le mot de passe.
    // L'e-mail se change sans re-saisir le mot de passe ; le mot de passe exige le mot de passe actuel.
    if (path === '/api/account/me') {
      // Comptes franchise / vendeur : leur propre fiche (e-mail + mot de passe), independante de la boutique active.
      if (user.kind === 'franchise' || user.kind === 'vendeur') {
        const rec = user.kind === 'franchise' ? franchisees[user.uname] : sellers[user.uname];
        if (!rec) return send(res, 400, { error: 'Compte inconnu' });
        if (req.method === 'GET') {
          return send(res, 200, { role: user.role, kind: user.kind, boutiqueId: user.boutiqueId || null, label: rec.name || user.uname, email: rec.email || '', login: user.uname });
        }
        const kb = await readJson(req);
        let kpw = false;
        const kWants = kb && kb.newPassword != null && String(kb.newPassword) !== '';
        if (kWants) {
          if (!(rec.cred && rec.cred.salt) || !verifyStoredPass(rec.cred, (kb && kb.currentPassword) || '')) return send(res, 403, { error: 'Mot de passe actuel incorrect' });
          const knw = String(kb.newPassword);
          if (knw.length < 6) return send(res, 400, { error: 'Nouveau mot de passe : 6 caractères minimum.' });
          if (knw.toLowerCase() === DEFAULT_PASS) return send(res, 400, { error: 'Choisis un mot de passe différent de celui par défaut.' });
          rec.cred = makeStoredPass(knw); rec.mustChangePw = false; kpw = true;
        }
        if (kb && kb.email != null) { const em = String(kb.email).trim(); if (em && !ktValidEmail(em)) return send(res, 400, { error: 'E-mail invalide.' }); rec.email = em; }
        if (!kWants && !(kb && kb.email != null)) return send(res, 400, { error: 'Rien à modifier.' });
        persist();
        return send(res, 200, { ok: true, email: rec.email || '', passwordChanged: kpw });
      }
      const uname = user.role === 'admin' ? 'admin' : user.boutiqueId;
      if (!uname || !credentials[uname]) return send(res, 400, { error: 'Compte inconnu' });
      const curEmail = () => user.role === 'admin' ? adminEmail : ((boutiques[uname] && boutiques[uname].email) || '');
      if (req.method === 'GET') {
        const label = user.role === 'admin' ? (accounts.admin ? accounts.admin.name : 'Admin réseau') : ((boutiques[uname] && boutiques[uname].label) || uname);
        return send(res, 200, { role: user.role, boutiqueId: user.boutiqueId || null, label: label, email: curEmail(), login: uname });
      }
      const body = await readJson(req);
      let passwordChanged = false;
      const wantsPw = body && body.newPassword != null && String(body.newPassword) !== '';
      if (wantsPw) {
        if (!checkPass(uname, (body && body.currentPassword) || '')) return send(res, 403, { error: 'Mot de passe actuel incorrect' });
        const nw = String(body.newPassword);
        if (nw.length < 6) return send(res, 400, { error: 'Nouveau mot de passe : 6 caractères minimum.' });
        if (nw.toLowerCase() === DEFAULT_PASS) return send(res, 400, { error: 'Choisis un mot de passe différent de celui par défaut.' });
        if (user.role === 'admin') { adminCred = makeStoredPass(nw); }
        else { if (!boutiques[uname]) return send(res, 404, { error: 'Compte inconnu' }); boutiques[uname].cred = makeStoredPass(nw); boutiques[uname].mustChangePw = false; }
        passwordChanged = true;
      }
      if (body && body.email != null) {
        const em = String(body.email).trim();
        if (em && !ktValidEmail(em)) return send(res, 400, { error: 'E-mail invalide.' });
        if (user.role === 'admin') adminEmail = em;
        else if (boutiques[uname]) boutiques[uname].email = em;
      }
      if (!wantsPw && !(body && body.email != null)) return send(res, 400, { error: 'Rien à modifier.' });
      rebuildAccounts();
      persist();
      return send(res, 200, { ok: true, email: curEmail(), passwordChanged: passwordChanged });
    }

    if ((req.method === 'GET' || req.method === 'POST') && path === '/api/my-boutique') {
      const bId = user.boutiqueId;
      if (!bId || !boutiques[bId]) return send(res, 403, { error: 'Reserve aux managers de boutique' });
      const b = boutiques[bId];
      if (req.method === 'GET') {
        const sg = b.seller || {};
        return send(res, 200, { boutiqueId: bId, label: b.label || bId, email: b.email || '', seller: { name: sg.name || '', siren: sg.siren || '', vat: sg.vat || '', address: sg.address || '', zip: sg.zip || '', city: sg.city || '', phone: sg.phone || '', contact: sg.contact || '' } });
      }
      const body = await readJson(req);
      if (body.newPassword) {
        if (!checkPass(bId, body.currentPassword || '')) return send(res, 403, { error: 'Mot de passe actuel incorrect' });
        if (String(body.newPassword).length < 6) return send(res, 400, { error: 'Nouveau mot de passe : 6 caractères minimum.' });
        if (String(body.newPassword).toLowerCase() === DEFAULT_PASS) return send(res, 400, { error: 'Choisis un mot de passe différent de celui par défaut.' });
        b.cred = makeStoredPass(body.newPassword); b.mustChangePw = false;
      }
      if (body.email !== undefined) {                                   // e-mail de recuperation, modifiable depuis « Mon compte »
        const em = String(body.email || '').trim();
        if (em && !ktValidEmail(em)) return send(res, 400, { error: 'E-mail invalide.' });
        b.email = em;
      }
      const s = b.seller || {};
      const setIf = (k, val) => { if (val !== undefined && val !== null) s[k] = String(val).trim(); };
      setIf('name', body.name); setIf('siren', body.siren); setIf('vat', body.vat);
      setIf('address', body.address); setIf('zip', body.zip); setIf('city', body.city);
      setIf('phone', body.phone); setIf('contact', body.contact);
      s.country = s.country || 'FR';
      b.seller = s;
      rebuildAccounts();
      persist();
      return send(res, 200, { ok: true, seller: b.seller, email: b.email || '', passwordChanged: !!body.newPassword });
    }


    if (req.method === 'GET' && path === '/api/fiscal/verify') {
      if (PG) return send(res, 200, await PG.verifyChain(user));
      const fact = verifyChain();
      const evts = fiscal.verifyEventChain(fiscalEvents, fiscalKey);
      return send(res, 200, {
        conforme: fact.chainOk && evts.ok,
        chaineFactures: fact,
        chaineEvenements: evts,
        grandTotalPerpetuel: gtPerpetuel,
        grandTotalAvoirsPerpetuel: gtPerpetuelAvoirs,
      });
    }

    // ------------------- CONFORMITE CAISSE (loi anti-fraude TVA / NF525) -------------------
    // Etat fiscal : Grand Total perpetuel + compteurs (admin = reseau, sinon sa boutique).
    if (req.method === 'GET' && path === '/api/fiscal/etat') {
      const bId = user.role === 'admin' ? (u.searchParams.get('boutique') || null) : user.boutiqueId;
      const inScope = invoices.filter((i) => (bId ? i.boutiqueId === bId : true));
      const ventes = inScope.filter((i) => i.total >= 0);
      const clotures = fiscalEvents.filter((e) => /^CLOTURE_/.test(e.type) && (bId ? e.boutiqueId === bId : true));
      return send(res, 200, {
        boutique: bId || 'reseau',
        grandTotalPerpetuel: bId ? (gtByB[bId] || 0) : gtPerpetuel,            // GT de l'entite si ciblee, sinon reseau
        grandTotalAvoirsPerpetuel: bId ? (gtAvoirsByB[bId] || 0) : gtPerpetuelAvoirs,
        nbTickets: ventes.length,
        nbAvoirs: inScope.length - ventes.length,
        nbClotures: clotures.length,
        nbEvenements: fiscalEvents.length,
        derniereCloture: clotures.length ? clotures[clotures.length - 1].date : null,
      });
    }

    // Effectuer une cloture Z (journaliere) / M (mensuelle) / A (annuelle). Admin ou manager.
    if (req.method === 'POST' && path === '/api/fiscal/cloture') {
      if (user.role !== 'admin' && user.role !== 'manager') return send(res, 403, { error: 'Réservé au personnel' });
      const b = await readJson(req);
      const type = ['Z', 'M', 'A'].indexOf(b.type) >= 0 ? b.type : 'Z';
      const bId = user.role === 'admin' ? (b.boutiqueId || 'aix') : user.boutiqueId;
      const e = faireCloture(type, bId);
      return send(res, 201, { ok: true, cloture: e });
    }

    // Liste des clotures (filtre type + boutique).
    if (req.method === 'GET' && path === '/api/fiscal/clotures') {
      const bId = user.role === 'admin' ? (u.searchParams.get('boutique') || null) : user.boutiqueId;
      const type = u.searchParams.get('type') || '';
      const list = fiscalEvents
        .filter((e) => /^CLOTURE_/.test(e.type))
        .filter((e) => (bId ? e.boutiqueId === bId : true))
        .filter((e) => (type ? e.type === 'CLOTURE_' + type : true))
        .slice().sort((a, b2) => b2.seq - a.seq)
        .map((e) => ({ seq: e.seq, type: e.type, boutique: e.boutiqueId, date: e.date, signature: (e.sig || '').slice(0, 16), data: e.data }));
      return send(res, 200, { count: list.length, clotures: list });
    }

    // Journal des evenements (JET) : tous les evenements scelles, du plus recent au plus ancien.
    if (req.method === 'GET' && path === '/api/fiscal/journal-evenements') {
      const bId = user.role === 'admin' ? (u.searchParams.get('boutique') || null) : user.boutiqueId;
      const list = fiscalEvents
        .filter((e) => (bId ? (e.boutiqueId === bId || e.boutiqueId === null) : true))
        .slice().sort((a, b2) => b2.seq - a.seq)
        .map((e) => ({ seq: e.seq, type: e.type, boutique: e.boutiqueId, date: e.date, signature: (e.sig || '').slice(0, 16), data: e.data }));
      return send(res, 200, { count: list.length, evenements: list });
    }

    // Archive scellee + export de controle d'une periode (conservation + archivage).
    if (req.method === 'GET' && path === '/api/fiscal/archive') {
      const bId = user.role === 'admin' ? (u.searchParams.get('boutique') || null) : user.boutiqueId;
      const from = u.searchParams.get('from') || '';
      const to = u.searchParams.get('to') || '';
      const inRange = (iso) => { const d = (iso || '').slice(0, 10); if (from && d < from) return false; if (to && d > to) return false; return true; };
      const fact = invoices.filter((i) => (bId ? i.boutiqueId === bId : true)).filter((i) => inRange(i.date));
      const evts = fiscalEvents.filter((e) => (bId ? (e.boutiqueId === bId || e.boutiqueId === null) : true)).filter((e) => inRange(e.date));
      const archive = {
        type: 'archive-fiscale-scellee',
        logiciel: 'Comptoir', editeur: SELLER.name, siren: SELLER.siren,
        genereLe: new Date().toISOString(),
        perimetre: { boutique: bId || 'toutes', du: from || 'origine', au: to || 'aujourd\'hui' },
        grandTotalPerpetuel: gtPerpetuel, grandTotalAvoirsPerpetuel: gtPerpetuelAvoirs,
        verifChaineFactures: verifyChain(),
        verifChaineEvenements: fiscal.verifyEventChain(fiscalEvents, fiscalKey),
        factures: fact, evenements: evts,
      };
      archive.signatureGlobale = fiscal.archiveSignature(fact, evts, fiscalKey);
      return send(res, 200, archive);
    }

    // ---- Analyse globale : snapshot JSON complet et structure (lecture seule). ----
    // GET /api/analytics — admin : tout le reseau ; manager : sa boutique uniquement.
    if (req.method === 'GET' && path === '/api/analytics') {
      if (PG) return send(res, 501, { error: 'Analytics indisponible en mode PostgreSQL pour le moment' });
      const r2a = (n) => Math.round(n * 100) / 100;
      const nowA = new Date();
      const todayA = nowA.toISOString().slice(0, 10);
      const monthA = nowA.toISOString().slice(0, 7);
      const scopeA = user.role === 'admin' ? boutiqueIds() : [user.boutiqueId];
      const invsA = invoices.filter((i) => scopeA.indexOf(i.boutiqueId) >= 0);
      let caJourA = 0, caMoisA = 0, tJourA = 0, tMoisA = 0, caTotalA = 0, nbAvoirsA = 0;
      const byDayA = {}, byPayA = {}, byBtqA = {}, byProdA = {}, byHourA = {};
      invsA.forEach((i) => {
        const d = (i.date || '').slice(0, 10);
        const h = (i.date || '').slice(11, 13);
        caTotalA += i.total; if (i.total < 0) nbAvoirsA++;
        if (d === todayA) { caJourA += i.total; if (i.total >= 0) tJourA++; }
        if ((i.date || '').slice(0, 7) === monthA) { caMoisA += i.total; if (i.total >= 0) tMoisA++; }
        if (d) byDayA[d] = (byDayA[d] || 0) + i.total;
        if (h) byHourA[h] = (byHourA[h] || 0) + i.total;
        const pmA = String(i.payment || 'Autre'); byPayA[pmA] = (byPayA[pmA] || 0) + i.total;
        const bA = byBtqA[i.boutiqueId] = byBtqA[i.boutiqueId] || { ca: 0, tickets: 0 };
        bA.ca += i.total; if (i.total >= 0) bA.tickets++;
        (Array.isArray(i.lines) ? i.lines : []).forEach((l) => {
          const kA = l.produit || l.productId || 'inconnu';
          const eA = byProdA[kA] = byProdA[kA] || { ca: 0, qte: 0 };
          eA.ca += Number(l.prix) || 0; eA.qte++;
        });
      });
      const topProduitsA = Object.keys(byProdA)
        .map((k) => ({ produit: k, ca: r2a(byProdA[k].ca), ventes: byProdA[k].qte }))
        .sort((a, b) => b.ca - a.ca).slice(0, 20);
      const catAn = (() => { try { return allCatalog(); } catch (e) { return []; } })();
      const stockParBoutiqueA = scopeA.map((bid) => {
        const sb = stock[bid] || {};
        const produits = Object.keys(sb).map((pid) => {
          const p = catAn.find((c) => c.id === pid) || { name: pid, unit: 'u' };
          const e = sb[pid] || {};
          const lots = Array.isArray(e.lots) ? e.lots : [];
          const grammes = lots.reduce((s, l) => s + (Number(l.g) || 0), 0);
          return {
            id: pid, nom: p.name, unite: p.unit === 'g' ? 'g' : 'unite',
            grammes: p.unit === 'g' ? r2a(grammes) : null,
            unites: p.unit === 'g' ? null : (Number(e.units) || 0),
            nbLots: lots.length,
            lots: lots.map((l) => ({ lot: l.lot, g: l.g, exp: l.exp })),
          };
        });
        return { boutique: bid, produits: produits };
      });
      const alertesStockA = [];
      stockParBoutiqueA.forEach((sb) => sb.produits.forEach((p) => {
        const niveau = p.unite === 'g' ? p.grammes : p.unites;
        const seuil = p.unite === 'g' ? 50 : 10;
        if (niveau !== null && niveau <= seuil) alertesStockA.push({ type: 'stock_bas', boutique: sb.boutique, produit: p.nom, niveau: niveau, unite: p.unite, seuil: seuil });
        p.lots.forEach((l) => { if (l.exp && String(l.exp).slice(0, 7) <= monthA) alertesStockA.push({ type: 'lot_perime', boutique: sb.boutique, produit: p.nom, lot: l.lot, exp: l.exp }); });
      }));
      let chaineFacturesA = null, chaineEvenementsA = null;
      try { chaineFacturesA = verifyChain(); } catch (e) { chaineFacturesA = { erreur: e.message }; }
      try { chaineEvenementsA = fiscal.verifyEventChain(fiscalEvents, fiscalKey); } catch (e) { chaineEvenementsA = { erreur: e.message }; }
      const alertesConfigA = [];
      if (user.role === 'admin') {
        if (usingDefaultPass) alertesConfigA.push('Mots de passe PAR DEFAUT actifs — definir COMPTOIR_PASS_* avant ouverture publique.');
        if (String(LOYALTY_MODE).indexOf('demo') === 0) alertesConfigA.push('Fidelite en mode DEMO (myCred non branche).');
        if (!(entreprise && entreprise.siret)) alertesConfigA.push('SIRET/identite legale non renseignes dans Reglages — factures non valables.');
        if (!PG) alertesConfigA.push('Persistance memoire+fichier (PostgreSQL non active) — normal en phase actuelle.');
      }
      return send(res, 200, {
        version: 'analytics-v1',
        genereLe: nowA.toISOString(),
        perimetre: { role: user.role, boutiques: scopeA },
        systeme: { mode: PG ? 'postgresql' : 'memoire+fichier', uptimeSec: Math.round(process.uptime()), fidelite: LOYALTY_MODE, node: process.version },
        fiscal: {
          grandTotalPerpetuel: r2a(gtPerpetuel),
          grandTotalAvoirs: r2a(gtPerpetuelAvoirs),
          nbFactures: invoices.length,
          nbEvenements: fiscalEvents.length,
          clotures: clotureSeq,
          chaineFactures: chaineFacturesA,
          chaineEvenements: chaineEvenementsA,
        },
        ventes: {
          caJour: r2a(caJourA), ticketsJour: tJourA, panierMoyenJour: tJourA ? r2a(caJourA / tJourA) : 0,
          caMois: r2a(caMoisA), ticketsMois: tMoisA, panierMoyenMois: tMoisA ? r2a(caMoisA / tMoisA) : 0,
          caTotal: r2a(caTotalA), nbAvoirs: nbAvoirsA,
          parJour: Object.keys(byDayA).sort().map((d) => ({ date: d, ttc: r2a(byDayA[d]) })),
          parHeure: Object.keys(byHourA).sort().map((h) => ({ heure: h + 'h', ttc: r2a(byHourA[h]) })),
          parPaiement: Object.keys(byPayA).sort().map((m) => ({ moyen: m, ttc: r2a(byPayA[m]) })),
          parBoutique: Object.keys(byBtqA).map((b) => ({ boutique: b, ca: r2a(byBtqA[b].ca), tickets: byBtqA[b].tickets })),
          topProduits: topProduitsA,
        },
        stock: { parBoutique: stockParBoutiqueA, alertes: alertesStockA },
        commandes: { total: orders.length },
        alertesConfig: alertesConfigA,
      });
    }

    if (req.method === 'GET' && path === '/api/dashboard') {
      if (PG) return send(res, 200, await PG.dashboard(user));
      const r2 = (n) => Math.round(n * 100) / 100;
      const now = new Date();
      const today = now.toISOString().slice(0, 10);
      const month = now.toISOString().slice(0, 7);
      const scope = user.role === 'admin' ? boutiqueIds() : [user.boutiqueId];
      // Périmètre des KPIs/graphiques : réseau (admin) ou la boutique du manager. Optionnel ?boutique= pour l'admin.
      const sel = user.role === 'admin' ? (u.searchParams.get('boutique') || '') : user.boutiqueId;
      const kpiScope = sel ? [sel] : scope;
      const payNorm = (p) => { const s = String(p || '').toLowerCase(); if (/esp|cash|liquide/.test(s)) return 'Espèces'; if (/carte|cb|monetico|cic|bancaire|tpe/.test(s)) return 'Carte'; return p || 'Autre'; };
      const start = new Date(now); start.setDate(start.getDate() - 29); const startStr = start.toISOString().slice(0, 10);
      let caJour = 0, ticketsJour = 0, caMois = 0, ticketsMois = 0;
      const byDay = {}, byPay = {};
      invoices.filter((i) => kpiScope.indexOf(i.boutiqueId) >= 0).forEach((i) => {
        const d = (i.date || '').slice(0, 10);
        if (d === today) { caJour += i.total; if (i.total >= 0) ticketsJour++; }
        if ((i.date || '').slice(0, 7) === month) { caMois += i.total; if (i.total >= 0) ticketsMois++; }
        if (d >= startStr) { byDay[d] = (byDay[d] || 0) + i.total; const m = payNorm(i.payment); byPay[m] = (byPay[m] || 0) + i.total; }
      });
      const parJour = [];
      for (let k = 29; k >= 0; k--) { const dt = new Date(now); dt.setDate(dt.getDate() - k); const ds = dt.toISOString().slice(0, 10); parJour.push({ date: ds, ttc: r2(byDay[ds] || 0) }); }
      const parPaiement = Object.keys(byPay).sort().map((m) => ({ moyen: m, montant: r2(byPay[m]) }));
      const cat = (() => { try { return allCatalog(); } catch (e) { return []; } })();
      const perB = scope.map((id) => {
        let cj = 0, tj = 0, cm = 0;
        invoices.filter((i) => i.boutiqueId === id).forEach((i) => { const d = (i.date || '').slice(0, 10); if (d === today) { cj += i.total; if (i.total >= 0) tj++; } if ((i.date || '').slice(0, 7) === month) cm += i.total; });
        let alertes = 0; const stb = stock[id] || {};
        cat.forEach((p) => { const s = stb[p.id]; if (!s) return; if (p.unit === 'g') { if (totalGrams(s) < 25) alertes++; } else if ((s.units || 0) < 5) alertes++; });
        return { boutique: id, label: (boutiques[id] || {}).label || id, caJour: r2(cj), ticketsJour: tj, caMois: r2(cm), alertes: alertes, statut: 'Ouverte' };
      });
      return send(res, 200, {
        role: user.role, scope: scope, jour: today,
        kpis: { caJour: r2(caJour), ticketsJour: ticketsJour, panierMoyen: ticketsJour ? r2(caJour / ticketsJour) : 0, caMois: r2(caMois), ticketsMois: ticketsMois },
        parJour: parJour, parPaiement: parPaiement, boutiques: perB,
      });
    }

    // ---------------- Remise à zéro (mise en service réelle) ----------------
    // Efface ventes + chaîne fiscale + commandes (borne & réassort). GARDE catalogue, stock, identité, fidélité, pont.
    // Sauvegarde horodatée AVANT toute modification (les données test restent récupérables). Admin + phrase de confirmation.
    if (req.method === 'POST' && path === '/api/admin/reset') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Reserve a l administrateur reseau' });
      if (PG) return send(res, 501, { error: 'Indisponible en mode PostgreSQL' });
      // CONFORMITE (art. 286, I-3° bis du CGI — inalterabilite) : la remise a zero est VERROUILLEE en production.
      // Elle ne sert qu'avant le lancement reel (donnees de test) et exige la variable d'environnement COMPTOIR_ALLOW_RESET=1.
      if (process.env.COMPTOIR_ALLOW_RESET !== '1') return send(res, 403, { error: 'Remise à zéro désactivée en production (inaltérabilité des données de caisse). Réservée à la phase de test via COMPTOIR_ALLOW_RESET=1.' });
      let body = {}; try { body = await readJson(req); } catch (e) {}
      if (!body || body.confirm !== 'REMISE-A-ZERO') return send(res, 400, { error: 'Confirmation requise', confirmAttendu: 'REMISE-A-ZERO' });
      // 1) Sauvegarde horodatée AVANT toute modification — si elle échoue, on n'efface RIEN.
      let backupName = null;
      try {
        const bdir = pathmod.join(pathmod.dirname(DATA_FILE), 'comptoir-backups');
        if (!fs.existsSync(bdir)) fs.mkdirSync(bdir, { recursive: true });
        const bf = pathmod.join(bdir, 'comptoir-PRE-RESET-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
        if (fs.existsSync(DATA_FILE)) { fs.copyFileSync(DATA_FILE, bf); backupName = pathmod.basename(bf); }
      } catch (e) { return send(res, 500, { error: 'Sauvegarde pre-reset impossible (' + e.message + ') — remise a zero ANNULEE.' }); }
      const avant = { factures: invoices.length, commandesBorne: orders.length, reassort: supplyOrders.length, grandTotal: gtPerpetuel, evenementsFiscaux: fiscalEvents.length };
      // 2) Remise a zero des ventes + chaine fiscale + commandes (invoices est const -> on vide le tableau en place)
      invoices.length = 0; invoiceSeq = 0; lastHash = 'GENESIS';
      orders.length = 0; orderSeq = 1;
      supplyOrders.length = 0; supplySeq = 1;
      fiscalEvents.length = 0; fiscalSeq = 0; lastFiscalSig = 'GENESIS';
      clotureSeq = { Z: 0, M: 0, A: 0 };
      gtPerpetuel = 0; gtPerpetuelAvoirs = 0;
      seqByB = {}; gtByB = {}; gtAvoirsByB = {}; clotureSeqByB = {};
      // 3) Demarre la NOUVELLE chaine fiscale par un evenement de mise en service (documente le point de depart reel)
      logFiscalEvent('MISE_EN_SERVICE', null, { par: user.name || 'admin', motif: 'Remise a zero avant lancement reel', sauvegarde: backupName });
      persist();
      return send(res, 200, { ok: true, message: 'Systeme remis a zero, pret pour le lancement reel.', sauvegarde: backupName, avant: avant, apres: { factures: invoices.length, commandesBorne: orders.length, reassort: supplyOrders.length, grandTotal: gtPerpetuel, evenementsFiscaux: fiscalEvents.length } });
    }

    // ---------------- CHALLENGE / COMPÉTITION : classement des boutiques par CA (jour + mois) ----------------
    // Leaderboard "Mario Kart" : VISIBLE PAR TOUS les comptes (admin + managers) pour la compétition réseau.
    // Chaque boutique voit en direct où elle se situe vs les autres. #1 = plus gros CA.
    if (req.method === 'GET' && path === '/api/challenge') {
      const now = new Date();
      const today = ktParisDay(now);
      // Historique : ?date=YYYY-MM-DD permet de revoir le classement d'un jour passe (7 jours max).
      // Rien n'est stocke : les classements sont recalcules depuis les factures, donc le resultat
      // d'une journee terminee est fige par construction.
      const HIST_DAYS = 8;
      const minDate = new Date(Date.parse(today+'T12:00:00Z') - (HIST_DAYS - 1)*86400000).toISOString().slice(0,10);
      const asked = String(u.searchParams.get('date') || '').slice(0, 10);
      let day = today;
      if (/^\d{4}-\d{2}-\d{2}$/.test(asked)) day = asked < minDate ? minDate : (asked > today ? today : asked);
      const month = day.slice(0, 7);
      const r2 = (n) => Math.round(n * 100) / 100;
      function board(pred) {
        const rows = boutiqueIds().map((id) => {
          const b = boutiques[id];
          const inv = invoices.filter((i) => i.boutiqueId === id && pred(ktParisDay(i.date)));
          const ca = inv.reduce((a, i) => a + i.total, 0);
          const tickets = inv.filter((i) => i.total >= 0).length;
          return { boutique: id, label: (b && b.label) || id, ca: r2(ca), tickets: tickets };
        });
        rows.sort((a, x) => (x.ca - a.ca) || (x.tickets - a.tickets) || a.label.localeCompare(x.label));
        rows.forEach((row, i) => { row.rang = i + 1; });
        return rows;
      }
      const jour = board((d) => d.slice(0, 10) === day);
      const mois = board((d) => d.slice(0, 7) === month);
      return send(res, 200, {
        generatedAt: now.toISOString(),
        jour: day,
        today: today,
        isToday: day === today,
        minDate: minDate,
        histDays: HIST_DAYS,
        moisLabel: month,
        you: user.role === 'admin' ? null : user.boutiqueId,
        classementJour: jour,
        classementMois: mois,
      });
    }

    // ---------------- IDENTITÉ DE L'ENTREPRISE (émetteur légal des factures) ----------------
    if (req.method === 'GET' && path === '/api/company') {
      return send(res, 200, { entreprise: entrepriseSafe() });
    }
    if (req.method === 'POST' && path === '/api/company') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const b = await readJson(req);
      const str = (v) => (v == null ? '' : String(v)).slice(0, 120);
      if ('denomination' in b) entreprise.denomination = str(b.denomination).trim();
      if ('adresse' in b) entreprise.adresse = str(b.adresse).trim();
      if ('codePostal' in b) entreprise.codePostal = str(b.codePostal).trim();
      if ('ville' in b) entreprise.ville = str(b.ville).trim();
      if ('siret' in b) entreprise.siret = str(b.siret).replace(/\s/g, '');
      if ('tva' in b) entreprise.tva = str(b.tva).replace(/\s/g, '').toUpperCase();
      if ('contactPrenom' in b) entreprise.contactPrenom = str(b.contactPrenom).trim();
      if ('contactNom' in b) entreprise.contactNom = str(b.contactNom).trim();
      if ('telephone' in b) entreprise.telephone = str(b.telephone).trim();
      if ('factureAuto' in b) entreprise.factureAuto = !!b.factureAuto;
      persist();
      return send(res, 200, { ok: true, entreprise: entrepriseSafe() });
    }

    // ---------------- FACTURE : données complètes d'une vente, prêtes pour impression ----------------
    if (req.method === 'GET' && path === '/api/facture') {
      const num = u.searchParams.get('num') || '';
      const inv = invoices.find((i) => i.num === num);
      if (!inv) return send(res, 404, { error: 'Facture introuvable' });
      if (user.role !== 'admin' && inv.boutiqueId !== user.boutiqueId) return send(res, 403, { error: 'Hors de votre boutique' });
      const bq = boutiques[inv.boutiqueId] || {};
      const sl = inv.seller || sellerFor(inv.boutiqueId);
      const em = (inv.emetteur && (inv.emetteur.denomination || inv.emetteur.siret || inv.emetteur.tva)) ? inv.emetteur : entrepriseSafe();
      const lignes = (inv.lines || []).map((l) => {
        const ttc = l.prix;
        const rate = (typeof l.vat === 'number') ? l.vat : 0.2;
        const ht = Math.round((ttc / (1 + rate)) * 100) / 100;
        return { produit: l.produit, detail: l.detail || '', qty: l.qty || null, grams: l.grams || null, prixTTC: ttc, ht: ht, tva: rate };
      });
      const montants = inv.tva
        ? { ht: inv.tva.totalHT, tva: inv.tva.totalTVA, ttc: inv.total, ventilation: inv.tva.ventilation || [] }
        : { ht: Math.round((inv.total / 1.2) * 100) / 100, tva: Math.round((inv.total - inv.total / 1.2) * 100) / 100, ttc: inv.total, ventilation: [] };
      return send(res, 200, {
        numero: inv.num, date: inv.date, avoir: inv.total < 0, refDe: inv.avoirDe || null,
        boutique: inv.boutiqueId, boutiqueLabel: bq.label || inv.boutiqueId,
        vendeur: { name: sl.name, address: sl.address, zip: sl.zip, city: sl.city, country: sl.country || 'FR' },
        emetteur: em, client: inv.client || '', paiement: inv.payment, lignes: lignes, montants: montants,
      });
    }

    // Entrée de stock avec un NUMÉRO DE LOT choisi (produit entrant / arrivage). Admin ou manager (sa boutique).
    // ---- Ajustement manuel du stock : motif OBLIGATOIRE, mouvement trace (persiste + JET) ----


    // KT_QUICK_PRODUCT_LABELS_20261008 : printing only, no inventory mutation.
    if(req.method==='GET'&&path==='/api/stock/product-labels'){
      if(!['admin','manager'].includes(user.role))return send(res,403,{error:'Réservé au personnel.'});
      const bc=u.searchParams.get('scope')==='basecamp';if(bc&&user.role!=='admin')return send(res,403,{error:'Réservé à Basecamp.'});
      const bId=user.role==='admin'?(u.searchParams.get('boutiqueId')||'aix'):user.boutiqueId;
      const catalog=bc?allProProducts():allCatalog().filter(p=>!p.boutiqueId||p.boutiqueId===bId);
      const products=catalog.map(p=>{
        const x=(stock[bId]||{})[p.id]||{};
        const source=bc?whLots(p.id):(p.unit==='g'?x.lots||[]:x.unitLots||[]);
        const groups={};for(const l of source){const qty=bc?l.qty:p.unit==='g'?l.g:l.qty,code=bc?l.kingstonCode:l.lot,expiry=bc?l.expiry:ktLotExpiry(l);
          if(!(qty>0)||!code||(expiry&&expiry<ktParisDay(Date.now())))continue;
          if(!groups[code])groups[code]={code,qty:0,ddm:l.ddm||'',expiry:expiry||'',originKnown:bc?!!l.receiptId:l.originKnown===true};
          if(groups[code].expiry!==(expiry||''))groups[code].ambiguous=true;
          groups[code].qty+=qty;
        }
        return {id:p.id,name:p.name,unit:p.unit,lots:Object.values(groups).filter(l=>!l.ambiguous)};
      }).filter(p=>p.lots.length);
      const pid=u.searchParams.get('productId');if(!pid)return send(res,200,{products});
      const p=products.find(p=>p.id===pid),l=p?.lots.find(l=>l.code===u.searchParams.get('code'));
      if(!p||!l)return send(res,409,{error:'Lot indisponible, périmé ou sans numéro. Actualisez la liste.'});
      const size=Number(u.searchParams.get('size')),count=Number(u.searchParams.get('count'));
      if(!(p.unit==='g'?(bc?[100,2,5,10]:[2,5,10]).includes(size):size===1)||!Number.isSafeInteger(count)||count<1||count>500)return send(res,400,{error:'Format ou nombre d’étiquettes invalide (1 à 500).'});
      if(size*count>l.qty+1e-8)return send(res,409,{error:'Le nombre demandé dépasse la quantité disponible de ce lot.'});
      return send(res,200,{title:p.name,kind:bc&&size===100?'franchise':'client',labels:Array.from({length:count},()=>({product:p.name,qty:size,unit:p.unit,lot:l.code,kingstonLot:l.code,prelabel:bc&&size===100,ddm:l.ddm,expiry:l.expiry,originKnown:l.originKnown})),printOnly:true});
    }

    if(path==='/api/stock/count'){
      if(!['admin','manager'].includes(user.role))return send(res,403,{error:'Réservé au personnel autorisé.'});
      if(PG)return send(res,503,{error:'Comptage indisponible sur ce stockage.'});
      const b=req.method==='POST'?await readJson(req):Object.fromEntries(u.searchParams);
      const bId=user.role==='admin'?(b.boutiqueId||'aix'):user.boutiqueId,p=findProduct(b.productId);
      if(!p||(p.boutiqueId&&p.boutiqueId!==bId))return send(res,404,{error:'Produit introuvable dans cette boutique.'});
      if(req.method==='GET')return send(res,200,{product:p.name,unit:p.unit,rows:ktCountRows(bId,p)});
      if(req.method!=='POST')return send(res,405,{error:'Méthode invalide.'});
      const requestId=String(b.requestId||'');if(!requestId||requestId.length>100)return send(res,400,{error:'Identifiant de comptage requis.'});
      const duplicate=stockMoves.find(m=>m.requestId===requestId&&m.boutiqueId===bId);if(duplicate)return send(res,200,{ok:true,mouvement:duplicate,replayed:true});
      const row=ktCountRows(bId,p).find(l=>l.key===String(b.key));
      if(!row||row.code!==b.code||row.qty!==Number(b.expected))return send(res,409,{error:'Le stock a changé. Rouvrez la fiche avant de confirmer.'});
      const qty=Math.round(Number(b.qty)*1000)/1000,reason=b.noReason===true?'Sans justification':String(b.motif||'').trim().slice(0,500);
      if(b.qty==null||b.qty===''||!Number.isFinite(qty)||qty<0||qty>10000000||(p.unit!=='g'&&!Number.isSafeInteger(qty)))return send(res,400,{error:'Quantité réelle invalide.'});
      if(!reason)return send(res,400,{error:'Saisissez un motif ou choisissez Sans justification.'});
      const delta=Math.round((qty-row.qty)*1000)/1000;if(!delta)return send(res,400,{error:'Le stock est déjà égal à cette quantité.'});
      const old=JSON.parse(JSON.stringify(stock[bId]||{})),len=stockMoves.length;
      try{
        const sk=stock[bId]||(stock[bId]={});let x=sk[p.id];if(!x)x=sk[p.id]=p.unit==='g'?{lots:[]}:{units:0,unitLots:[]};
        if(row.key==='legacy'){if(p.unit==='g')x.lots.push({lot:'',g:qty,exp:''});else x.units=(x.units||0)+delta;}
        else{const lot=(p.unit==='g'?x.lots:x.unitLots)[Number(row.key)];lot[p.unit==='g'?'g':'qty']=qty;
          if(p.unit!=='g')x.units+=delta;
          if(p.unit==='g'){let excess=Math.max(0,(lot.packages||[]).reduce((n,a)=>n+a.remainingGrams,0)-qty);for(const pack of lot.packages||[]){let take=Math.min(excess,pack.remainingGrams);pack.remainingGrams-=take;excess-=take;}}
        }
        const move={id:stockMoves.length+1,requestId,date:new Date().toISOString(),par:user.name||user.uname||user.role,role:user.role,boutiqueId:bId,productId:p.id,produit:p.name,lot:row.code,sens:delta>0?'ajout':'retrait',quantite:Math.abs(delta),unite:p.unit==='g'?'g':'u',motif:reason,sansJustification:b.noReason===true,avant:row.qty,apres:qty,stockApres:p.unit==='g'?totalGrams(x):x.units,type:'comptage'};
        stockMoves.push(move);writeDataFileNow();return send(res,201,{ok:true,mouvement:move});
      }catch(e){stock[bId]=old;stockMoves.length=len;return send(res,503,{error:'Comptage non enregistré : '+e.message});}
    }
    if(req.method==='GET'&&path==='/api/stock/discrepancies'){
      if(user.role!=='admin')return send(res,403,{error:'Réservé à l’administrateur réseau.'});
      const from=u.searchParams.get('from')||'0000-01-01',to=u.searchParams.get('to')||'9999-12-31',bt=u.searchParams.get('boutique')||'',pid=u.searchParams.get('productId')||'',lot=u.searchParams.get('lot')||'';
      const within=d=>{const day=ktParisDay(new Date(d));return day>=from&&day<=to;};
      const rows=stockMoves.filter(m=>(!bt||m.boutiqueId===bt)&&(!pid||m.productId===pid)&&(!lot||String(m.lot||'').toLowerCase().includes(lot.toLowerCase()))&&within(m.date));const groups={};
      function group(b,unit){const k=b+'|'+unit;return groups[k]||(groups[k]={boutiqueId:b,boutique:(boutiques[b]||{}).label||b,unit,loss:0,gain:0,sold:0});}
      rows.forEach(m=>{const g=group(m.boutiqueId,m.unite);g[m.sens==='retrait'?'loss':'gain']+=m.quantite;});
      invoices.filter(i=>i.total>0&&within(i.date)&&(!bt||i.boutiqueId===bt)).forEach(i=>(i.lines||[]).forEach(l=>{if((!pid||l.productId===pid)&&l.productId!=='libre'){const g=group(i.boutiqueId,l.grams?'g':'u');g.sold+=lot?(l.lots||[]).filter(x=>String(x.lot||'').toLowerCase().includes(lot.toLowerCase())).reduce((n,x)=>n+Number(x.qty||0),0):Number(l.grams||l.qty||0);}}));
      return send(res,200,{rows:rows.slice().reverse().map(m=>({...m,boutique:(boutiques[m.boutiqueId]||{}).label||m.boutiqueId})),summary:Object.values(groups).map(g=>({...g,rate:g.sold?g.loss/g.sold*100:null})),boutiques:Object.keys(boutiques).map(id=>({id,label:boutiques[id].label||id}))});
    }

    if (req.method === 'POST' && path === '/api/stock/adjust') {
      if (user.role !== 'admin' && user.role !== 'manager') return send(res, 403, { error: 'Reserve au personnel' });
      const b = await readJson(req);
      const bId = user.role === 'admin' ? (b.boutiqueId || 'aix') : user.boutiqueId;
      const p = findProduct(b.productId); if (!p) return send(res, 404, { error: 'Produit introuvable' });
      const motif = String((b && b.motif) || '').trim();
      if (motif.length < 3) return send(res, 400, { error: 'Motif obligatoire (3 caracteres minimum)' });
      const qty = Math.round((Number(b.qty) || 0) * 100) / 100;
      if (!qty || qty <= 0) return send(res, 400, { error: 'Quantite invalide' });
      const sens = b.sens === 'retrait' ? 'retrait' : 'ajout';
      if (!stock[bId]) stock[bId] = {};
      const sk = stock[bId];
      try {
        if (p.unit === 'g') {
          if (!sk[p.id] || !Array.isArray(sk[p.id].lots)) sk[p.id] = { lots: [] };
          if (sens === 'ajout') {
            const lot = (b.lot && String(b.lot).trim()) || ('AJUST-' + new Date().toISOString().slice(2, 16).replace(/[-:T]/g, ''));
            const exp = (b.exp && String(b.exp).trim()) || (function () { const d2 = new Date(); d2.setMonth(d2.getMonth() + 18); return d2.toISOString().slice(0, 7); })();
            sk[p.id].lots.push({ lot: lot, g: qty, exp: exp, coa: (b.coa || '—') });
          } else {
            decrementFEFO(bId, p.id, qty);
          }
        } else {
          if (!sk[p.id] || typeof sk[p.id].units !== 'number') sk[p.id] = { units: 0 };
          if (sens === 'ajout') sk[p.id].units += Math.round(qty);
          else decrementUnits(bId, p.id, Math.round(qty));
        }
      } catch (e) { return send(res, 400, { error: e.message }); }
      const apres = p.unit === 'g' ? totalGrams(sk[p.id]) : sk[p.id].units;
      const move = {
        id: stockMoves.length + 1,
        date: new Date().toISOString(),
        par: user.name || user.role,
        role: user.role,
        boutiqueId: bId,
        productId: p.id, produit: p.name,
        sens: sens, quantite: qty, unite: p.unit === 'g' ? 'g' : 'u',
        motif: motif,
        stockApres: Math.round(apres * 100) / 100,
      };
      stockMoves.push(move);
      try { logFiscalEvent('AJUSTEMENT_STOCK', bId, { produit: p.name, sens: sens, quantite: qty, motif: motif }); } catch (e) {}
      persist();
      return send(res, 201, { ok: true, mouvement: move });
    }

    // ---- Historique des mouvements de stock manuels ----
    if (req.method === 'GET' && path === '/api/stock/moves') {
      const bId = user.role === 'admin' ? (u.searchParams.get('boutique') || null) : user.boutiqueId;
      const pid = u.searchParams.get('productId') || null;
      const list = stockMoves
        .filter(function (m) { return (!bId || m.boutiqueId === bId) && (!pid || m.productId === pid); })
        .slice(-200).reverse();
      return send(res, 200, { count: list.length, mouvements: list });
    }

    if (req.method === 'POST' && path === '/api/stock/lot') {
      if (user.role !== 'admin' && user.role !== 'manager') return send(res, 403, { error: 'Réservé au personnel' });
      const b = await readJson(req);
      const bId = user.role === 'admin' ? (b.boutiqueId || 'aix') : user.boutiqueId;
      const p = findProduct(b.productId); if (!p) return send(res, 404, { error: 'Produit introuvable' });
      if (!stock[bId]) stock[bId] = {};
      const sk = stock[bId];
      if (p.unit === 'g') {
        const g = Math.max(0, Number(b.g) || Number(b.qty) || 0); if (g <= 0) return send(res, 400, { error: 'Quantité (g) requise' });
        const lot = (b.lot && String(b.lot).trim()) || ('LOT-' + new Date().toISOString().slice(0, 10));
        const exp = (b.exp && String(b.exp).trim()) || (function () { const d = new Date(); d.setMonth(d.getMonth() + 18); return d.toISOString().slice(0, 7); })();
        if (!sk[p.id] || !Array.isArray(sk[p.id].lots)) sk[p.id] = { lots: [] };
        sk[p.id].lots.push({ lot: lot, g: g, exp: exp });
      } else {
        const units = Math.max(0, Math.floor(Number(b.units) || Number(b.qty) || 0)); if (units <= 0) return send(res, 400, { error: 'Quantité requise' });
        if (!sk[p.id] || typeof sk[p.id].units !== 'number') sk[p.id] = { units: 0 };
        sk[p.id].units += units;
      }
      persist();
      return send(res, 200, { ok: true });
    }

    // ---------------- VUE RÉSEAU (admin) : tous les franchisés d'un coup d'œil ----------------
    if (req.method === 'GET' && path === '/api/network/overview') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const cat = allCatalog();
      const rows = boutiqueIds().map((id) => {
        const bq = boutiques[id]; const sk = stock[id] || {};
        let inStock = 0, low = 0, out = 0;
        for (const p of cat) {
          if (p.boutiqueId && p.boutiqueId !== id) continue;   // produit propre a une autre boutique : hors compteurs
          const s = sk[p.id];
          const q = p.unit === 'g' ? totalGrams(s) : (s ? (s.units || 0) : 0);
          if (q > 0) inStock++;
          if (p.unit === 'g') { if (q > 0 && q <= 10) low++; else if (q <= 0) out++; } else { if (q > 0 && q <= 3) low++; else if (q <= 0) out++; }
        }
        const so = supplyOrders.filter((o) => o.boutiqueId === id);
        const ventes = invoices.filter((i) => i.boutiqueId === id && i.total >= 0);
        return { id: id, label: bq.label || id, siren: (bq.seller && bq.seller.siren) || '', pontOnline: pontOnline(id), pontPaired: pontPaired(id), produitsEnStock: inStock, stockBas: low, ruptures: out, aTraiter: so.filter((o) => o.status === 'envoyee' || o.status === 'preparation').length, reassortEnCours: so.filter((o) => o.status !== 'recue' && o.status !== 'attente' && o.status !== 'annulee').length, reassortTotal: so.filter((o) => o.status !== 'annulee').length, ventes: ventes.length, ca: Math.round(ventes.reduce((a, i) => a + i.total, 0) * 100) / 100 };
      });
      return send(res, 200, { boutiques: rows, totalProduits: cat.length, totalATraiter: rows.reduce((a, r) => a + r.aTraiter, 0) });
    }

    // ---------------- RÉASSORT PRO (B2B) : les franchisés commandent leur stock au réseau ----------------
    if(path==='/api/pro/shipping/config'||path==='/api/pro/shipping/quote'){
      if(user.role!=='admin'&&user.role!=='manager')return send(res,403,{error:'Acces refuse'});
      try {
        if(path.endsWith('/quote')&&req.method==='POST'){if(proBlockedFor(user))return send(res,403,{error:proBlockMessage(user)});return send(res,200,ktShipQuote(await readJson(req),user));}
        if(user.role!=='admin')return send(res,403,{error:'Reserve a l administrateur'});
        var cfg;if(req.method==='GET')cfg=ktShipConfig();else if(req.method==='POST')cfg=ktShipSave(await readJson(req),user);else return send(res,405,{error:'Methode invalide'});
        return send(res,200,{config:cfg,revision:crypto.createHash('sha256').update(JSON.stringify(cfg)).digest('hex'),products:allProProducts().filter(function(p){return !whService(p);}).map(function(p){return {id:p.id,name:p.name,unit:p.unit};})});
      }catch(e){return send(res,e.status||400,{error:e.message});}
    }
    if(req.method==='GET'&&path==='/api/pro/deferred'){
      if(!['admin','manager'].includes(user.role))return send(res,403,{error:'Accès refusé'});
      return send(res,200,{rows:kdRows(user)});
    }
    const kdRoute=path.match(/^\/api\/pro\/orders\/(\d+)\/deferred$/);
    if(req.method==='POST'&&kdRoute){try{
      const o=supplyOrders.find(x=>x.id===Number(kdRoute[1]));if(!o)whFail('Commande introuvable.',404);
      if(PG)whFail('Livraison différée indisponible avec ce mode de stockage.',503);const b=await readJson(req);const result=kdChange(o,b,user);schedulePushProStock([b.productId]);return send(res,200,result);
    }catch(e){return send(res,e.status||400,{error:e.message});}}
    if(req.method==='GET'&&path==='/api/pro/receiving'){
      if(PG)return send(res,503,{error:'Parcours de réception indisponible avec ce mode de stockage.'});
      if(!['admin','manager'].includes(user.role))return send(res,403,{error:'Réservé au responsable boutique.'});
      return send(res,200,{lots:krList(user)});
    }
    const krRoute=path.match(/^\/api\/pro\/orders\/(\d+)\/(receiving|receive-all|issue-order|package|package-labels|resolve-receiving)$/);
    if(krRoute){try{
      if(PG)whFail('Parcours de réception indisponible avec ce mode de stockage.',503);
      const o=supplyOrders.find(o=>o.id===Number(krRoute[1]));if(!o)whFail('Commande introuvable.',404);krAccess(user,o);
      if(req.method==='POST'&&krRoute[2]==='issue-order'){
        const b=await readJson(req),message=whText(b.message,500),pending=krEntries(o).filter(x=>!x.p.reception?.validatedAt&&kdPartReady(o,x.it));
        if(o.restocked||!pending.length)whFail('Aucune réception en attente pour cette commande.',409);
        if(message.length<5)whFail('Décrivez le problème constaté.');
        krAtomic(o,()=>{for(const {p} of pending){p.reception=p.reception||{};p.reception.arrivedAt=p.reception.arrivedAt||Date.now();p.reception.issue=message;p.reception.issueAt=Date.now();p.reception.issueBy=user.name||user.role;}});
        return send(res,200,{ok:true});
      }
      if(req.method==='POST'&&krRoute[2]==='receive-all')return send(res,200,krReceiveOrder(o,await readJson(req),user));
      if(req.method==='POST'&&krRoute[2]==='receiving')return send(res,200,{lot:krReceive(o,await readJson(req),user)});
      if(req.method==='POST'&&krRoute[2]==='package')return send(res,200,krPackage(o,await readJson(req),user));
      if(req.method==='POST'&&krRoute[2]==='resolve-receiving'){
        if(user.role!=='admin')whFail('Réservé à Basecamp.',403);const b=await readJson(req),{it,p}=krFind(o,b.code),note=whText(b.note,500);
        if(!p.reception?.issue||note.length<5)whFail('Anomalie et résolution documentée requises.');
        krAtomic(o,()=>{(p.reception.resolutions||(p.reception.resolutions=[])).push({issue:p.reception.issue,note,at:Date.now(),by:user.name});p.reception.issue='';});return send(res,200,{lot:krView(o,it,p)});
      }
      if(req.method==='GET'&&krRoute[2]==='package-labels'){
        const {it,p}=krFind(o,u.searchParams.get('code')),l=krStored(o,it,p),batch=l?.packages?.find(x=>x.id===u.searchParams.get('batch'));
        if(!batch)whFail('Conditionnement introuvable.',404);return send(res,200,krPackageLabels(o,it,p,batch));
      }
      return send(res,405,{error:'Méthode invalide.'});
    }catch(e){return send(res,e.status||400,{error:e.message});}}
    // KT_BASECAMP_ANALYSIS_20261013: only admin-approved franchise documents.
    if(req.method==='POST'&&path==='/api/pro/lot-analysis'){
      if(user.role!=='admin')return send(res,403,{error:'Réservé à Basecamp.'});
      try{const b=await readJson(req),l=warehouse.lots.find(l=>l.id===b.lotId);if(!l)whFail('Lot introuvable.',404);
        if((l.analysis?.updatedAt||'')!==(b.previous||''))whFail('Analyse modifiée entre-temps. Actualisez la fiche.',409);
        const value=String(b.url||'').trim();let url='';if(value){let parsed;try{parsed=new URL(value);}catch(e){whFail('Lien HTTPS du PDF requis.');}if(parsed.protocol!=='https:'||parsed.username||parsed.password||value.length>2000)whFail('Lien HTTPS du PDF requis.');if(b.reviewed!==true)whFail('Confirmez que le PDF destiné aux franchisés ne contient aucune information du fournisseur initial.');url=parsed.href;}
        whCommit(()=>{l.analysis={url,updatedAt:new Date().toISOString(),reviewed:!!url};whMove('Analyse Basecamp',l.pid,l.kingstonCode,0,url?'Rapport franchisé associé au lot':'Rapport retiré',user,{lotId:l.id});});
        return send(res,200,{ok:true});
      }catch(e){return send(res,e.status||400,{error:e.message});}
    }
    if(req.method==='GET'&&path==='/api/trace/lot'){
      const code=String(u.searchParams.get('code')||'').trim();if(!code)return send(res,400,{error:'Numéro de lot requis.'});
      const rows=ktTrace(user,'').filter(r=>(user.role==='admin'?[r.franchiseCode,r.kingstonCode,r.supplierCode,r.lotId]:[r.franchiseCode,r.kingstonCode]).includes(code));
      // KT_QR_BASECAMP_LOT_20261013: warehouse lots exist before franchise distribution.
      const warehouseLots=user.role==='admin'?warehouse.lots.filter(l=>l.kingstonCode===code||l.id===code).map(l=>({id:l.id,analysisUpdatedAt:l.analysis?.updatedAt||'',code:l.kingstonCode,product:(allProProducts(true).find(p=>p.id===l.pid)||{}).name||l.pid,qty:l.qty,supplier:l.supplier||'',supplierCode:l.code||'',ddm:l.ddm||'',expiry:l.expiry||'',received:l.received||''})):[];
      if(user.role!=='admin')rows.forEach(r=>{delete r.supplier;delete r.supplierCode;delete r.receiptId;delete r.receiptDate;delete r.franchiseCodeHistory;});
      const sales=ktSalesTrace(user,code);if(!rows.length&&!sales.length&&!warehouseLots.length)return send(res,404,{error:'Lot introuvable dans votre boutique. Connectez-vous à Basecamp pour un lot non encore attribué.'});
      const allowed=new Set(rows.map(r=>r.lotId));const analyses=warehouse.lots.filter(l=>user.role==='admin'?(l.kingstonCode===code||l.id===code):allowed.has(l.id)).map(l=>({code:l.kingstonCode,ddm:l.ddm||'',expiry:l.expiry||'',supplier:'Basecamp',url:l.analysis?.reviewed?l.analysis.url:''}));
      return send(res,200,{analyses,rows,sales,warehouseLots,receiving:krList(user).filter(r=>[r.code,r.kingstonCode].includes(code))});
    }
    const labelRoute=path.match(/^\/api\/pro\/orders\/(\d+)\/labels$/);
    if(req.method==='GET'&&labelRoute){try{const o=supplyOrders.find(o=>o.id===Number(labelRoute[1]));if(!o)whFail('Commande introuvable.',404);return send(res,200,ktOrderLabels(o,user));}catch(e){return send(res,e.status||400,{error:e.message});}}
    if(req.method==='GET'&&path==='/api/trace/sale-labels'){try{const inv=invoices.find(i=>i.num===u.searchParams.get('num'));if(!inv)whFail('Ticket introuvable.',404);return send(res,200,ktSaleLabels(inv,user));}catch(e){return send(res,e.status||400,{error:e.message});}}
    const ktInvoiceRoute=path.match(/^\/api\/pro\/orders\/(\d+)\/invoice$/);
    if(req.method==='GET'&&ktInvoiceRoute){
      const invoiceOrder=supplyOrders.find(o=>o.id===Number(ktInvoiceRoute[1]));
      if(!invoiceOrder)return send(res,404,{error:'Commande introuvable'});
      try{const doc=await ktProInvoice(invoiceOrder,user);res.writeHead(200,{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="'+doc.filename+'"','Content-Length':doc.pdf.length,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});return res.end(doc.pdf);}
      catch(e){return send(res,e.status||502,{error:e.status?e.message:'Téléchargement de la facture impossible. Réessaie ou contacte Kingston.'});}
    }
    const ktRetry=path.match(/^\/api\/pro\/orders\/(\d+)\/(?:shipping-retry|payment-retry)$/);
    if(req.method==='POST'&&ktRetry){
      const so=supplyOrders.find(o=>o.id===Number(ktRetry[1]));if(!so)return send(res,404,{error:'Commande introuvable'});
      try{const order=await ktRecoverPayment(so,user);return send(res,200,{ok:true,order});}catch(e){return send(res,e.status||409,{error:e.message});}
    }
    const ktLotEditRoute=path.match(/^\/api\/pro\/orders\/(\d+)\/franchise-lot$/);
    if(req.method==='POST'&&ktLotEditRoute){
      if(user.role!=='admin')return send(res,403,{error:'Réservé à l’administrateur réseau.'});
      var targetOrder=supplyOrders.find(function(o){return o.id===Number(ktLotEditRoute[1]);});if(!targetOrder)return send(res,404,{error:'Commande introuvable'});
      return send(res,409,{error:'Les numéros de lot franchise sont attribués automatiquement et ne sont plus modifiables.'});
    }
    if(req.method==='GET'&&path==='/api/pro/notifications'){if(user.role!=='manager'||!user.boutiqueId)return send(res,403,{error:'Réservé à la boutique connectée.'});return send(res,200,{notifications:ktOrderNotifications(user),receivingCount:new Set(krList(user).filter(r=>r.ready&&!r.received).map(r=>r.orderId)).size});}
    // Consultation réservée à Basecamp : origine et stock actuel dans chaque boutique.
    if(req.method==='GET'&&path==='/api/pro/network-lots'){
      if(user.role!=='admin')return send(res,403,{error:'Réservé à l’administrateur réseau.'});
      const orders=new Map(supplyOrders.map(o=>[o.id,o]));
      const rows=ktTrace(user,'').filter(r=>r.qty>0).map(r=>{
        const o=orders.get(r.orderId),it=o.items.find(it=>it.productId===r.productId);
        const parts=(it.warehouseLots||[]).filter(p=>p.id===r.lotId&&p.franchiseCode===r.franchiseCode);
        const part=parts.length===1?parts[0]:null,received=!!(o.restocked||part?.reception?.validatedAt),stored=part&&received?krStored(o,it,part):null;
        return {...r,received,stockQty:stored?(it.unit==='g'?stored.g:stored.qty):null,stockUnit:it.unit==='g'?'g':'u boutique',issue:part?.reception?.issue||''};
      });
      return send(res,200,{rows});
    }
    if(req.method==='GET'&&path==='/api/pro/trace'){if(user.role!=='admin'&&user.role!=='manager')return send(res,403,{error:'Acces refuse'});return send(res,200,{rows:ktTrace(user,u.searchParams.get('q'))});}
    if (path === '/api/pro/inventory' || path.indexOf('/api/pro/inventory/') === 0) {
      if (user.role !== 'admin') return send(res, 403, { error: 'Reserve a l administrateur reseau.' });
      try {
        if (PG) return send(res, 503, { error: 'Suivi des receptions indisponible avec ce mode de stockage.' });
        if (req.method === 'GET' && path === '/api/pro/inventory') return send(res, 200, whSnapshot());
        if(req.method==='GET'&&path==='/api/pro/inventory/lot')return send(res,200,ktLotHistory(u.searchParams.get('id')));
        if (req.method !== 'POST') return send(res, 405, { error: 'Methode non autorisee.' });
        var wb = await readJson(req), wa = path.slice('/api/pro/inventory/'.length);
        if (['manual-lot','receipt','product','settings','retailmap','price','lotprice','adjust','out','allocate','archive','restore','internalcode'].indexOf(wa) < 0) return send(res,404,{error:'Operation inconnue.'});
        var wr = wa === 'receipt' ? whReceipt(wb,user) : whMutate(wa,wb,user);
        return send(res, 200, Object.assign(wr, { inventory: whSnapshot() }));
      } catch (e) { return send(res,e.status || 400,{error:e.message}); }
    }
    if(path==='/api/pro/order-settings'){
      if(user.role!=='admin')return send(res,403,{error:'Réservé à l’administrateur réseau.'});
      try{
        if(PG)whFail('Réglages indisponibles avec ce mode de stockage.',503);
        if(req.method==='GET')return send(res,200,{config:ktOrderSteps(),products:allProProducts().map(p=>({id:p.id,name:p.name,unit:proUnitInfo(p).unit,step:ktOrderStep(p)}))});
        if(req.method!=='POST')return send(res,405,{error:'Méthode non autorisée.'});
        var b=await readJson(req),prev=ktOrderSteps();if(b.version!==prev.version)whFail('Les réglages ont changé. Rechargez cet onglet.',409);
        function validStep(v){if(typeof v!=='number'||!Number.isSafeInteger(v)||v<1||v>100000)whFail('Chaque palier doit être un entier entre 1 et 100 000.');return v;}
        var next={version:prev.version+1,grams:validStep(b.grams),pouches:validStep(b.pouches),units:validStep(b.units),products:{}};
        if(!b.products||typeof b.products!=='object'||Array.isArray(b.products))whFail('Réglages produits invalides.');
        Object.keys(b.products).forEach(function(id){whProduct(id);next.products[id]=validStep(b.products[id]);});
        whCommit(function(){warehouse.orderSteps=next;});return send(res,200,{ok:true,config:next});
      }catch(e){return send(res,e.status||400,{error:e.message});}
    }
    if (req.method === 'GET' && path === '/api/pro/catalog') {
      // Boutique bloquee par l'admin : pas de catalogue, seulement le message (200 pour un affichage propre cote app).
      if (user.role === 'manager' && royOverdue(user.boutiqueId)) await royWithin(royRefreshBoutique(user.boutiqueId, 5000), 4000);   // paiement tout juste fait ? on relit kingbase
      if (proBlockedFor(user)) return send(res, 200, Object.assign({ products: [], rate: proRate, source: 'kingbase' }, proBlockPayload(user)));
      const usePro = (proProducts.length + proExtras.length) > 0;   // kingbase branche (ou references manuelles) -> catalogue de gros
      // Les FRANCHISES ne voient que les produits reellement suivis en stock chez Basecamp (proStock defini,
      // meme a 0 = rupture affichee). Un produit sans stock suivi est retire de leur catalogue a commander.
      // L'admin voit TOUT (il gere le stock et decide ce qui est propose).
      const src = usePro
        ? (user.role === 'admin' ? allProProducts() : allProProducts().filter((p) => proStock[p.id] != null))
        : allCatalog().filter((p) => !p.boutiqueId);   // le reassort reseau ignore les produits propres a une boutique
      const list = src.map((p) => {
        const pi = proUnitInfo(p);
        const retail = p.unit === 'g' ? ((p.tiers && p.tiers[0]) ? p.tiers[0][1] : 0) : (p.price || 0);
        const row = { id: p.id, name: p.name, cat: p.cat, img: p.img || '', unit: p.unit, pro: pi ? pi.price : null, proUnit: pi ? pi.unit : 'u', step: ktOrderStep(p), retail: usePro ? null : retail, lot: user.role==='admin'?(proLots[p.id] || ''):'', stock: whAvailable(p.id) };
        if (user.role === 'admin' && proBuyPrice[p.id] != null) row.buyPrice = proBuyPrice[p.id];   // prix d'achat : ADMIN uniquement
        return row;
      });
      const wooOrdersUrl = PRO_WP_URL + '/wp-admin/edit.php?post_type=shop_order';
      return send(res, 200, { rate: usePro ? 1 : proRate, products: list, source: usePro ? 'kingbase' : 'retail', lastSync: usePro ? lastProSync : lastWooSync, autoSync: true, wooOrdersUrl: wooOrdersUrl, wooLive: !!proConnector });
    }
    if (req.method === 'POST' && path === '/api/pro/sync') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Reserve a l administrateur' });
      const r = await syncProCatalog();
      if (r && r.error) return send(res, 502, r);
      return send(res, 200, Object.assign({ ok: true, lastSync: lastProSync }, r));
    }
    // L'admin attribue un n0 de lot a un produit de gros : il sera repris sur chaque nouvelle commande de
    // reassort (ligne de la commande/facture WooCommerce kingbase). Vide => on retire le lot du produit.
    if (req.method === 'POST' && path === '/api/pro/lots') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const b = await readJson(req);
      const pid = String(b.productId || '').slice(0, 80);
      if (!pid) return send(res, 400, { error: 'Produit manquant' });
      const lot = String(b.lot || '').trim().slice(0, 60);
      if (lot) proLots[pid] = lot; else delete proLots[pid];
      persist();
      return send(res, 200, { ok: true, productId: pid, lot: lot });
    }
    // ---- STOCK & PRIX GROSSISTE (Basecamp / kingbase.fr) : gestion ADMIN dans KINGTOOLS (reference) ----
    if (req.method === 'GET' && path === '/api/pro/stock') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      let vAchat = 0, vGros = 0;
      const rows = allProProducts().map((p) => {
        const pi = proUnitInfo(p);
        const stq = proStock[p.id] != null ? proStock[p.id] : null;
        const bp = proBuyPrice[p.id] != null ? proBuyPrice[p.id] : null;
        if (stq != null && bp != null) vAchat += stq * bp;
        if (stq != null && pi.price != null) vGros += stq * pi.price;
        return { id: p.id, name: p.name, cat: p.cat, img: p.img || '', unit: p.unit, wooId: p.wooId || null, proPrice: pi.price, sitePrice: (typeof p.proPrice === 'number' ? p.proPrice : null), sellOverride: proSellPrice[p.id] != null, buyPrice: bp, stock: stq, lot: proLots[p.id] || '', extra: p.source === 'manuel' };
      });
      return send(res, 200, { products: rows, valeurAchat: Math.round(vAchat * 100) / 100, valeurGros: Math.round(vGros * 100) / 100, push: { configured: proPushConfigured(), state: proStockPush }, site: PRO_WP_URL });
    }
    if (req.method === 'POST' && path === '/api/pro/stock') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const b = await readJson(req);
      // Une ligne (productId + champs) ou un LOT de lignes (items:[...]) pour « Tout enregistrer ».
      const reqs = Array.isArray(b.items) ? b.items : [b];
      if (!reqs.length) return send(res, 400, { error: 'Rien à enregistrer.' });
      // 1) VALIDATION complete avant toute ecriture (un lot est applique en entier, ou pas du tout).
      const num = (v) => Math.round(Number(v) * 100) / 100;
      for (const it of reqs) {
        const pid = String((it && it.productId) || '').slice(0, 80);
        const p = allProProducts().find((x) => x.id === pid);
        if (!p) return send(res, 404, { error: 'Produit de gros inconnu (' + (pid || '?') + ') — synchronise d\'abord le catalogue kingbase.' });
        if (whLots(pid).length && (it.stock !== undefined || it.delta !== undefined || it.buyPrice !== undefined)) return send(res,409,{error:'Produit suivi par lots : utilisez sa fiche dans Produits & stocks.'});
        if (it.stock !== undefined && it.stock !== null && it.stock !== '' && !(Math.floor(Number(it.stock)) >= 0)) return send(res, 400, { error: 'Quantité invalide (' + p.name + ').' });
        if (it.buyPrice !== undefined && it.buyPrice !== null && it.buyPrice !== '' && !(num(it.buyPrice) >= 0)) return send(res, 400, { error: 'Prix d\'achat invalide (' + p.name + ').' });
        if (it.sellPrice !== undefined && it.sellPrice !== null && it.sellPrice !== '' && !(num(it.sellPrice) >= 0)) return send(res, 400, { error: 'Prix de vente invalide (' + p.name + ').' });
      }
      // 2) APPLICATION
      const pushIds = []; const results = [];
      for (const it of reqs) {
        const pid = String(it.productId).slice(0, 80);
        const beforeStock = proStock[pid];
        let touched = false;
        if (it.stock !== undefined) {
          if (it.stock === null || it.stock === '') { if (proStock[pid] != null) { delete proStock[pid]; touched = true; } }
          else { proStock[pid] = Math.floor(Number(it.stock)); touched = true; }
        }
        if (it.delta !== undefined) { const dq = Math.floor(Number(it.delta) || 0); proStock[pid] = Math.max(0, (proStock[pid] || 0) + dq); touched = true; }
        if (it.buyPrice !== undefined) {
          if (it.buyPrice === null || it.buyPrice === '') delete proBuyPrice[pid];
          else proBuyPrice[pid] = num(it.buyPrice);
        }
        if (it.sellPrice !== undefined) {
          if (it.sellPrice === null || it.sellPrice === '') { if (proSellPrice[pid] != null) { delete proSellPrice[pid]; touched = true; } }
          else { const spv = num(it.sellPrice); if (proSellPrice[pid] !== spv) touched = true; proSellPrice[pid] = spv; }
        }
        whLegacyStock(pid, beforeStock, user, 'Ancien ecran stock grossiste');
        if (it.buyPrice !== undefined && Object.prototype.hasOwnProperty.call(warehouse.legacyCosts,pid)) warehouse.legacyCosts[pid] = proBuyPrice[pid] == null ? null : proBuyPrice[pid];
        if (touched && pushIds.indexOf(pid) < 0) pushIds.push(pid);
        results.push({ productId: pid, stock: proStock[pid] != null ? proStock[pid] : null, buyPrice: proBuyPrice[pid] != null ? proBuyPrice[pid] : null, sellPrice: proSellPrice[pid] != null ? proSellPrice[pid] : null });
      }
      persist();
      if (pushIds.length) schedulePushProStock(pushIds);
      const first = results[0] || {};
      return send(res, 200, Array.isArray(b.items) ? { ok: true, saved: results.length, results: results } : Object.assign({ ok: true }, first));
    }
    // ---- IMPORT D'INVENTAIRE Basecamp (admin) : colle des lignes « Nom : quantite ». Une ligne sans
    // « : nombre » devient un titre de section (categorie des lignes suivantes). Produit connu (site ou
    // manuel, rapprochement par nom normalise) -> stock mis a jour ; inconnu -> cree en produit manuel (grammes).
    if (req.method === 'POST' && path === '/api/pro/stock/import') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const b = await readJson(req);
      const lines = String(b.text || '').split(/\r?\n/);
      const byNorm = {};
      allProProducts().forEach((p) => { byNorm[proNorm(p.name)] = p; });
      for (const raw of lines) {
        const match = raw.trim().match(/^(.+?)\s*[:=]\s*([\d\s]+)\s*(?:g|gr|grammes?|u)?\s*$/i);
        const known = match && byNorm[proNorm(match[1])];
        if (known && whLots(known.id).length) return send(res,409,{error:'Import refuse : '+known.name+' est suivi par lots. Utilisez une reception ou une correction de lot.'});
      }
      const updated = [], created = [], ignored = [], pushIds = [];
      let cat = '';
      let kxSeq = 0;
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        const m = line.match(/^(.+?)\s*[:=]\s*([\d\s]+)\s*(?:g|gr|grammes?|u)?\s*$/i);
        if (!m) { cat = line.replace(/\s*:\s*$/, '').trim().slice(0, 40); continue; }
        const name = m[1].trim().slice(0, 80);
        const qty = Math.floor(Number(m[2].replace(/\s+/g, '')));
        if (!name || !(qty >= 0)) { ignored.push(line.slice(0, 60)); continue; }
        const norm = proNorm(name);
        let p = byNorm[norm];
        if (!p) {
          p = { id: 'kx' + Date.now().toString(36) + (kxSeq++).toString(36), source: 'manuel', custom: true, name: name, cat: cat || 'Gros', img: '', unit: 'g' };
          proExtras.push(p); byNorm[norm] = p;
          created.push({ name: name, cat: p.cat, qty: qty });
        } else {
          updated.push({ name: p.name, qty: qty });
        }
        const beforeStock = proStock[p.id];
        proStock[p.id] = qty;
        whLegacyStock(p.id,beforeStock,user,'Import inventaire historique');
        pushIds.push(p.id);
      }
      if (!updated.length && !created.length) return send(res, 400, { error: 'Aucune ligne « Nom : quantité » reconnue.' });
      persist();
      if (pushIds.length) schedulePushProStock(pushIds);
      return send(res, 200, { ok: true, updated: updated, created: created, ignored: ignored, total: updated.length + created.length });
    }
    // Renomme un produit du reassort (admin) : effet immediat dans KINGTOOLS ; si le produit est lie au
    // site (wooId) le nouveau nom est aussi pousse vers Woo ; le renommage survit aux synchros (proRename).
    if (req.method === 'POST' && path === '/api/pro/rename') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const b = await readJson(req);
      const pid = String(b.productId || '').slice(0, 80);
      const name = String(b.name == null ? '' : b.name).trim().slice(0, 80);
      if (!name) return send(res, 400, { error: 'Le nom ne peut pas être vide.' });
      const p = allProProducts().find((x) => x.id === pid);
      if (!p) return send(res, 404, { error: 'Produit de gros inconnu.' });
      const avant = p.name;
      p.name = name;
      if (p.source !== 'manuel') proRename[pid] = name;   // produit du site : memorise pour survivre aux synchros
      persist();
      let pushSite = false;
      if (p.wooId != null && proPushConfigured()) {
        pushSite = true;
        setTimeout(async () => {   // envoi non bloquant vers kingbase (meme mecanique que le stock)
          try {
            const auth = 'Basic ' + Buffer.from(PRO_WC_KEY + ':' + PRO_WC_SECRET).toString('base64');
            await wooFetch(PRO_WP_URL + '/wp-json/wc/v3/products/' + p.wooId, {
              method: 'PUT', headers: { 'Authorization': auth, 'content-type': 'application/json' },
              body: JSON.stringify({ name: name }),
            });
          } catch (e) {}
        }, 50);
      }
      return send(res, 200, { ok: true, productId: pid, name: name, avant: avant, pushSite: pushSite });
    }
    // Retire un produit grossiste ajoute a la main (et nettoie son stock/prix/lot).
    if (req.method === 'POST' && path === '/api/pro/extras/delete') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const b = await readJson(req);
      const id = String(b.id || '');
      const i = proExtras.findIndex((p) => p.id === id);
      if (i < 0) return send(res, 404, { error: 'Produit manuel introuvable.' });
      if (whLots(id).length || warehouse.moves.some(function(m){return m.pid===id;})) return send(res,409,{error:'Ce produit possede un historique de stock et ne peut pas etre supprime.'});
      return send(res,409,{error:'Utilisez Retirer du catalogue dans la fiche produit pour conserver son historique.'});
      const gone = proExtras.splice(i, 1)[0];
      delete proStock[id]; delete proBuyPrice[id]; delete proSellPrice[id]; delete proLots[id];
      persist();
      return send(res, 200, { ok: true, removed: gone.name });
    }
    if (req.method === 'POST' && path === '/api/pro/stock/push') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const r = await pushProStockToWoo(null);
      return send(res, 200, Object.assign({ configured: proPushConfigured() }, r));
    }
    if (req.method === 'POST' && path === '/api/pro/orders') {
      if (user.role !== 'admin' && user.role !== 'manager') return send(res, 403, { error: 'Réservé au personnel' });
      if (proBlockedFor(user)) return send(res, 403, Object.assign({ error: proBlockMessage(user) }, proBlockPayload(user)));   // blocage admin ou redevance impayee
      const b = await readJson(req);
      const bId = user.role === 'admin' ? (b.boutiqueId || 'aix') : user.boutiqueId;
      const requestId=String(b.requestId||'');const requestHash=crypto.createHash('sha256').update(JSON.stringify([bId,b.items,b.ship,b.shippingMode,b.shippingFingerprint])).digest('hex');
      if(requestId){if(!/^[a-zA-Z0-9_-]{12,100}$/.test(requestId))return send(res,400,{error:'Identifiant de commande invalide'});const replay=supplyOrders.find(o=>o.requestId===requestId);if(replay){if(replay.requestHash!==requestHash)return send(res,409,{error:'Identifiant deja utilise avec un autre panier'});return send(res,201,{ok:true,order:replay,replayed:true});}}
      const items = []; let total = 0;
      const usePro = (proProducts.length + proExtras.length) > 0;
      for (const it of (Array.isArray(b.items) ? b.items : [])) {
        const p = findProProduct(it.productId); if (!p) continue; if(warehouse.archived[p.id])return send(res,409,{error:'Produit retire du catalogue : '+p.name});
        // Produit kingbase NON suivi en stock : retire du catalogue des franchises -> non commandable par eux.
        if (usePro && user.role !== 'admin' && allProProducts().some((x) => x.id === p.id) && proStock[p.id] == null) continue;
        const pi = proUnitInfo(p); if (!pi) continue;
        const qty = Number(it.qty);
        try{ktCheckOrderQty(p,qty);}catch(e){return send(res,e.status||400,{error:e.message});}
        const up = (pi.price != null ? pi.price : 0);
        const lineTotal = Math.round(up * qty * 100) / 100; total += lineTotal;
        items.push({ productId: p.id, name: p.name, unit: pi.unit, qty: qty, unitPrice: pi.price, lineTotal: lineTotal, lot: proLots[p.id] || '' });
      }
      if (!items.length) return send(res, 400, { error: 'Commande de réassort vide' });
      var shippingQuote;
      try{shippingQuote=ktShipQuote({items:items.map(function(it){return {productId:it.productId,qty:it.qty};}),mode:b.shippingMode,zip:(b.ship||{}).zip,country:(b.ship||{}).country||'FR'},user);if(b.shippingFingerprint!==shippingQuote.fingerprint)whFail('Les tarifs ou le panier ont change. Recalculez les frais avant de valider.',409);}catch(e){return send(res,e.status||400,{error:e.message});}
      // STOCK GROSSISTE : refuse la commande si les quantites depassent le disponible (produits suivis).
      const manque = []; const requested = {};
      for (const it of items) requested[it.productId] = (requested[it.productId] || 0) + it.qty;
      for (const it of items) { const dispo = whAvailable(it.productId); if (dispo != null && requested[it.productId] > dispo) manque.push(it.name + ' (' + dispo + ' ' + it.unit + ' dispo)'); }
      if (manque.length) return send(res, 409, { error: 'Stock grossiste insuffisant — ' + manque.join(' · ') });
      total = shippingQuote.total;
      // Adresse de LIVRAISON saisie par le franchise (obligatoire cote app). Le grossiste (kingbase) en a besoin
      // pour expedier ; elle alimente l'adresse d'expedition de la commande WooCommerce.
      const ship = (b.ship && typeof b.ship === 'object') ? {
        name: String(b.ship.name || '').slice(0, 120),
        address: String(b.ship.address || '').slice(0, 200),
        zip: String(b.ship.zip || '').slice(0, 20),
        city: String(b.ship.city || '').slice(0, 100),
        phone: String(b.ship.phone || '').slice(0, 40),
      } : null;
      // Statut 'attente' : la commande N'EST PAS validee/transmise au reseau tant que le franchise n'a pas paye.
      // Elle bascule en 'envoyee' (validee) automatiquement quand le paiement Woo est detecte (voir GET ci-dessous).
      const o = { id: supplySeq, numero: 'PRO-' + String(supplySeq).padStart(4, '0'), boutiqueId: bId, items: items, total: total, status: 'attente', ts: Date.now(), by: user.name || null, ship: ship, shippingQuote:shippingQuote,shipChoice:shippingQuote.mode,shippingReady:false,requestId:requestId,requestHash:requestHash };
      supplySeq++; supplyOrders.push(o);
      // RESERVATION : decremente immediatement le stock grossiste (restaure si la commande est annulee).
      const touchedIds = [];
      for (const it of items) { if (proStock[it.productId] != null) {
        it.warehouseLots = whTake(it.productId,it.qty,user,o.numero+' · '+bId);
        it.lot = ktCustomerLotText(it);
        proStock[it.productId] = whRound(Math.max(0, proStock[it.productId] - it.qty));
        whReprice(it.productId); touchedIds.push(it.productId);
      } }
      if (touchedIds.length) o.stockDebited = true;
      persist();
      if (touchedIds.length) schedulePushProStock(touchedIds);
      // Reflet WooCommerce sur kingbase.fr (site grossiste) : creer une vraie commande (statut pending,
      // PAYABLE par le franchise) que l'admin gere dans Woo. NON bloquant : si kingbase est injoignable /
      // cle absente, la commande de reassort reste valide dans Comptoir.
      try {
        if (proConnector && typeof proConnector.createSupplyOrder === 'function') {
          const sl = sellerFor(bId);
          const shipAddr = o.ship ? { name: o.ship.name || sl.name, address: o.ship.address, zip: o.ship.zip, city: o.ship.city, country: 'FR', phone: o.ship.phone || '' } : null;
          const wr = await proConnector.createSupplyOrder({ items: ktSupplyPublicItems(o.items), boutique: (boutiques[bId] && (boutiques[bId].label || bId)) || bId, numero: o.numero, by: o.by, email: (boutiques[bId] && boutiques[bId].email) || '', billing: { name: sl.name, address: sl.address, zip: sl.zip, city: sl.city, country: sl.country || 'FR' }, shipping: shipAddr });
          if (wr && wr.order_id) { o.wooOrderId = wr.order_id; o.wooUrl = wr.admin_url || null; o.payUrl=null; o.wooStatus=wr.status||null;persist();try{await ktWooShipping(o,wr.pay_url);}catch(e){o.shippingError=e.message;}persist(); }
        }
      } catch (e) { o.wooError = String((e && e.message) || e); }
      // KT_OFFICIELLE : boutique Kingston -> commande validee tout de suite, reglement au releve de fin de mois.
      if (ktOfficielle(bId)) { ktDeferredValidate(o, user); await ktDeferredWoo(o); persist(); }
      return send(res, 201, { ok: true, order: o });
    }
    if (req.method === 'GET' && path === '/api/pro/orders') {
      if (proBlockedFor(user)) return send(res, 200, Object.assign({ orders: [] }, proBlockPayload(user)));   // page fermee pour cette boutique
      await refreshWooOrders(user);
      const list = supplyOrders.filter((o) => user.role === 'admin' ? true : o.boutiqueId === user.boutiqueId).slice().sort((a, b) => b.id - a.id);
      let assigned=false;list.forEach(o=>{if(!['attente','annulee'].includes(o.status)&&(o.items||[]).some(it=>(it.warehouseLots||[]).some(p=>!p.franchiseCode))){ktFranchiseLots(o);assigned=true;}});if(assigned)writeDataFileNow();
      return send(res, 200, { orders: list });
    }
    // ---- BASE CAMP : tableau de bord franchiseur (admin) — reassort a traiter + royalties manquantes ----
    if (req.method === 'GET' && path === '/api/basecamp') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      if(u.searchParams.get('sync')!=='0')refreshWooOrders(user).catch(()=>{});
      const now = Date.now();const scope=String(u.searchParams.get('boutique')||'');if(scope&&!boutiques[scope])return send(res,400,{error:'Boutique inconnue'});const period=['day','month','year'].includes(u.searchParams.get('period'))?u.searchParams.get('period'):'day';
      const OPEN = ['envoyee', 'preparation', 'preparee', 'expediee', 'retrait'];
      const orders = supplyOrders.filter((o) => OPEN.indexOf(o.status) >= 0 && (!scope||o.boutiqueId===scope)).map((o) => {
        const since = o.paidAt || o.ts || now;
        const nItems = (o.items || []).reduce((a, it) => a + (it.qtyConfirmed != null ? it.qtyConfirmed : it.qty), 0);
        return { id: o.id, numero: o.numero, deferredPay: !!o.deferredPay, boutiqueId: o.boutiqueId, label: (boutiques[o.boutiqueId] && boutiques[o.boutiqueId].label) || o.boutiqueId,
          status: o.status, ts: o.ts || null, paidAt: o.paidAt || null, stepAt: o.stepAt || {}, ageMs: now - since,
          late: (o.status === 'envoyee' || o.status === 'preparation') && (now - since) > 48 * 3600 * 1000,
          nLines: (o.items || []).length, nItems: nItems, total: (o.totalConfirme != null ? o.totalConfirme : o.total), by: o.by || null,
          items: (o.items || []).map((it) => ({ name: it.name, qty: (it.qtyConfirmed != null ? it.qtyConfirmed : it.qty), unit: it.unit })),
          shipChoice: o.shipChoice || null, shipTitle: o.shipTitle || '', shipMode: o.shipMode || null, customerNote: o.customerNote || '', note: o.note || '', wooUrl: o.wooUrl || null, ship: o.ship || null };
      }).sort((a, b) => b.ageMs - a.ageMs);   // les plus anciennes d'abord
      // Royalties manquantes : chaque mois clos (12 derniers) ou l'argent n'est pas rentre (ni validee recue, ni facture reglee).
      const dn = new Date(); const curYM = dn.getFullYear() + '-' + ('0' + (dn.getMonth() + 1)).slice(-2);
      const months = []; for (let k = 1; k <= 12; k++) { const d = new Date(dn.getFullYear(), dn.getMonth() - k, 1); months.push(d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2)); }
      // One pass over the sales journal, instead of twelve scans/conversions per shop.
      const bcMonths=new Set(months),bcRevenue=new Map();
      invoices.forEach(function(inv){if(scope&&inv.boutiqueId!==scope)return;const ym=parisYM(inv.date);if(!bcMonths.has(ym))return;const key=inv.boutiqueId+'|'+ym;bcRevenue.set(key,(bcRevenue.get(key)||0)+invoiceHT(inv));});
      const missing = []; let totalMissing = 0, nLate = 0;
      for (const id of boutiqueIds().filter(id=>!scope||id===scope)) {
        for (const ym of months) {
          const am = royaltiesAmount(ym,id,Math.round((bcRevenue.get(id+'|'+ym)||0)*100)/100);
          if (!(am.ht > 0)) continue;
          const rec = royaltiesRec(ym, id);
          if (rec.status === 'valide') continue;
          if (am.invoice && am.invoice.status === 'reglee') continue;
          const inv = am.invoice ? royaltyInvoices.find((r) => r.num === am.invoice.num) : null;
          if (inv && royPaid(inv)) continue;
          let etat = 'non_facturee', days = 0;
          const monthEnd = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 1).getTime();   // 1er du mois suivant
          if (inv) { const ech = new Date(inv.echeance).getTime(); days = Math.floor((now - ech) / 86400000); etat = days > 0 ? 'retard' : 'facturee'; }
          else if (rec.status === 'declare') { etat = 'declare'; days = Math.floor((now - monthEnd) / 86400000); }
          else { days = Math.floor((now - monthEnd) / 86400000); }
          if (etat === 'retard') nLate++;
          totalMissing += am.ht;
          const od = royOverdue(id);
          missing.push({ boutiqueId: id, label: (boutiques[id] && boutiques[id].label) || id, ym: ym, ht: am.ht, ttc: Math.round(am.ht * 1.2 * 100) / 100, etat: etat, days: days, invoice: am.invoice ? am.invoice.num : null, echeance: inv ? inv.echeance : null, declaredAt: rec.declaredAt || null, adjusted: !!am.override, pay: inv ? royPayView(inv) : null, blocked: !!(od && inv && od.num === inv.num) });
        }
      }
      missing.sort((a, b) => (a.ym < b.ym ? -1 : (a.ym > b.ym ? 1 : (a.label < b.label ? -1 : 1))));
      return send(res, 200, {
        now: now, curYM: curYM, syncing:wooRefreshJobs.has('network'), overview:bcOverview(period,scope,now),boutiques:boutiqueIds().map(id=>({id:id,label: boutiques[id].label||id})),
        kpis: { aPreparer: orders.filter((o) => o.status === 'envoyee' || o.status === 'preparation').length, enRetard: orders.filter((o) => o.late).length, aLivrer: orders.filter((o) => o.status === 'preparee').length, enTransit: orders.filter((o) => o.status === 'expediee' || o.status === 'retrait').length, royaltiesManquantes: Math.round(totalMissing * 100) / 100, facturesEnRetard: nLate, moisManquants: missing.length },
        orders: orders, royalties: missing, pluginShipping: supplyOrders.some((o) => o.shipChoice),
      });
    }
    // Annuler une commande NON PAYEE (statut 'attente'). Le franchise (sa boutique) ou l'admin uniquement.
    const mProCancel = path.match(/^\/api\/pro\/orders\/(\d+)\/cancel$/);
    if (req.method === 'POST' && mProCancel) {
      const o = supplyOrders.find((x) => x.id === parseInt(mProCancel[1], 10));
      if (!o) return send(res, 404, { error: 'Commande introuvable' });
      if (user.role !== 'admin' && o.boutiqueId !== user.boutiqueId) return send(res, 403, { error: 'Accès refusé' });
      if (proBlockedFor(user)) return send(res, 403, Object.assign({ error: proBlockMessage(user) }, proBlockPayload(user)));
      // KT_OFFICIELLE : l'admin peut annuler une commande a paiement differe tant qu'elle n'est pas en preparation.
      const deferredCancel = !!(o.deferredPay && o.status === 'envoyee' && user.role === 'admin');
      if (o.status !== 'attente' && !deferredCancel) return send(res, 400, { error: o.deferredPay ? 'Cette commande est déjà en préparation : elle ne peut plus être annulée ici.' : 'Seule une commande non payée peut être annulée' });
      o.status = 'annulee'; o.canceledAt = Date.now();
      if (deferredCancel && o.wooOrderId && proPushConfigured()) { try { await royWc('PUT', '/orders/' + Number(o.wooOrderId), { status: 'cancelled' }); o.wooStatus = 'cancelled'; } catch (e) { o.deferredWooError = 'Annulation kingbase à faire à la main : ' + String((e && e.message) || e).slice(0, 140); } }
      // RESTAURATION : une commande annulee rend ses quantites au stock grossiste.
      if (o.stockDebited) {
        const backIds = [];
        for (const it of (o.items || [])) { if (proStock[it.productId] != null) { const restored = Array.isArray(it.warehouseLots) ? whRound(it.warehouseLots.reduce(function(s,l){return s+l.qty;},0)) : it.qty; proStock[it.productId] = whRound(proStock[it.productId] + restored); whRestore(it.productId,it.warehouseLots,restored,user,o.numero+' · annulation'); whReprice(it.productId); backIds.push(it.productId); } }
        o.stockDebited = false;
        if (backIds.length) schedulePushProStock(backIds);
      }
      persist();
      return send(res, 200, { ok: true, order: o });
    }
    // ---- Blocage du Réassort pro (admin) : lecture + reglage du mode, du message et des boutiques visees ----
    if (req.method === 'GET' && path === '/api/pro/block') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const bqs = Object.keys(boutiques).map((id) => ({ id: id, label: (boutiques[id] && boutiques[id].label) || id, blocked: proBlock.mode === 'all' || (proBlock.mode === 'selected' && proBlock.ids.indexOf(id) >= 0) }));
      const autoList = Object.keys(boutiques).map((id) => { const od = royOverdue(id); return od ? { id: id, label: (boutiques[id] && boutiques[id].label) || id, num: od.num, ym: od.ym, mois: royMonthLabel(od.ym), ttc: od.ttc, echeance: od.echeance } : null; }).filter(Boolean);
      return send(res, 200, { mode: proBlock.mode, message: proBlock.message, ids: proBlock.ids, defaultMessage: proBlockMessage(), boutiques: bqs, auto: { enabled: royAuto.enabled, block: royAuto.block, startYm: royAuto.startYm, startLabel: royMonthLabel(royAuto.startYm), dueDay: royAuto.dueDay, list: autoList } });
    }
    if (req.method === 'POST' && path === '/api/pro/block') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const b = await readJson(req);
      const mode = String(b.mode || 'off');
      if (['off', 'all', 'selected'].indexOf(mode) < 0) return send(res, 400, { error: 'Mode invalide.' });
      const ids = Array.isArray(b.ids) ? b.ids.map(String).filter((id) => !!boutiques[id]) : [];
      if (mode === 'selected' && !ids.length) return send(res, 400, { error: 'Choisis au moins une boutique à bloquer (ou passe en « Ouvert pour tous »).' });
      proBlock = { mode: mode, message: String(b.message == null ? '' : b.message).slice(0, 1000), ids: mode === 'selected' ? ids : [] };
      persist();
      return send(res, 200, { ok: true, mode: proBlock.mode, message: proBlock.message, ids: proBlock.ids });
    }
    if (req.method === 'POST' && path === '/api/pro/config') {
      if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      const b = await readJson(req);
      const r = Number(b.rate);
      if (!(r > 0 && r <= 1)) return send(res, 400, { error: 'Taux invalide (entre 0 et 1, ex. 0.5 = -50%)' });
      proRate = Math.round(r * 100) / 100; persist();
      return send(res, 200, { ok: true, rate: proRate });
    }
    const mProStatus = path.match(/^\/api\/pro\/orders\/(\d+)\/status$/);
    if (req.method === 'POST' && mProStatus) {
      const o = supplyOrders.find((x) => x.id === parseInt(mProStatus[1], 10)); if (!o) return send(res, 404, { error: 'Commande introuvable' });
      const b = await readJson(req);
      // Chaine Base Camp : envoyee (payee, a preparer) -> preparation (en preparation) -> preparee (terminee, prete)
      // -> expediee (envoyee La Poste) OU retrait (prete a recuperer sur place) -> recue (le franchise confirme).
      const allowed = ['envoyee', 'preparation', 'preparee', 'expediee', 'retrait', 'recue'];
      if (allowed.indexOf(b.status) < 0) return send(res, 400, { error: 'Statut invalide' });
      const isOwnerManager = user.role === 'manager' && o.boutiqueId === user.boutiqueId;
      // « Reçue » = le FRANCHISÉ (ou l'admin) confirme la réception -> le stock entre dans SA boutique.
      // Les statuts intermédiaires (préparée/expédiée) restent gérés par l'admin réseau.
      if (b.status === 'recue') { if (!(user.role === 'admin' || isOwnerManager)) return send(res, 403, { error: 'Réservé au franchisé concerné ou à l\'admin' }); }
      else if (user.role !== 'admin') return send(res, 403, { error: 'Réservé à l\'administrateur réseau' });
      if (o.status === 'annulee') return send(res,409,{error:'Commande annulee : creez un nouveau reassort.'});
      if(b.expectedStatus!=null&&b.expectedStatus!==o.status)return send(res,409,{error:'Le statut a changé. La liste va être actualisée.'});
      if(b.status==='recue'&&!o.restocked)return send(res,409,{error:'Utilisez le parcours Réception des lots : réception physique puis contrôle.'});
      if(krEntries(o).some(x=>x.p.reception?.arrivedAt)&&b.status!=='recue')return send(res,409,{error:'Réception boutique commencée : les lots et quantités sont verrouillés.'});
      if(o.restocked&&b.status!=='recue')return send(res,409,{error:'Commande déjà réceptionnée : son statut est définitif.'});
      // Verifier tous les ajustements avant de toucher au statut ou aux reservations.
      if(user.role!=='admin'&&Array.isArray(b.items))return send(res,403,{error:'Les quantités proviennent automatiquement de la commande.'});
      if (Array.isArray(b.items)) {
        var adjustedIds = {}, extraNeeded = {};
        for (const adj of b.items) {
          const it = o.items.find((x) => x.productId === adj.productId);
          if (!it || !Array.isArray(it.warehouseLots) || adj.qty == null) continue;
          if (adjustedIds[it.productId]) return send(res,400,{error:'Une seule quantite par reference.'});
          adjustedIds[it.productId]=true;
          const qty=Number(adj.qty), reserved=it.warehouseLots.reduce((s,l)=>s+l.qty,0);
          if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty<0 || qty>it.qty) return send(res,400,{error:'Quantite confirmee invalide.'});
          if (o.restocked && qty!==(it.qtyConfirmed == null ? it.qty : it.qtyConfirmed)) return send(res,409,{error:'Commande deja recue : sa quantite ne peut plus etre modifiee.'});
          if(!it.deferred)extraNeeded[it.productId]=(extraNeeded[it.productId]||0)+Math.max(0,qty-reserved);
        }
        for(const pid in extraNeeded) if(extraNeeded[pid]>(whAvailable(pid)||0))return send(res,409,{error:'Stock insuffisant pour augmenter la preparation.'});
      }
      if(o.items.some(it=>it.deferred)&&Array.isArray(b.items)&&b.items.some(a=>{const it=o.items.find(x=>x.productId===a.productId);return it&&a.qty!=null&&a.qty!==(it.qtyConfirmed==null?it.qty:it.qtyConfirmed);}))return send(res,409,{error:'Livraison différée : les quantités commandées restent inchangées.'});
      const beforeStatus={order:JSON.parse(JSON.stringify(o)),stock:JSON.parse(JSON.stringify(stock)),warehouse:JSON.parse(JSON.stringify(warehouse)),proStock:{...proStock},proBuyPrice:{...proBuyPrice}};
      try {
      o.status = b.status;
      if (!o.stepAt || typeof o.stepAt !== 'object') o.stepAt = {};
      o.stepAt[b.status] = Date.now();                                             // horodatage de chaque etape (frise cote franchise)
      if (b.status === 'expediee' || b.status === 'retrait') o.shipMode = (b.status === 'retrait') ? 'retrait' : 'poste';   // mode EFFECTIF tranche par l'admin a l'envoi (shipChoice = choix fait sur kingbase)
      // Lot numbers are inherited automatically, never accepted from the client.
      if (typeof b.note === 'string') o.note = b.note;
      if (Array.isArray(b.items)) {                                                  // réserves / ajustements + notes par produit (admin)
        for (const adj of b.items) {
          const it = o.items.find((x) => x.productId === adj.productId); if (!it) continue;
          if (!it.deferred && adj.qty != null && Number(adj.qty) >= 0) { whResizeReservation(it,Math.floor(Number(adj.qty)),o,user); it.qtyConfirmed = Math.floor(Number(adj.qty)); }
          if (typeof adj.note === 'string') it.note = adj.note;
        }
        schedulePushProStock(o.items.map(function(it){return it.productId;}));
        if(!o.items.some(it=>it.deferred))o.totalConfirme = (o.shippingQuote?o.shippingQuote.fees:0)+Math.round(o.items.reduce((a, x) => a + ((x.unitPrice != null ? x.unitPrice : 0) * (x.qtyConfirmed != null ? x.qtyConfirmed : x.qty)), 0) * 100) / 100;
      }
      ktFranchiseLots(o);
      if (b.status === 'recue' && !o.restocked) ktReceiveOrder(o);
      writeDataFileNow();
      return send(res, 200, { ok: true, order: o });
      }catch(e){Object.keys(o).forEach(k=>delete o[k]);Object.assign(o,beforeStatus.order);stock=beforeStatus.stock;warehouse=beforeStatus.warehouse;proStock=beforeStatus.proStock;proBuyPrice=beforeStatus.proBuyPrice;return send(res,e.status||503,{error:e.message});}
    }

    // ---------------- JOURNAL DES VENTES (borne + caisse) + exports comptables ----------------
    if (path === '/api/journal' || path.indexOf('/api/journal/') === 0) {
      if (PG) return send(res, 501, { error: 'Journal indisponible en mode PostgreSQL (prototype)' });
      // Selection commune : scope boutique (admin = toutes, sinon la sienne) + periode + source.
      const bId = user.role === 'admin' ? (u.searchParams.get('boutique') || null) : user.boutiqueId;
      const from = u.searchParams.get('from') || '';
      const to = u.searchParams.get('to') || '';
      const src = u.searchParams.get('source') || '';
      const inRange = (iso) => { const d = (iso || '').slice(0, 10); if (from && d < from) return false; if (to && d > to) return false; return true; };
      const list = invoices
        .filter((i) => (bId ? i.boutiqueId === bId : true))
        .filter((i) => inRange(i.date))
        .filter((i) => (src ? (i.source || 'caisse') === src : true))
        .slice().sort((a, b) => (a.date < b.date ? 1 : -1));
      const r2 = (n) => Math.round(n * 100) / 100;

      if (req.method === 'GET' && path === '/api/journal') {
        const ventes = list.map((i) => ({
          numero: i.num, date: i.date, source: i.source || 'caisse', boutique: i.boutiqueId,
          client: i.client, paiement: i.payment,
          lignes: (i.lines || []).map((l) => ({ produit: l.produit, detail: l.detail, prix: l.prix, qty: l.qty || null, grams: l.grams || null, vat: l.vat })),
          totalTTC: i.total, totalHT: i.tva ? i.tva.totalHT : null, totalTVA: i.tva ? i.tva.totalTVA : null,
          ventilationTVA: i.tva ? i.tva.ventilation : null, remise: i.remise || 0,
          refunded: !!i.refunded, avoirDe: i.avoirDe || null, empreinte: (i.hash || '').slice(0, 12),
        }));
        return send(res, 200, { count: ventes.length, ventes: ventes });
      }

      if (req.method === 'GET' && path === '/api/journal/stats') {
        let ttc = 0, ht = 0, tva = 0, nb = 0;
        const bySource = {}, byPay = {}, vtMap = {}, byProd = {}, byDay = {};
        list.forEach((i) => {
          ttc += i.total; nb += 1;
          if (i.tva) { ht += i.tva.totalHT; tva += i.tva.totalTVA; }
          const s = i.source || 'caisse';
          bySource[s] = bySource[s] || { nb: 0, ttc: 0 }; bySource[s].nb++; bySource[s].ttc += i.total;
          byPay[i.payment] = (byPay[i.payment] || 0) + i.total;
          const day = (i.date || '').slice(0, 10);
          byDay[day] = byDay[day] || { ttc: 0, nb: 0 }; byDay[day].ttc += i.total; byDay[day].nb++;
          // Ventilation TVA : on agrege la ventilation NETTE stockee par facture (remises/coupons deduits) -> reconcilie avec le CA TTC.
          (i.tva && i.tva.ventilation ? i.tva.ventilation : []).forEach((v) => {
            vtMap[v.taux] = vtMap[v.taux] || { taux: v.taux, baseHT: 0, tva: 0, ttc: 0 };
            vtMap[v.taux].baseHT += v.baseHT; vtMap[v.taux].tva += v.tva; vtMap[v.taux].ttc += v.ttc;
          });
          // Meilleures ventes : CA brut par produit (avant remise panier) -> classement de popularite.
          (i.lines || []).forEach((l) => {
            byProd[l.produit] = byProd[l.produit] || { produit: l.produit, quantite: 0, ca: 0 };
            byProd[l.produit].quantite += (l.qty || l.grams || 1); byProd[l.produit].ca += l.prix;
          });
        });
        const ventilationTVA = Object.keys(vtMap).map((k) => ({ taux: k, baseHT: r2(vtMap[k].baseHT), tva: r2(vtMap[k].tva), ttc: r2(vtMap[k].ttc) }));
        const topProduits = Object.keys(byProd).map((k) => ({ produit: k, quantite: r2(byProd[k].quantite), ca: r2(byProd[k].ca) })).sort((a, b) => b.ca - a.ca).slice(0, 10);
        const parJour = Object.keys(byDay).sort().map((d) => ({ date: d, ttc: r2(byDay[d].ttc), nb: byDay[d].nb }));
        return send(res, 200, {
          periode: { from: from || null, to: to || null }, nbVentes: nb,
          ca: { ttc: r2(ttc), ht: r2(ht), tva: r2(tva) }, panierMoyen: nb ? r2(ttc / nb) : 0,
          parSource: Object.keys(bySource).map((k) => ({ source: k, nb: bySource[k].nb, ttc: r2(bySource[k].ttc) })),
          parPaiement: Object.keys(byPay).map((k) => ({ moyen: k, montant: r2(byPay[k]) })),
          ventilationTVA: ventilationTVA, topProduits: topProduits, parJour: parJour,
        });
      }

      if (req.method === 'GET' && path === '/api/journal/export.csv') {
        const sep = ';';
        const head = ['Date', 'Heure', 'N_facture', 'Source', 'Boutique', 'Client', 'Paiement', 'Total_HT', 'TVA', 'Total_TTC', 'Remise', 'Articles'];
        const csv = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
        const rows = list.map((i) => {
          const d = new Date(i.date); const ok = !isNaN(d);
          const arts = (i.lines || []).map((l) => (l.qty ? l.qty + 'x ' : (l.grams ? l.grams + 'g ' : '')) + l.produit).join(' | ');
          return [ok ? d.toLocaleDateString('fr-FR') : (i.date || '').slice(0, 10), ok ? d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : '',
            i.num, i.source || 'caisse', i.boutiqueId, i.client, i.payment,
            i.tva ? i.tva.totalHT : '', i.tva ? i.tva.totalTVA : '', i.total, i.remise || 0, arts].map(csv).join(sep);
        });
        const text = '﻿' + head.join(sep) + '\n' + rows.join('\n') + '\n';
        res.writeHead(200, Object.assign({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="journal-kingston.csv"' }, res._cors));
        return res.end(text);
      }

      if (req.method === 'GET' && path === '/api/journal/ereporting') {
        const nom = (boutiques[bId] || {}).label || (bId || 'Reseau KINGSTON');
        const periode = (from || 'origine') + ' -> ' + (to || 'aujourd_hui');
        const sales = list.map((i) => ({ total: i.total, payment: i.payment, lines: (i.lines || []).map((l) => ({ vat: l.vat, prix: l.prix })) }));
        return send(res, 200, efacture.ereportingZ(nom, periode, sales));
      }

      if (req.method === 'GET' && path === '/api/journal/facturx') {
        const num = u.searchParams.get('num') || '';
        const inv = list.find((i) => i.num === num) || invoices.find((i) => i.num === num);
        if (!inv) return send(res, 404, { error: 'Facture introuvable' });
        if (user.role !== 'admin' && inv.boutiqueId !== user.boutiqueId) return send(res, 403, { error: 'Hors de votre boutique' });
        const lines = (inv.lines || []).map((l) => ({ label: l.produit + (l.detail ? ' (' + l.detail + ')' : ''), qty: l.qty || 1, ttc: l.prix, vat: l.vat }));
        const xml = efacture.facturxXML({
          number: inv.num, date: (inv.date || '').slice(0, 10).replace(/-/g, ''), seller: SELLER,
          buyer: { name: inv.client || 'Client', siren: '', address: '', zip: '', city: '', country: 'FR' }, lines: lines,
        });
        res.writeHead(200, Object.assign({ 'content-type': 'application/xml; charset=utf-8', 'content-disposition': 'attachment; filename="' + inv.num + '.xml"' }, res._cors));
        return res.end(xml);
      }
    }

    // ---------------- Export comptable : les 3 tableaux que le comptable attend ----------------
    // 1) CA par jour x mode de paiement   2) Detail des paiements   3) Detail des ventes (categories/produits + taxes)
    if (req.method === 'GET' && path === '/api/factu/comptable') {
      if (PG) return send(res, 501, { error: 'Indisponible en mode PostgreSQL (prototype)' });
      const bId = user.role === 'admin' ? (u.searchParams.get('boutique') || null) : user.boutiqueId;
      const from = u.searchParams.get('from') || '';
      const to = u.searchParams.get('to') || '';
      const inRange = (iso) => { const d = (iso || '').slice(0, 10); if (from && d < from) return false; if (to && d > to) return false; return true; };
      const list = invoices.filter((i) => (bId ? i.boutiqueId === bId : true)).filter((i) => inRange(i.date)).slice().sort((a, b) => (a.date < b.date ? -1 : 1));
      const r2 = (n) => Math.round(n * 100) / 100;

      // Index categorie (par id produit, sinon par nom)
      const catById = {}, catByName = {};
      try { allCatalog().forEach((p) => { catById[p.id] = p.cat || 'Divers'; catByName[String(p.name || '').toLowerCase()] = p.cat || 'Divers'; }); } catch (e) {}
      const catOf = (l) => (l.productId && catById[l.productId]) || catByName[String(l.produit || l.name || '').toLowerCase()] || 'Divers';
      // Normalisation du mode de paiement -> Especes / Carte (sinon tel quel)
      const payNorm = (p) => { const s = String(p || '').toLowerCase(); if (/esp|cash|liquide/.test(s)) return 'Espèces'; if (/carte|cb|monetico|cic|bancaire|tpe/.test(s)) return 'Carte'; return p || 'Autre'; };

      // 1) Pivot : CA TTC par jour x mode
      const days = {}, modeSet = {};
      list.forEach((i) => { const d = (i.date || '').slice(0, 10); const m = payNorm(i.payment); modeSet[m] = 1; days[d] = days[d] || {}; days[d][m] = (days[d][m] || 0) + i.total; });
      const modes = Object.keys(modeSet).sort();
      const jours = Object.keys(days).sort().map((d) => { const row = { date: d, modes: {}, total: 0 }; modes.forEach((m) => { const v = days[d][m] || 0; row.modes[m] = r2(v); row.total += v; }); row.total = r2(row.total); return row; });
      const totauxMode = {}; let totalGeneral = 0; modes.forEach((m) => { let s = 0; jours.forEach((j) => { s += j.modes[m]; }); totauxMode[m] = r2(s); totalGeneral += s; });
      const parJourMode = { modes: modes, jours: jours, totaux: totauxMode, totalGeneral: r2(totalGeneral) };

      // 2) Detail des paiements (chaque facture = un reglement)
      const paiements = list.map((i) => ({ datetime: i.date, mode: payNorm(i.payment), modeBrut: i.payment, num: i.num, montant: r2(i.total) })).sort((a, b) => (a.datetime < b.datetime ? 1 : -1));
      const parMode = {}; paiements.forEach((p) => { parMode[p.mode] = parMode[p.mode] || { count: 0, total: 0 }; parMode[p.mode].count++; parMode[p.mode].total = r2(parMode[p.mode].total + p.montant); });
      const paiementsParMode = Object.keys(parMode).sort().map((m) => ({ mode: m, count: parMode[m].count, total: parMode[m].total }));

      // 3) Detail des ventes : produits par categorie (qte + HT brut) + taxes par taux (net)
      const catMap = {}, taxMap = {};
      let grossHT = 0;
      list.forEach((i) => {
        (i.lines || []).forEach((l) => {
          const c = catOf(l); const rate = (typeof l.vat === 'number' ? l.vat : 0.20);
          const ttc = Number(l.prix) || 0; const ht = ttc / (1 + rate);
          const q = (l.grams != null ? Number(l.grams) : (Number(l.qty) || 1));
          const unit = (l.grams != null ? 'g' : 'Unité(s)');
          catMap[c] = catMap[c] || { cat: c, qty: 0, ht: 0, prods: {} };
          catMap[c].qty += q; catMap[c].ht += ht; grossHT += ht;
          const key = String(l.produit || l.name || 'Article');
          catMap[c].prods[key] = catMap[c].prods[key] || { name: key, code: l.productId || '', qty: 0, unit: unit, ht: 0 };
          catMap[c].prods[key].qty += q; catMap[c].prods[key].ht += ht;
        });
        // Taxes par taux : on agrege la ventilation NETTE de chaque facture (remises deduites) -> reconcilie avec le TTC encaisse
        const vent = (i.tva && i.tva.ventilation) ? i.tva.ventilation : null;
        if (vent) { vent.forEach((v) => { taxMap[v.taux] = taxMap[v.taux] || { taux: v.taux, baseHT: 0, tva: 0, ttc: 0 }; taxMap[v.taux].baseHT += v.baseHT; taxMap[v.taux].tva += v.tva; taxMap[v.taux].ttc += v.ttc; }); }
        else { (i.lines || []).forEach((l) => { const rate = (typeof l.vat === 'number' ? l.vat : 0.20); const taux = Math.round(rate * 100) + '%'; const ttc = Number(l.prix) || 0; const ht = ttc / (1 + rate); taxMap[taux] = taxMap[taux] || { taux: taux, baseHT: 0, tva: 0, ttc: 0 }; taxMap[taux].baseHT += ht; taxMap[taux].tva += (ttc - ht); taxMap[taux].ttc += ttc; }); }
      });
      const taxes = Object.keys(taxMap).sort().map((t) => ({ taux: t, baseHT: r2(taxMap[t].baseHT), tva: r2(taxMap[t].tva), ttc: r2(taxMap[t].ttc) }));
      const netHT = r2(taxes.reduce((a, v) => a + v.baseHT, 0));
      const totalTVA = r2(taxes.reduce((a, v) => a + v.tva, 0));
      const totalTTC = r2(taxes.reduce((a, v) => a + v.ttc, 0));
      const categories = Object.keys(catMap).sort().map((c) => { const o = catMap[c]; return { cat: c, qty: r2(o.qty), ht: r2(o.ht), produits: Object.keys(o.prods).map((k) => { const p = o.prods[k]; return { name: p.name, code: p.code, qty: r2(p.qty), unit: p.unit, ht: r2(p.ht) }; }).sort((a, b) => b.ht - a.ht) }; });
      // Ligne de remise/fidelite pour reconcilier les ventes (brut) avec le net encaisse (comme Odoo).
      // Seuil 0,05 EUR : on ignore le simple bruit d'arrondi, on ne montre la ligne que pour de vraies remises.
      const diff = r2(netHT - r2(grossHT));
      if (Math.abs(diff) >= 0.05) categories.push({ cat: 'Remises & fidélité', qty: 0, ht: diff, produits: [{ name: 'Remises fidélité, coupons & ajustements', code: '', qty: 0, unit: '', ht: diff }] });

      const sl = sellerFor(bId);
      return send(res, 200, {
        meta: {
          from: from || null, to: to || null, boutique: bId, boutiqueLabel: (boutiques[bId] || {}).label || 'Réseau KINGSTON',
          seller: { name: sl.name, address: sl.address, zip: sl.zip, city: sl.city, siren: sl.siren, vat: sl.vat }, nbVentes: list.length, genereLe: new Date().toISOString(),
        },
        parJourMode: parJourMode,
        paiements: { lignes: paiements, parMode: paiementsParMode },
        ventes: { categories: categories, totalQty: r2(Object.keys(catMap).reduce((a, c) => a + catMap[c].qty, 0)), totalHT: netHT, taxes: taxes, totalTVA: totalTVA, totalTTC: totalTTC, paiements: paiementsParMode },
      });
    }

    return send(res, 404, { error: 'Route inconnue : ' + path });
  } catch (e) {
    return send(res, 400, { error: String(e.message || e) });
  }
}

loadPersisted();
if (!PG) {
  // Clé de scellement fiscal : stockée DANS UN FICHIER DÉDIÉ protégé (mode 600), hors du fichier de données.
  const FISCAL_KEY_FILE = process.env.COMPTOIR_FISCAL_KEY_FILE || pathmod.join(pathmod.dirname(DATA_FILE), '.comptoir_fiscal_key');
  try { fs.mkdirSync(pathmod.dirname(FISCAL_KEY_FILE), { recursive: true }); } catch (e) {}
  const migrated = fiscalKey; // éventuelle clé héritée de l'ancien fichier de données (migration)
  fiscalKey = '';
  try { if (fs.existsSync(FISCAL_KEY_FILE)) fiscalKey = fs.readFileSync(FISCAL_KEY_FILE, 'utf8').trim(); } catch (e) { console.error('Cle fiscale : lecture impossible :', e.message); }
  if (!fiscalKey) fiscalKey = migrated || crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(FISCAL_KEY_FILE, fiscalKey, { mode: 0o600 }); } catch (e) { console.error('Cle fiscale : ecriture impossible :', e.message); }

  // Migration unique : Grand Total perpétuel à partir de l'historique des factures.
  if (gtPerpetuel === 0 && gtPerpetuelAvoirs === 0 && invoices.length && !fiscalEvents.some((e) => /^CLOTURE_/.test(e.type))) {
    for (const inv of invoices) { if (inv.total >= 0) gtPerpetuel += inv.total; else gtPerpetuelAvoirs += inv.total; }
    gtPerpetuel = Math.round(gtPerpetuel * 100) / 100; gtPerpetuelAvoirs = Math.round(gtPerpetuelAvoirs * 100) / 100;
  }
  // Backfill : sceller en HMAC les factures existantes non scellées.
  let sealed = 0;
  for (const inv of invoices) { if (inv.seal == null && inv.hash) { inv.seal = sealInvoice(invoiceBody(inv), inv.hash); sealed++; } }

  persist();
  logFiscalEvent('DEMARRAGE', null, { version: 'comptoir-1', port: PORT, node: process.version });

  if (usingDefaultPass) console.log('ATTENTION : mot(s) de passe par defaut « kingston ». Definir COMPTOIR_PASS_ADMIN / _AIX / _MARSEILLE en production.');
  if (SELLER.siren === '000000000') console.log('ATTENTION : SIREN/TVA non renseignes. Definir COMPTOIR_SELLER_SIREN / _VAT avant toute facture reelle.');
  if (sealed) console.log('Conformite : ' + sealed + ' facture(s) historique(s) scellee(s) en HMAC.');
}

// KT_HISTORICAL_LOTS_20261008 — one-time numbering, never a stock reset.
function ktNumberHistoricalStock(){
 if(PG||warehouse.migrations?.historicalLots20261008)return;
 const before={stock:JSON.parse(JSON.stringify(stock)),warehouse:JSON.parse(JSON.stringify(warehouse))};
 const at=new Date().toISOString(),day=ktParisDay(Date.now()).slice(2).replace(/-/g,''),used=new Set();let seq=0,count=0;
 for(const sk of Object.values(stock))for(const s of Object.values(sk||{}))for(const l of [...(s.lots||[]),...(s.unitLots||[])])if(l.lot)used.add(l.lot);
 for(const l of warehouse.lots)if(l.kingstonCode)used.add(l.kingstonCode);
 function code(b){let c;do{c='HIST-'+String(b).normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/gi,'').slice(0,12).toUpperCase()+'-'+day+'-'+String(++seq).padStart(4,'0');}while(used.has(c));used.add(c);return c;}
 try{
  for(const [bId,sk] of Object.entries(stock))for(const [pid,s] of Object.entries(sk||{})){
   for(const l of [...(s.lots||[]),...(s.unitLots||[])])if((l.g>0||l.qty>0)&&!String(l.lot||'').trim()){
    l.lot=code(bId);l.historicalNumberedAt=at;l.historicalOrigin='Stock existant — origine fournisseur non renseignée';count++;
   }
   if(typeof s.units==='number'){
    const q=Math.round((s.units-(s.unitLots||[]).reduce((n,l)=>n+(Number(l.qty)||0),0))*1000)/1000;
    if(q>0){if(!Array.isArray(s.unitLots))s.unitLots=[];s.unitLots.push({lot:code(bId),qty:q,exp:'',originKnown:false,historicalNumberedAt:at,historicalOrigin:'Stock existant — origine fournisseur non renseignée'});count++;}
   }
  }
  for(const l of warehouse.lots)if(l.qty>0&&!l.kingstonCode){ktInternal(l);l.historicalNumberedAt=at;count++;}
  for(const [pid,total] of Object.entries(proStock)){
   const qty=whLegacy(pid);if(!(qty>0))continue;
   const lot={id:whId(),pid,code:'',qty,initial:qty,buy:proBuyPrice[pid]==null?null:proBuyPrice[pid],received:'',expiry:'',ddm:'',supplier:'',reference:'Reprise du stock historique Basecamp',manual:true,historicalNumberedAt:at};
   warehouse.lots.push(lot);ktInternal(lot);count++;
  }
  warehouse.migrations=warehouse.migrations||{};warehouse.migrations.historicalLots20261008={at,count,description:'Numérotation uniquement ; quantités, DDM et lots déjà numérotés conservés.'};
  warehouse.revision++;
  // Required backup, separate from the rotating daily backups.
  if(fs.existsSync(DATA_FILE))fs.copyFileSync(DATA_FILE,DATA_FILE+'.before-historical-lots-'+Date.now()+'.bak',fs.constants.COPYFILE_EXCL);
  writeDataFileNow();
  console.log('Numérotation des stocks historiques enregistrée : '+count+' lot(s).');
 }catch(e){stock=before.stock;warehouse=before.warehouse;throw e;}
}

if(!PG)ktNumberHistoricalStock();
server.listen(PORT, () => {
  console.log('Comptoir API en ecoute sur http://localhost:' + PORT + '  | fidelite : ' + LOYALTY_MODE);
  console.log('Conformite caisse (NF525) : ' + fiscalEvents.length + ' evenement(s) scelle(s), Grand Total perpetuel = ' + gtPerpetuel.toFixed(2) + ' EUR.');
});

// Planificateur de sauvegarde externe : verification toutes les 30 min, envoi si la derniere
// sauvegarde reussie date de plus de 24 h (donc ~1 envoi par jour, quel que soit l'horaire de redemarrage).
if (!PG) {
  const bkTick = () => {
    try {
      if (!bkConfigured() || bkRunning) return;
      if (Date.now() - (backupState.lastOkAt || 0) < 24 * 3600 * 1000) return;
      bkRun('auto').then((r) => {
        if (r.ok) console.log('Sauvegarde externe OK (' + r.bytes + ' octets -> ' + r.keys.join(', ') + ')');
        else console.error('Sauvegarde externe echouee :', r.error);
      });
    } catch (e) {}
  };
  setTimeout(bkTick, 90 * 1000);
  setInterval(bkTick, 30 * 60 * 1000).unref();
  if (!bkConfigured()) console.log('INFO : sauvegarde externe non configuree (KT_BACKUP_S3_*) — les donnees ne sont copiees nulle part hors du serveur.');
}

// Redevances automatiques : emission du 1er, paiements en ligne, rappels et blocages — toutes les 5 minutes.
if (!PG && process.env.KT_ROY_AUTO_TICK !== '0') {
  setTimeout(function () { royAutoTick({}).catch(function () {}); }, 45 * 1000);
  setInterval(function () { royAutoTick({}).catch(function () {}); }, 5 * 60 * 1000).unref();
  // Liens de paiement obsoletes : nettoyage au demarrage puis toutes les heures.
  setTimeout(function () { roySweepPayOrders().catch(function () {}); }, 75 * 1000);
  setInterval(function () { roySweepPayOrders().catch(function () {}); }, 60 * 60 * 1000).unref();
}

// Synchro catalogue WooCommerce (reassort « en direct ») : au demarrage (differee) puis toutes les heures.
// Desactivable avec COMPTOIR_WOO_SYNC=0.
if (!PG && process.env.COMPTOIR_WOO_SYNC !== '0') {
  setTimeout(function () { syncWooCatalog({}).then(function (r) { if (r && !r.error) console.log('Synchro Woo au demarrage : ' + (r.created || 0) + ' crees, ' + (r.updated || 0) + ' maj.'); }).catch(function () {}); }, 15000);
  setInterval(function () { syncWooCatalog({}).catch(function () {}); }, 60 * 60 * 1000);
}

// Synchro catalogue GROSSISTE kingbase.fr (reassort B2B) : au demarrage (differee) puis toutes les heures.
if (!PG && PRO_WP_URL && process.env.COMPTOIR_PRO_SYNC !== '0') {
  setTimeout(function () { syncProCatalog().then(function (r) { if (r && !r.error) console.log('Synchro kingbase au demarrage : ' + (r.count || 0) + ' produits de gros.'); }).catch(function () {}); }, 20000);
  setInterval(function () { syncProCatalog().catch(function () {}); }, 60 * 60 * 1000);
}
