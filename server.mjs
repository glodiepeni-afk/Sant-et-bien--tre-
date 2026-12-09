import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

// Charge un .env simple sans dépendance externe.
try {
  const envText = await readFile(path.join(ROOT, '.env'), 'utf8');
  for (const line of envText.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
} catch {}
const PORT = Number(process.env.PORT || 3000);
const MODEL = process.env.OPENAI_MODEL || 'gpt-6.2-astra';

const mime = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.json':'application/json; charset=utf-8', '.webmanifest':'application/manifest+json', '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.svg':'image/svg+xml', '.txt':'text/plain; charset=utf-8', '.ico':'image/x-icon' };
const rate = new Map();
function json(res, status, body) { res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store' }); res.end(JSON.stringify(body)); }
function allowedOrigin(req) {
  const origin = req.headers.origin;
  const configured = process.env.ALLOWED_ORIGIN;
  if (!origin) return true;
  if (configured) return origin === configured;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''; req.on('data', chunk => { data += chunk; if (data.length > 16000) { reject(new Error('Demande trop volumineuse.')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { reject(new Error('Format JSON invalide.')); } });
    req.on('error', reject);
  });
}
function getTextAndSources(payload) {
  const answer = [];
  const sources = new Map();
  for (const item of payload.output || []) {
    if (item.type === 'message') for (const part of item.content || []) {
      if (part.type === 'output_text' && part.text) answer.push(part.text);
      for (const ann of part.annotations || []) if (ann.type === 'url_citation' && ann.url_citation?.url) {
        const c = ann.url_citation; sources.set(c.url, { title: c.title || 'Source web', url: c.url });
      }
    }
    if (item.type === 'web_search_call') for (const src of item.action?.sources || []) {
      if (src.url) sources.set(src.url, { title: src.title || 'Source web', url: src.url });
    }
  }
  return { answer: answer.join('\n\n').trim(), sources: [...sources.values()].slice(0, 8) };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/api/health') return json(res, 200, { ok:true, service:'Sante Bien-etre Web Assistant', configured:!!process.env.OPENAI_API_KEY });
  if (url.pathname === '/api/assistant' && req.method === 'OPTIONS') {
    if (!allowedOrigin(req)) return json(res, 403, { error:'Origine non autorisée.' });
    res.writeHead(204, { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Methods':'POST, OPTIONS', 'Access-Control-Allow-Headers':'Content-Type', 'Vary':'Origin' }); return res.end();
  }
  if (url.pathname === '/api/assistant' && req.method === 'POST') {
    if (!allowedOrigin(req)) return json(res, 403, { error:'Origine non autorisée.' });
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
    const now = Date.now(), recent = (rate.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
    if (recent.length >= 20) return json(res, 429, { error:'Trop de demandes. Réessaie dans quelques minutes.' });
    recent.push(now); rate.set(ip, recent);
    if (!process.env.OPENAI_API_KEY) return json(res, 503, { error:'Clé API manquante : configure OPENAI_API_KEY sur le serveur.' });
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, 400, { error:e.message }); }
    const question = String(body.question || '').trim();
    if (!question || question.length > 2500) return json(res, 400, { error:'La question est vide ou trop longue (2 500 caractères maximum).' });
    const history = Array.isArray(body.history) ? body.history.slice(-8).map(m => `${m.role === 'assistant' ? 'Assistant' : 'Utilisateur'} : ${String(m.content || '').slice(0, 1400)}`).join('\n') : '';
    const instructions = `Tu es l’assistant intelligent intégré à l’application mobile Santé Bien-être. Réponds en français, avec un ton chaleureux, simple, précis et pratique. Tu dois utiliser la recherche Web pour vérifier les informations actuelles avant de répondre. Cite les sources pertinentes dans ta réponse : l’interface affichera aussi les liens de sources. Distingue les faits confirmés des incertitudes et ne fabrique jamais de sources, chiffres ou références.\n\nTu aides aussi à comprendre et utiliser l’application : Accueil (tableau de bord et objectifs), Séance (activités guidées), Historique (statistiques), Sport (programmes et exercices), Profil (informations, réglages, permissions et rappels). Si une question porte sur une fonction précise, explique les étapes clairement sans prétendre voir l’écran de l’utilisateur.\n\nSécurité santé : tu fournis de l’information générale et de l’éducation à la santé, pas un diagnostic. Ne prescris pas de médicament ni de dosage personnalisé. Encourage l’avis d’un professionnel de santé pour les symptômes persistants, les traitements, la grossesse, les enfants ou les maladies chroniques. Si la personne décrit des signes potentiellement graves (douleur thoracique, difficulté à respirer, perte de connaissance, signes d’AVC, saignement important, etc.), recommande de contacter immédiatement les services d’urgence locaux ou de se rendre au centre de soins le plus proche. Ne prétends pas remplacer un médecin. Ne demande pas de données personnelles identifiantes.\n\nContexte récent de la conversation (non fiable si contradictoire avec la question actuelle) :\n${history || 'Aucun historique fourni.'}`;
    try {
      const apiRes = await fetch('https://api.openai.com/v1/responses', {
        method:'POST', headers:{ 'Authorization':`Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type':'application/json' },
        body:JSON.stringify({ model:MODEL, instructions, input:question, tools:[{ type:'web_search', search_context_size:'medium' }], tool_choice:'required', max_output_tokens:1400 })
      });
      const data = await apiRes.json().catch(() => ({}));
      if (!apiRes.ok) {
        const msg = data.error?.message || `Erreur du service IA (${apiRes.status}).`;
        return json(res, 502, { error:msg.slice(0, 300) });
      }
      const result = getTextAndSources(data);
      if (!result.answer) return json(res, 502, { error:'Le service IA n’a pas renvoyé de réponse exploitable.' });
      return json(res, 200, result);
    } catch (e) { return json(res, 502, { error:'Connexion au service de recherche impossible. Vérifie le serveur et réessaie.' }); }
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error:'Méthode non autorisée.' });
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';
  const file = path.resolve(ROOT, '.' + pathname);
  if (!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT, 'index.html')) return json(res, 403, { error:'Accès refusé.' });
  try {
    const info = await stat(file); if (!info.isFile()) return json(res, 404, { error:'Introuvable.' });
    res.writeHead(200, { 'Content-Type':mime[path.extname(file)] || 'application/octet-stream', 'Cache-Control':path.extname(file)==='.html'?'no-cache':'public, max-age=3600' });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  } catch { return json(res, 404, { error:'Fichier introuvable.' }); }
});
server.listen(PORT, '0.0.0.0', () => console.log(`Santé Bien-être prêt sur le port ${PORT}`));
