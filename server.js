/* =========================================================
   BALISE — Serveur temps réel (mode lycée)
   Pont entre les téléphones élèves et la tablette enseignant.
   Aucune base de données externe : tout est en mémoire pour
   la simplicité d'hébergement gratuit (Render/Railway).
   ⚠️ Les données sont perdues si le serveur redémarre — c'est
   un canal temps réel pour la séance du jour, pas un stockage
   permanent (celui-ci reste côté tablette, dans localStorage).
   ========================================================= */

const express = require('express');
const http = require('http');
const cors = require('cors');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const { nanoid } = require('nanoid');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

/* ---------------------------------------------------------
   État en mémoire
   --------------------------------------------------------- */

// sessions: Map<sessionCode, SessionObject>
// SessionObject = {
//   code, createdAt,
//   checkpoints: [{ id, label, lat, lon, radiusM, order }],
//   participants: Map<studentToken, { name, startedAt, passages: [{checkpointId, lat, lon, accuracy, timestamp, withinRadius}] }>
//   teacherSockets: Set<ws>
// }
const sessions = new Map();

function genSessionCode(){
  // Code court et lisible à voix haute, ex. BLS-7K2M
  const part = nanoid(6).toUpperCase().replace(/[^A-Z0-9]/g, '7');
  return 'BLS-' + part;
}

function getSession(code){
  return sessions.get((code || '').toUpperCase());
}

function broadcastToTeachers(session, payload){
  const msg = JSON.stringify(payload);
  session.teacherSockets.forEach(ws=>{
    if(ws.readyState === ws.OPEN){
      try{ ws.send(msg); }catch(e){ /* socket probablement fermé, ignoré */ }
    }
  });
}

/* Distance entre deux points GPS (formule de Haversine), résultat en mètres */
function distanceMeters(lat1, lon1, lat2, lon2){
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon/2)**2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c;
}

/* ---------------------------------------------------------
   API REST
   --------------------------------------------------------- */

// Santé du serveur (utile pour vérifier que l'hébergement fonctionne)
app.get('/api/health', (req, res)=>{
  res.json({ ok: true, sessionsActives: sessions.size, uptime: process.uptime() });
});

// Créer une nouvelle séance (depuis la tablette enseignant)
app.post('/api/sessions', (req, res)=>{
  const { checkpoints } = req.body || {};
  if(!Array.isArray(checkpoints) || checkpoints.length === 0){
    return res.status(400).json({ error: 'checkpoints (tableau non vide) requis' });
  }
  let code;
  do { code = genSessionCode(); } while(sessions.has(code));

  const normalizedCheckpoints = checkpoints.map((c, i)=>({
    id: c.id || ('cp_' + i),
    label: c.label || ('Balise ' + (i+1)),
    lat: typeof c.lat === 'number' ? c.lat : null,
    lon: typeof c.lon === 'number' ? c.lon : null,
    radiusM: typeof c.radiusM === 'number' ? c.radiusM : 30,
    order: i,
  }));

  sessions.set(code, {
    code,
    createdAt: Date.now(),
    checkpoints: normalizedCheckpoints,
    participants: new Map(),
    teacherSockets: new Set(),
  });

  res.json({ code, checkpoints: normalizedCheckpoints });
});

// Récupérer l'état d'une séance (checkpoints + participants connus)
app.get('/api/sessions/:code', (req, res)=>{
  const session = getSession(req.params.code);
  if(!session) return res.status(404).json({ error: 'Séance introuvable ou expirée' });
  res.json({
    code: session.code,
    checkpoints: session.checkpoints,
    participants: Array.from(session.participants.entries()).map(([token, p])=>({
      studentToken: token, name: p.name, passages: p.passages,
    })),
  });
});

// Clôturer une séance (libère la mémoire du serveur)
app.delete('/api/sessions/:code', (req, res)=>{
  const existed = sessions.delete((req.params.code || '').toUpperCase());
  res.json({ deleted: existed });
});

// Générer le QR code (image PNG en data URL) pour un élève donné
// Le QR encode une URL vers la page élève avec son studentToken intégré, ainsi que
// l'adresse de ce serveur lui-même (paramètre serverUrl, transmis par l'appelant) pour
// que l'élève n'ait jamais besoin de configurer quoi que ce soit sur son téléphone.
app.get('/api/qrcode', async (req, res)=>{
  const { studentToken, studentName, baseUrl, serverUrl } = req.query;
  if(!studentToken || !baseUrl){
    return res.status(400).json({ error: 'studentToken et baseUrl requis' });
  }
  const qs = new URLSearchParams({ token: studentToken, name: studentName || '' });
  if(serverUrl) qs.set('server', serverUrl);
  const targetUrl = `${baseUrl}?${qs.toString()}`;
  try{
    const dataUrl = await QRCode.toDataURL(targetUrl, { width: 320, margin: 1 });
    res.json({ dataUrl, targetUrl });
  }catch(e){
    res.status(500).json({ error: 'Génération du QR code impossible' });
  }
});

// Un élève rejoint une séance (premier contact depuis son téléphone après scan)
app.post('/api/sessions/:code/join', (req, res)=>{
  const session = getSession(req.params.code);
  if(!session) return res.status(404).json({ error: 'Séance introuvable ou expirée' });
  const { studentToken, name } = req.body || {};
  if(!studentToken || !name){
    return res.status(400).json({ error: 'studentToken et name requis' });
  }
  if(!session.participants.has(studentToken)){
    session.participants.set(studentToken, { name, startedAt: Date.now(), passages: [] });
  }
  broadcastToTeachers(session, { type:'participant_joined', studentToken, name });
  res.json({ ok: true, checkpoints: session.checkpoints });
});

// Un élève valide une balise depuis son téléphone (cœur de la fonctionnalité)
app.post('/api/sessions/:code/checkpoint', (req, res)=>{
  const session = getSession(req.params.code);
  if(!session) return res.status(404).json({ error: 'Séance introuvable ou expirée' });

  const { studentToken, checkpointId, lat, lon, accuracy } = req.body || {};
  if(!studentToken || !checkpointId){
    return res.status(400).json({ error: 'studentToken et checkpointId requis' });
  }
  const participant = session.participants.get(studentToken);
  if(!participant) return res.status(404).json({ error: 'Élève non inscrit à cette séance (rejoindre avant de valider)' });

  const checkpoint = session.checkpoints.find(c=>c.id===checkpointId);
  if(!checkpoint) return res.status(404).json({ error: 'Balise inconnue' });

  let withinRadius = null; // null = pas de coordonnées GPS disponibles pour comparer
  let distance = null;
  const hasGps = typeof lat === 'number' && typeof lon === 'number';
  const hasCheckpointCoords = typeof checkpoint.lat === 'number' && typeof checkpoint.lon === 'number';
  if(hasGps && hasCheckpointCoords){
    distance = distanceMeters(lat, lon, checkpoint.lat, checkpoint.lon);
    withinRadius = distance <= checkpoint.radiusM;
  }

  const passage = {
    checkpointId,
    checkpointLabel: checkpoint.label,
    lat: hasGps ? lat : null,
    lon: hasGps ? lon : null,
    accuracy: hasGps ? accuracy : null,
    distanceM: distance,
    withinRadius,
    timestamp: Date.now(),
  };
  participant.passages.push(passage);

  broadcastToTeachers(session, {
    type: 'checkpoint_validated',
    studentToken,
    name: participant.name,
    passage,
    totalPassages: participant.passages.length,
  });

  res.json({ ok: true, passage });
});

/* ---------------------------------------------------------
   WebSocket — la tablette enseignant s'abonne ici
   --------------------------------------------------------- */
wss.on('connection', (ws, req)=>{
  const url = new URL(req.url, 'http://localhost');
  const code = (url.searchParams.get('session') || '').toUpperCase();
  const session = getSession(code);

  if(!session){
    ws.send(JSON.stringify({ type:'error', message:'Séance introuvable' }));
    ws.close();
    return;
  }

  session.teacherSockets.add(ws);
  ws.send(JSON.stringify({ type:'connected', code: session.code }));

  ws.on('close', ()=>{
    session.teacherSockets.delete(ws);
  });
});

/* Nettoyage automatique des séances inactives depuis plus de 6h (hygiène mémoire) */
setInterval(()=>{
  const now = Date.now();
  for(const [code, session] of sessions.entries()){
    if(now - session.createdAt > 6 * 60 * 60 * 1000){
      sessions.delete(code);
    }
  }
}, 30 * 60 * 1000);

const PORT = process.env.PORT || 3000;
if(require.main === module){
  server.listen(PORT, ()=>{
    console.log(`Serveur Balise démarré sur le port ${PORT}`);
  });
}

module.exports = { app, server, sessions, distanceMeters }; // exporté pour les tests
