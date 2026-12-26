import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import cors from 'cors';
import qrcode from 'qrcode';
import pino from 'pino';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
  jidNormalizedUser
} from '@whiskeysockets/baileys';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

// ── Manejadores globales para evitar caídas del proceso Node en Railway ──────────────────
process.on('uncaughtException', (err) => {
  console.error('[CRITICAL] Excepción no capturada:', err?.stack || err?.message || err);
});

process.on('unhandledRejection', (reason) => {
  const errMsg = reason && (reason.stack || reason.message) ? (reason.stack || reason.message) : reason;
  console.error('[CRITICAL] Promesa rechazada no manejada:', errMsg);
});

const app = express();
app.use(cors());
app.use(express.json({ limit: '30mb' }));
app.use(express.urlencoded({ extended: true, limit: '30mb' }));

const PORT      = process.env.PORT      || 3000;
const API_URL   = process.env.API_URL   || 'https://cmnexo.com/api';
const STORE_URL = process.env.STORE_URL || 'https://cmnexo.com';

// Usa el mismo DATA_DIR del volumen persistente de Railway
const DATA_DIR    = process.env.DATA_DIR || path.join(__dirname, '.wwebjs_auth');
const BAILEYS_DIR = path.join(DATA_DIR, 'baileys');
if (!fs.existsSync(DATA_DIR))    fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(BAILEYS_DIR)) fs.mkdirSync(BAILEYS_DIR, { recursive: true });

const silentLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'silent' });

console.log('=== CMNexo WA Bridge v2.0.0 (Baileys v7 — Sin Chromium, Ultra Estable) ===');

// ── Estado global en memoria ─────────────────────────────────────────────────────────────
// sessions[id] = { sock, status, phone, baseId, reconnectAttempts, reconnectTimer, syncTimer }
const sessions = {};
const startingSessions = new Set();
const manuallyDisconnected = new Set();
let isShuttingDown = false;

// Caché de versión del protocolo WhatsApp Web (se actualiza cada 6 horas)
let cachedWaVersion = null;
let cachedWaVersionAt = 0;

async function getWaVersion() {
  const SIX_HOURS = 6 * 60 * 60 * 1000;
  if (cachedWaVersion && (Date.now() - cachedWaVersionAt) < SIX_HOURS) {
    return cachedWaVersion;
  }
  try {
    const { version, isLatest } = await fetchLatestBaileysVersion();
    cachedWaVersion = version;
    cachedWaVersionAt = Date.now();
    console.log(`[baileys] Versión WA protocol: v${version.join('.')} (isLatest=${isLatest})`);
    return version;
  } catch (e) {
    console.warn(`[baileys] No se pudo consultar última versión WA (${e.message}), usando fallback`);
    return cachedWaVersion || [2, 3000, 1020000000];
  }
}

// Mapa chatId real por teléfono normalizado: { idOrBaseId: { phoneNorm: fullJid } }
const chatIdMap = {};

// Store de actividad reciente por restaurante (últimos 50 eventos)
const activityStore = {};
function logActivity(restauranteId, entry) {
  if (!activityStore[restauranteId]) activityStore[restauranteId] = [];
  activityStore[restauranteId].unshift({ ...entry, ts: Date.now() });
  if (activityStore[restauranteId].length > 50) activityStore[restauranteId].pop();
}

// Store ligero en memoria para Inbox, contactos y lista de difusión de Estados
const chatStore   = {}; // { sid: Map<jid, { id, name, unread, timestamp, isGroup }> }
const msgStore    = {}; // { sid: Map<jid, Array<{ id, body, fromMe, timestamp, type }>> }
const contactJids = {}; // { sid: Set<jid> }

function ensureStores(sid) {
  if (!chatStore[sid])   chatStore[sid]   = new Map();
  if (!msgStore[sid])    msgStore[sid]    = new Map();
  if (!contactJids[sid]) contactJids[sid] = new Set();
}

function recordChat(sid, jid, data = {}) {
  if (!jid || jid === 'status@broadcast' || jid.endsWith('@g.us') || jid.endsWith('@newsletter')) return;
  ensureStores(sid);
  const existing = chatStore[sid].get(jid) || {
    id: jid,
    name: jid.split('@')[0],
    unread: 0,
    timestamp: Math.floor(Date.now() / 1000),
    isGroup: false
  };
  chatStore[sid].set(jid, {
    ...existing,
    ...data,
    id: jid,
    name: data.name || existing.name || jid.split('@')[0],
    timestamp: data.timestamp || existing.timestamp || Math.floor(Date.now() / 1000)
  });
  if (jid.endsWith('@s.whatsapp.net')) {
    contactJids[sid].add(jid);
    if (contactJids[sid].size > 500) {
      const first = contactJids[sid].values().next().value;
      contactJids[sid].delete(first);
    }
  }
  if (chatStore[sid].size > 200) {
    const oldestKey = chatStore[sid].keys().next().value;
    chatStore[sid].delete(oldestKey);
  }
}

function recordMessage(sid, jid, entry) {
  if (!jid || jid === 'status@broadcast' || jid.endsWith('@g.us')) return;
  ensureStores(sid);
  let list = msgStore[sid].get(jid);
  if (!list) {
    list = [];
    msgStore[sid].set(jid, list);
  }
  if (entry.id && list.some(m => m.id === entry.id)) return;
  list.push(entry);
  if (list.length > 40) list.shift();
  if (msgStore[sid].size > 200) {
    const oldestKey = msgStore[sid].keys().next().value;
    msgStore[sid].delete(oldestKey);
  }
}

// Caché de configuración de restaurante
const restaurantNames         = {};
const restaurantSlugs         = {};
const restaurantLinkPrefs     = {};
const restaurantSchedules     = {};
const restaurantClosedMsgs    = {};
const restaurantWelcomeMsgs   = {};
const restaurantDeliveryTimes = {};

// ── Utilidades de teléfonos y JIDs ───────────────────────────────────────────────────────
function getBaseId(restauranteId) {
  return restauranteId.includes('_')
    ? restauranteId.substring(0, restauranteId.lastIndexOf('_'))
    : restauranteId;
}

function normalizePhone(raw) {
  let n = String(raw || '').replace(/[^0-9]/g, '');
  if (n.startsWith('0') && n.length >= 10) n = '57' + n.substring(1); // marcación nacional CO
  if (n.length === 10 && n.startsWith('3'))  n = '57' + n;            // móvil colombiano
  return n;
}

function toBaileysJid(rawIdOrPhone) {
  if (!rawIdOrPhone) return null;
  const s = String(rawIdOrPhone).trim();
  if (s.endsWith('@c.us')) return s.replace(/@c\.us$/, '@s.whatsapp.net');
  if (s.includes('@')) return s; // @s.whatsapp.net, @lid, @g.us, status@broadcast
  const phone = normalizePhone(s);
  return phone ? `${phone}@s.whatsapp.net` : null;
}

function extractMessageText(message) {
  if (!message) return '';
  // Desenvolver mensajes efímeros o viewOnce si vienen anidados
  const inner =
    message.ephemeralMessage?.message ||
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message.documentWithCaptionMessage?.message ||
    message;

  const raw =
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.imageMessage?.caption ||
    inner.videoMessage?.caption ||
    inner.documentMessage?.caption ||
    inner.buttonsResponseMessage?.selectedDisplayText ||
    inner.listResponseMessage?.title ||
    inner.templateButtonReplyMessage?.selectedDisplayText ||
    '';

  return String(raw).replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '').trim();
}

function getMessageType(message) {
  if (!message) return 'unknown';
  const inner =
    message.ephemeralMessage?.message ||
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message;
  if (inner.conversation || inner.extendedTextMessage) return 'chat';
  if (inner.imageMessage) return 'image';
  if (inner.videoMessage) return 'video';
  if (inner.audioMessage) return 'audio';
  if (inner.stickerMessage) return 'sticker';
  if (inner.documentMessage) return 'document';
  if (inner.locationMessage) return 'location';
  if (inner.contactMessage) return 'vcard';
  if (inner.protocolMessage || inner.senderKeyDistributionMessage || inner.reactionMessage) return 'system';
  return 'other';
}

// ── Limpieza de residuos de Chromium legacy en el volumen de Railway ─────────────────────
function cleanLegacyChromiumDirs() {
  try {
    if (!fs.existsSync(DATA_DIR)) return;
    const entries = fs.readdirSync(DATA_DIR, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory() && ent.name.startsWith('session-')) {
        const full = path.join(DATA_DIR, ent.name);
        try {
          fs.rmSync(full, { recursive: true, force: true });
          console.log(`[cleanup] 🗑️ Carpeta legacy Chromium eliminada: ${ent.name}`);
        } catch (e) {}
      }
    }
  } catch (e) {
    console.warn('[cleanup] Aviso limpiando carpetas legacy:', e.message);
  }
}

function cleanOrphanBaileysDirs() {
  try {
    if (!fs.existsSync(BAILEYS_DIR)) return;
    const entries = fs.readdirSync(BAILEYS_DIR, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const id = ent.name;
      const sesPath = path.join(DATA_DIR, `session_${id}.json`);
      if (!fs.existsSync(sesPath) && !sessions[id] && !startingSessions.has(id)) {
        try {
          fs.rmSync(path.join(BAILEYS_DIR, id), { recursive: true, force: true });
          console.log(`[cleanup] 🗑️ Sesión Baileys huérfana eliminada: ${id}`);
        } catch (e) {}
      }
    }
  } catch (e) {}
}

// ── Gestión de flags de desconexión manual ───────────────────────────────────────────────
function markManuallyDisconnected(id) {
  manuallyDisconnected.add(id);
  try { fs.writeFileSync(path.join(DATA_DIR, `disconnected_${id}`), '1'); } catch (e) {}
}

function clearManuallyDisconnected(id) {
  manuallyDisconnected.delete(id);
  try {
    const f = path.join(DATA_DIR, `disconnected_${id}`);
    if (fs.existsSync(f)) fs.unlinkSync(f);
  } catch (e) {}
}

// Al iniciar: restaurar flags de desconexión manual desde disco
try {
  fs.readdirSync(DATA_DIR).filter(f => f.startsWith('disconnected_')).forEach(f => {
    const id = f.replace('disconnected_', '');
    manuallyDisconnected.add(id);
    console.log(`[startup] Restaurando desconexión manual: ${id}`);
  });
} catch (e) {}

// ── Limpieza profunda de una sesión ──────────────────────────────────────────────────────
async function clearSessionData(id, doLogout = true) {
  console.log(`[${id}] Iniciando limpieza de sesión...`);
  const existing = sessions[id];
  delete sessions[id];
  startingSessions.delete(id);

  if (existing) {
    if (existing.reconnectTimer) clearTimeout(existing.reconnectTimer);
    if (existing.syncTimer) clearInterval(existing.syncTimer);
    if (existing.sock) {
      try {
        existing.sock.ev.removeAllListeners();
      } catch (e) {}
      if (doLogout && existing.status === 'connected') {
        try {
          await Promise.race([
            existing.sock.logout(),
            new Promise(r => setTimeout(r, 3000))
          ]);
        } catch (e) {}
      }
      try {
        existing.sock.end(new Error('Session cleared'));
      } catch (e) {}
    }
  }

  // Borrar archivos de estado y QR
  [
    path.join(DATA_DIR, `session_${id}.json`),
    path.join(DATA_DIR, `qr_${id}.json`),
  ].forEach(f => { try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) {} });

  // Borrar carpeta de credenciales Baileys
  const authDir = path.join(BAILEYS_DIR, id);
  try {
    if (fs.existsSync(authDir)) {
      fs.rmSync(authDir, { recursive: true, force: true });
      console.log(`[${id}] ✅ Credenciales Baileys eliminadas`);
    }
  } catch (e) {
    console.warn(`[${id}] Error eliminando carpeta Baileys:`, e.message);
  }

  delete activityStore[id];
  delete chatStore[id];
  delete msgStore[id];
  delete contactJids[id];
}

// ── Sincronización de datos del restaurante desde API CMNexo ─────────────────────────────
function syncRestaurantData(restauranteId, baseId, retries = 3) {
  fetch(`${API_URL}/tienda?r=${baseId}`, { signal: AbortSignal.timeout(10000) })
    .then(r => r.json())
    .then(data => {
      if (data && data.restaurante) {
        restaurantNames[restauranteId]         = data.restaurante.nombre;
        restaurantSlugs[restauranteId]         = data.restaurante.slug || null;
        restaurantLinkPrefs[restauranteId]     = data.restaurante.link_preferido || 'slug';
        restaurantClosedMsgs[restauranteId]    = data.restaurante.bot_mensaje_cerrado || null;
        restaurantWelcomeMsgs[restauranteId]   = data.restaurante.bot_bienvenida || null;
        restaurantDeliveryTimes[restauranteId] = parseInt(data.restaurante.tiempo_entrega) || 25;

        if (data.restaurante.horarios_json) {
          try {
            const sched = typeof data.restaurante.horarios_json === 'string'
              ? JSON.parse(data.restaurante.horarios_json)
              : data.restaurante.horarios_json;
            restaurantSchedules[restauranteId] = sched;
          } catch (e) {
            console.warn(`[${restauranteId}] Error parseando horarios:`, e.message);
          }
        }
        console.log(`[${restauranteId}] Sincronización OK: ${data.restaurante.nombre}`);
      } else if (retries > 0) {
        setTimeout(() => syncRestaurantData(restauranteId, baseId, retries - 1), 5000);
      }
    })
    .catch(err => {
      console.warn(`[${restauranteId}] Fallo en sync: ${err.message}`);
      if (retries > 0) setTimeout(() => syncRestaurantData(restauranteId, baseId, retries - 1), 10000);
    });
}

// ── Creación y manejo de sesión Baileys ──────────────────────────────────────────────────
async function createSession(restauranteId, reconnectAttempt = 0) {
  if (isShuttingDown) return null;
  if (manuallyDisconnected.has(restauranteId)) {
    console.log(`[${restauranteId}] Desconectado manualmente — no iniciar`);
    return null;
  }
  if (startingSessions.has(restauranteId)) {
    console.log(`[${restauranteId}] Sesión ya en proceso de inicio — ignorando duplicado`);
    return sessions[restauranteId]?.sock || null;
  }

  const existing = sessions[restauranteId];
  if (existing && existing.status === 'connected' && existing.sock) {
    console.log(`[${restauranteId}] Sesión ya conectada, reutilizando`);
    return existing.sock;
  }

  startingSessions.add(restauranteId);
  const baseId  = getBaseId(restauranteId);
  const authDir = path.join(BAILEYS_DIR, restauranteId);
  if (!fs.existsSync(authDir)) fs.mkdirSync(authDir, { recursive: true });

  // Limpiar socket anterior si existía
  if (existing) {
    if (existing.reconnectTimer) clearTimeout(existing.reconnectTimer);
    if (existing.syncTimer) clearInterval(existing.syncTimer);
    if (existing.sock) {
      try { existing.sock.ev.removeAllListeners(); } catch (e) {}
      try { existing.sock.end(); } catch (e) {}
    }
  }

  console.log(`[${restauranteId}] Iniciando sesión Baileys... (baseId=${baseId}, intento=${reconnectAttempt})`);

  try {
    const [{ state, saveCreds }, version] = await Promise.all([
      useMultiFileAuthState(authDir),
      getWaVersion()
    ]);

    const sock = makeWASocket({
      version,
      logger: silentLogger,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, silentLogger)
      },
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 30000,
      keepAliveIntervalMs: 25000,
      defaultQueryTimeoutMs: 30000,
      retryRequestDelayMs: 500
    });

    const sessionObj = {
      sock,
      status: 'connecting',
      phone: null,
      baseId,
      reconnectAttempts: reconnectAttempt,
      reconnectTimer: null,
      syncTimer: null,
      connectedAt: null
    };
    sessions[restauranteId] = sessionObj;
    ensureStores(restauranteId);

    // Deduplicador de mensajes entrantes
    const processedMsgIds = new Set();

    // Persistir credenciales cada vez que WhatsApp las actualiza
    sock.ev.on('creds.update', saveCreds);

    // ── Eventos de conexión y QR ─────────────────────────────────────────────────────────
    sock.ev.on('connection.update', async (update) => {
      // Ignorar eventos de sockets viejos ya reemplazados
      if (sessions[restauranteId]?.sock !== sock) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        sessionObj.status = 'qr';
        console.log(`[${restauranteId}] 📱 QR generado (instantáneo)`);
        try {
          const qrImage = await qrcode.toDataURL(qr, { margin: 1, width: 256 });
          fs.writeFileSync(
            path.join(DATA_DIR, `qr_${restauranteId}.json`),
            JSON.stringify({ qr: qrImage, timestamp: Math.floor(Date.now() / 1000) })
          );
        } catch (e) {
          fs.writeFileSync(
            path.join(DATA_DIR, `qr_${restauranteId}.json`),
            JSON.stringify({ qr, timestamp: Math.floor(Date.now() / 1000) })
          );
        }
        // Si hay QR activo, asegurarnos de que no exista un session_*.json viejo
        const sesPath = path.join(DATA_DIR, `session_${restauranteId}.json`);
        if (fs.existsSync(sesPath)) {
          try { fs.unlinkSync(sesPath); } catch (e) {}
        }
      }

      if (connection === 'open') {
        startingSessions.delete(restauranteId);
        const rawJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
        const phone  = rawJid ? rawJid.split('@')[0].split(':')[0] : 'N/A';

        sessionObj.status = 'connected';
        sessionObj.phone  = phone;
        sessionObj.reconnectAttempts = 0;
        sessionObj.connectedAt = Date.now();

        // Guardar estado conectado y eliminar QR
        const qrPath  = path.join(DATA_DIR, `qr_${restauranteId}.json`);
        const sesPath = path.join(DATA_DIR, `session_${restauranteId}.json`);
        if (fs.existsSync(qrPath)) { try { fs.unlinkSync(qrPath); } catch (e) {} }
        fs.writeFileSync(sesPath, JSON.stringify({ status: 'connected', phone, timestamp: Date.now() }));

        console.log(`[${restauranteId}] ✅ WhatsApp CONECTADO (Baileys) — phone: +${phone}`);

        // Sincronizar datos del restaurante (nombre, horarios, bienvenida, etc.)
        syncRestaurantData(restauranteId, baseId);
        if (sessionObj.syncTimer) clearInterval(sessionObj.syncTimer);
        sessionObj.syncTimer = setInterval(() => syncRestaurantData(restauranteId, baseId, 1), 15 * 60 * 1000);
      }

      if (connection === 'close') {
        startingSessions.delete(restauranteId);
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errMessage = lastDisconnect?.error?.message || String(statusCode || 'unknown');
        console.log(`[${restauranteId}] Conexión cerrada (code=${statusCode}, msg=${errMessage})`);

        if (sessionObj.syncTimer) {
          clearInterval(sessionObj.syncTimer);
          sessionObj.syncTimer = null;
        }

        if (isShuttingDown) {
          console.log(`[${restauranteId}] Apagado limpio — credenciales preservadas`);
          return;
        }

        if (manuallyDisconnected.has(restauranteId)) {
          console.log(`[${restauranteId}] Desconexión manual — no reconectar`);
          await clearSessionData(restauranteId, false);
          return;
        }

        // 401 (loggedOut) o 403 (forbidden/ban) → sesión revocada desde el teléfono
        if (statusCode === DisconnectReason.loggedOut || statusCode === 401 || statusCode === 403) {
          console.log(`[${restauranteId}] 📱 Sesión cerrada desde el teléfono (code=${statusCode}) — limpiando`);
          await clearSessionData(restauranteId, false);
          return;
        }

        // 515 (restartRequired) → normal justo después de escanear el QR, reconectar en 1s
        const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
        const nextAttempt = isRestartRequired ? 0 : (sessionObj.reconnectAttempts + 1);
        const delayMs = isRestartRequired ? 1000 : Math.min(30000, 2000 * Math.pow(2, Math.min(nextAttempt - 1, 4)));

        sessionObj.status = 'connecting';
        console.log(`[${restauranteId}] 🔄 Reconectando en ${Math.round(delayMs / 1000)}s... (code=${statusCode})`);
        sessionObj.reconnectTimer = setTimeout(() => {
          if (!isShuttingDown && !manuallyDisconnected.has(restauranteId)) {
            createSession(restauranteId, nextAttempt).catch(e =>
              console.error(`[${restauranteId}] Error reconectando:`, e.message)
            );
          }
        }, delayMs);
      }
    });

    // ── Sincronización ligera de chats/contactos para Inbox y Estados ────────────────────
    sock.ev.on('messaging-history.set', ({ chats, contacts, messages }) => {
      if (Array.isArray(contacts)) {
        for (const c of contacts) {
          if (c.id && c.id.endsWith('@s.whatsapp.net')) {
            recordChat(restauranteId, c.id, { name: c.name || c.notify || c.verifiedName });
          }
        }
      }
      if (Array.isArray(chats)) {
        for (const ch of chats) {
          if (ch.id && !ch.id.endsWith('@g.us') && ch.id !== 'status@broadcast') {
            recordChat(restauranteId, ch.id, {
              name: ch.name || ch.id.split('@')[0],
              unread: ch.unreadCount || 0,
              timestamp: Number(ch.conversationTimestamp) || Math.floor(Date.now() / 1000)
            });
          }
        }
      }
      if (Array.isArray(messages)) {
        for (const m of messages.slice(-100)) {
          const jid = m.key?.remoteJid;
          if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') continue;
          const body = extractMessageText(m.message);
          const type = getMessageType(m.message);
          if (type === 'system') continue;
          recordMessage(restauranteId, jid, {
            id: m.key.id,
            body: body || (type !== 'chat' ? `[${type}]` : ''),
            fromMe: !!m.key.fromMe,
            timestamp: Number(m.messageTimestamp) || Math.floor(Date.now() / 1000),
            type
          });
        }
      }
    });

    sock.ev.on('chats.upsert', (chats) => {
      for (const ch of chats) {
        if (ch.id && !ch.id.endsWith('@g.us') && ch.id !== 'status@broadcast') {
          recordChat(restauranteId, ch.id, {
            name: ch.name || ch.id.split('@')[0],
            unread: ch.unreadCount || 0,
            timestamp: Number(ch.conversationTimestamp) || Math.floor(Date.now() / 1000)
          });
        }
      }
    });

    sock.ev.on('contacts.upsert', (contacts) => {
      for (const c of contacts) {
        if (c.id && c.id.endsWith('@s.whatsapp.net')) {
          recordChat(restauranteId, c.id, { name: c.name || c.notify || c.verifiedName });
        }
      }
    });

    // ── Mensajes entrantes (Bot automático de bienvenida + Inbox) ────────────────────────
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' || !Array.isArray(messages)) return;

      for (const msg of messages) {
        try {
          if (!msg || !msg.key || !msg.message) continue;

          const remoteJid = msg.key.remoteJid;
          if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@g.us') || remoteJid.endsWith('@newsletter')) {
            continue;
          }

          const msgType = getMessageType(msg.message);
          if (msgType === 'system') continue;

          const body = extractMessageText(msg.message);
          const msgTs = Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000);

          // Guardar en el store del Inbox (tanto entrantes como salientes)
          recordChat(restauranteId, remoteJid, {
            name: msg.pushName || remoteJid.split('@')[0],
            timestamp: msgTs
          });
          recordMessage(restauranteId, remoteJid, {
            id: msg.key.id,
            body: body || (msgType !== 'chat' ? `[${msgType}]` : ''),
            fromMe: !!msg.key.fromMe,
            timestamp: msgTs,
            type: msgType
          });

          // Ignorar mensajes propios para evitar bucles
          if (msg.key.fromMe) continue;

          // Ignorar mensajes viejos (> 2 minutos) de sincronización offline
          const nowSec = Math.floor(Date.now() / 1000);
          if (msgTs && (nowSec - msgTs) > 120) {
            console.log(`[${restauranteId}] ℹ️ Mensaje antiguo ignorado (${nowSec - msgTs}s)`);
            continue;
          }

          // Deduplicar por ID
          const msgId = msg.key.id;
          if (msgId) {
            if (processedMsgIds.has(msgId)) continue;
            processedMsgIds.add(msgId);
            if (processedMsgIds.size > 500) processedMsgIds.clear();
          }

          // Resolver teléfono real (soporte nativo para @s.whatsapp.net y @lid en Baileys v7)
          let replyJid = remoteJid;
          let realPhone = '';

          if (msg.key.remoteJidAlt && msg.key.remoteJidAlt.endsWith('@s.whatsapp.net')) {
            realPhone = msg.key.remoteJidAlt.split('@')[0].split(':')[0];
          } else if (remoteJid.endsWith('@s.whatsapp.net')) {
            realPhone = remoteJid.split('@')[0].split(':')[0];
          } else if (remoteJid.endsWith('@lid')) {
            // Intentar resolver LID → PN usando el mapeo interno de Baileys v7
            try {
              const pnJid = await sock.signalRepository?.lidMapping?.getPNForLID?.(remoteJid);
              if (pnJid) {
                realPhone = String(pnJid).split('@')[0].split(':')[0];
              }
            } catch (e) {}
            if (!realPhone) realPhone = remoteJid.split('@')[0];
          } else {
            realPhone = remoteJid.split('@')[0];
          }

          const from = realPhone;
          const phoneKey = normalizePhone(realPhone);
          if (phoneKey) {
            if (!chatIdMap[restauranteId]) chatIdMap[restauranteId] = {};
            if (!chatIdMap[baseId])        chatIdMap[baseId]        = {};
            chatIdMap[restauranteId][phoneKey] = replyJid;
            chatIdMap[baseId][phoneKey]        = replyJid;
          }

          console.log(`[${restauranteId}] 📩 Mensaje de ${from} (${replyJid}) tipo=${msgType}: ${JSON.stringify(body.substring(0, 60))}`);
          logActivity(restauranteId, { type: 'in', text: `${from}: ${(body || `[${msgType}]`).substring(0, 40)}` });

          const storeLink = `${STORE_URL}/tienda.php?r=${baseId}&tel=${realPhone}&cid=${encodeURIComponent(replyJid)}`;
          const restName  = restaurantNames[restauranteId] || 'nuestro restaurante';
          const bl        = body.toLowerCase();

          // --- PEDIDO ACTIVO: no responder si el cliente ya tiene un pedido en proceso ---
          let tieneActivo = false;
          const telsToCheck = Array.from(new Set([realPhone, phoneKey].filter(Boolean)));
          for (const telParam of telsToCheck) {
            try {
              const activeRes = await fetch(
                `${API_URL}/pedidos/activo?restaurante_id=${baseId}&telefono=${encodeURIComponent(telParam)}&cid=${encodeURIComponent(replyJid)}`,
                { signal: AbortSignal.timeout(4000) }
              );
              if (activeRes.ok) {
                const activeData = await activeRes.json();
                if (activeData.activo) { tieneActivo = true; break; }
                break;
              }
            } catch (e) {
              console.warn(`[${restauranteId}] Aviso verificando pedido activo (${telParam}):`, e.message);
            }
          }
          if (tieneActivo) {
            console.log(`[${restauranteId}] Cliente ${realPhone} tiene pedido activo — sin respuesta automática`);
            continue;
          }

          // --- VALIDACIÓN DE HORARIO ---
          const isAskingForHours = bl.match(/horario|horarios|hora|abren|cierran|atenci[oó]n/);
          if (!isAskingForHours && restaurantSchedules[restauranteId] && !isStoreOpen(restauranteId)) {
            const closedMsg = restaurantClosedMsgs[restauranteId] ||
              `Lo sentimos, por ahora estamos cerrados 🕐\n\nPuedes ver nuestro menú y hacer tu pedido cuando abramos:\n${storeLink}`;
            const nextOpen = getNextOpeningTime(restauranteId);
            const finalClosedMsg = closedMsg
              .replace(/{negocio}/g, restName)
              .replace(/{nombre}/g, msg.pushName || 'amigo')
              .replace(/{link_menu}/g, storeLink)
              .replace(/{hora_apertura}/g, nextOpen || 'pronto');
            try {
              await sock.sendMessage(replyJid, { text: finalClosedMsg });
              logActivity(restauranteId, { type: 'out', text: `(Cerrado) ${finalClosedMsg.substring(0, 40)}...` });
              console.log(`[${restauranteId}] ✅ Mensaje de cerrado enviado a ${from}`);
              continue;
            } catch (e) {
              console.error(`[${restauranteId}] Error enviando msg cerrado:`, e.message);
            }
          }

          // --- CONSTRUIR RESPUESTA AUTOMÁTICA ---
          let texto;
          if (bl.match(/horario|horarios|hora|abren|cierran|atenci[oó]n/)) {
            texto = `🕐 *Horarios:*\n\nLun–Vie: 11:00am – 10:00pm\nSáb: 11:00am – 11:00pm\nDom: Cerrado\n\n👉 Haz tu pedido aquí:\n${storeLink}`;
            logActivity(restauranteId, { type: 'out', text: 'Respuesta: Horarios' });
          } else if (bl.match(/domicilio|delivery|env[ií]o|despacho|llevan/)) {
            const dt = restaurantDeliveryTimes[restauranteId] || 25;
            texto = `🛵 Sí hacemos domicilios. Tiempo estimado: ${dt}–${dt + 15} min.\n\n👉 Haz tu pedido aquí:\n${storeLink}`;
            logActivity(restauranteId, { type: 'out', text: 'Respuesta: Domicilios' });
          } else {
            const customGreeting = restaurantWelcomeMsgs[restauranteId];
            const greeting = customGreeting
              ? customGreeting
                  .replace(/{negocio}/g, restName)
                  .replace(/{nombre}/g, msg.pushName || 'amigo')
                  .replace(/{link_menu}/g, storeLink)
                  .replace(/{hora_apertura}/g, '')
              : `¡Hola! 👋 Bienvenido a *${restName}*.`;

            texto = `${greeting}\n\n🛒 Haz tu pedido aquí:\n${storeLink}\n\nSelecciona tus productos, elige adiciones y confirma en segundos. 😊`;
            logActivity(restauranteId, { type: 'out', text: `Saludo enviado (${restName})` });
          }

          if (texto) {
            await sock.sendMessage(replyJid, { text: texto });
            console.log(`[${restauranteId}] ✅ Respuesta automática enviada a ${from}`);
          }
        } catch (err) {
          console.error(`[${restauranteId}] ❌ Error procesando mensaje entrante:`, err.message);
        }
      }
    });

    startingSessions.delete(restauranteId);
    return sock;
  } catch (err) {
    startingSessions.delete(restauranteId);
    console.error(`[${restauranteId}] ❌ Error fatal creando sesión Baileys:`, err.message);
    delete sessions[restauranteId];
    return null;
  }
}

// ── Búsqueda de sesión por baseId ────────────────────────────────────────────────────────
function findSessionByBaseId(baseId) {
  if (sessions[baseId] && sessions[baseId].status === 'connected') {
    return { session: sessions[baseId], sessionId: baseId };
  }
  for (const [sid, session] of Object.entries(sessions)) {
    if (getBaseId(sid) === baseId && session.status === 'connected') {
      return { session, sessionId: sid };
    }
  }
  // Fallback: si hay alguna en connecting/qr por si acaso
  if (sessions[baseId]) return { session: sessions[baseId], sessionId: baseId };
  for (const [sid, session] of Object.entries(sessions)) {
    if (getBaseId(sid) === baseId) return { session, sessionId: sid };
  }
  return null;
}

// ── Carga segura de imágenes/videos (Base64 o URL) ───────────────────────────────────────
async function loadMediaBuffer(source) {
  if (!source || typeof source !== 'string') return null;
  const src = source.trim();

  // 1. Data URI Base64
  if (src.startsWith('data:')) {
    const match = src.match(/^data:([a-zA-Z0-9\/+.-]+);base64,(.+)$/s);
    if (match) {
      const mimetype = match[1].split(';')[0].trim().toLowerCase();
      const buffer   = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
      return { buffer, mimetype, isVideo: mimetype.startsWith('video/') };
    }
  }

  // 2. Base64 puro
  if (!src.startsWith('http://') && !src.startsWith('https://') && src.length > 200) {
    return {
      buffer: Buffer.from(src.replace(/\s/g, ''), 'base64'),
      mimetype: 'image/jpeg',
      isVideo: false
    };
  }

  // 3. URL remota
  let url = src;
  if (url.startsWith('http://cmnexo.com')) {
    url = url.replace('http://cmnexo.com', 'https://cmnexo.com');
  }

  const resp = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Accept': 'image/*,video/*,*/*'
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000)
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} descargando media`);

  const buffer = Buffer.from(await resp.arrayBuffer());
  let mimetype = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!mimetype || mimetype === 'application/octet-stream' || !mimetype.includes('/')) {
    if (/\.png(\?|$)/i.test(url))  mimetype = 'image/png';
    else if (/\.webp(\?|$)/i.test(url)) mimetype = 'image/webp';
    else if (/\.gif(\?|$)/i.test(url))  mimetype = 'image/gif';
    else if (/\.mp4(\?|$)/i.test(url))  mimetype = 'video/mp4';
    else mimetype = 'image/jpeg';
  }

  return { buffer, mimetype, isVideo: mimetype.startsWith('video/') };
}

// ── Tamaño de disco para /health ─────────────────────────────────────────────────────────
function getDirSizeBytes(dirPath) {
  let size = 0;
  try {
    if (!fs.existsSync(dirPath)) return 0;
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, ent.name);
      if (ent.isDirectory()) size += getDirSizeBytes(full);
      else { try { size += fs.statSync(full).size; } catch (e) {} }
    }
  } catch (e) {}
  return size;
}

// =========================================================================================
// ENDPOINTS HTTP (100% compatibles con CMNexo frontend + PHP backend)
// =========================================================================================

app.get('/', (req, res) => res.json({
  status: 'online',
  service: 'CMNexo WA Bridge',
  engine: 'baileys-v7',
  version: '2.0.0',
  image_support: true,
  data_dir: fs.existsSync(DATA_DIR) ? 'active' : 'missing'
}));

app.get('/health', (req, res) => {
  const m = process.memoryUsage();
  const totalBytes = getDirSizeBytes(DATA_DIR);
  const sessionsInfo = [];
  try {
    if (fs.existsSync(BAILEYS_DIR)) {
      for (const ent of fs.readdirSync(BAILEYS_DIR, { withFileTypes: true })) {
        if (ent.isDirectory()) {
          const sKb = Math.round(getDirSizeBytes(path.join(BAILEYS_DIR, ent.name)) / 1024);
          sessionsInfo.push({ id: ent.name, size_kb: sKb, status: sessions[ent.name]?.status || 'disk_only' });
        }
      }
    }
  } catch (e) {}

  res.status(200).json({
    status: 'OK',
    engine: 'baileys-v7',
    uptime: Math.round(process.uptime()),
    active_sessions: Object.values(sessions).filter(s => s.status === 'connected').length,
    total_sessions: Object.keys(sessions).length,
    volume_used_mb: Math.round((totalBytes / 1024 / 1024) * 100) / 100,
    sessions_on_disk: sessionsInfo,
    memory_mb: {
      rss: Math.round(m.rss / 1024 / 1024),
      heapUsed: Math.round(m.heapUsed / 1024 / 1024),
      heapTotal: Math.round(m.heapTotal / 1024 / 1024)
    }
  });
});

app.get('/diag/:id?', (req, res) => {
  const id = req.params.id;
  const sesIds = id ? [id] : Object.keys(sessions);
  const result = {};
  for (const sid of sesIds) {
    const s = sessions[sid];
    if (!s) { result[sid] = { error: 'Sin sesión en memoria' }; continue; }
    result[sid] = {
      engine: 'baileys-v7',
      status: s.status,
      hasInfo: s.status === 'connected',
      phone: s.phone,
      connectedAt: s.connectedAt ? new Date(s.connectedAt).toISOString() : null,
      restaurantName: restaurantNames[sid] || null,
      restaurantSchedule: restaurantSchedules[sid] ? 'cargado' : 'NO cargado',
      knownChats: chatStore[sid]?.size || 0,
      knownContacts: contactJids[sid]?.size || 0
    };
  }
  res.json(result);
});

app.all('/cleanup', (req, res) => {
  try {
    cleanLegacyChromiumDirs();
    cleanOrphanBaileysDirs();
    if (global.gc) global.gc();
    res.json({ ok: true, message: 'Limpieza completada exitosamente' });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/session/start', async (req, res) => {
  const { restaurante_id, force_fresh } = req.body;
  if (!restaurante_id) return res.status(400).json({ error: 'Falta restaurante_id' });
  console.log(`[${restaurante_id}] POST /session/start (force_fresh=${force_fresh})`);

  if (manuallyDisconnected.has(restaurante_id) && !force_fresh) {
    return res.status(403).json({ error: 'desconectado_manual' });
  }

  if (force_fresh) {
    await clearSessionData(restaurante_id, true);
    clearManuallyDisconnected(restaurante_id);
    const baseId = getBaseId(restaurante_id);
    if (baseId && baseId !== restaurante_id) clearManuallyDisconnected(baseId);
  }

  createSession(restaurante_id).catch(e =>
    console.error(`[${restaurante_id}] Error iniciando sesión:`, e.message)
  );
  res.json({ status: 'starting', message: 'Iniciando cliente de WhatsApp (Baileys)...' });
});

async function handleDisconnect(req, res) {
  const id = req.params.id;
  console.log(`[${id}] Petición de desconexión recibida`);
  const baseId = getBaseId(id);

  markManuallyDisconnected(id);
  if (baseId && baseId !== id) markManuallyDisconnected(baseId);

  await clearSessionData(id, true);
  if (baseId && baseId !== id) {
    await clearSessionData(baseId, true);
    delete restaurantNames[baseId];
    delete restaurantSlugs[baseId];
    delete restaurantWelcomeMsgs[baseId];
    delete restaurantDeliveryTimes[baseId];
  }

  delete restaurantNames[id];
  delete restaurantSlugs[id];
  delete restaurantWelcomeMsgs[id];
  delete restaurantDeliveryTimes[id];

  console.log(`[${id}] ✅ Desconexión y limpieza completada`);
  res.json({ status: 'disconnected' });
}

app.post('/session/:id/disconnect', handleDisconnect);
app.post('/session/:id/logout',     handleDisconnect);
app.post('/session/:id/terminate',  handleDisconnect);

app.get('/session/:id/status', (req, res) => {
  const id = req.params.id;
  const s = sessions[id];
  const qrPath  = path.join(DATA_DIR, `qr_${id}.json`);
  const sesPath = path.join(DATA_DIR, `session_${id}.json`);

  if (s && s.status === 'connected') {
    return res.json({ status: 'connected', phone: s.phone || 'N/A' });
  }
  if (fs.existsSync(qrPath)) {
    try {
      return res.json({ status: 'qr', ...JSON.parse(fs.readFileSync(qrPath, 'utf8')) });
    } catch (e) {}
  }
  if (fs.existsSync(sesPath) && !manuallyDisconnected.has(id)) {
    try {
      return res.json(JSON.parse(fs.readFileSync(sesPath, 'utf8')));
    } catch (e) {}
  }
  res.json({ status: s ? 'connecting' : 'disconnected' });
});

app.get('/session/:id/activity', (req, res) => {
  const id = req.params.id;
  const since = parseInt(req.query.since) || 0;
  const items = (activityStore[id] || []).filter(e => e.ts > since);
  res.json({ items, serverTime: Date.now() });
});

// ── Enviar notificación desde la tienda o campañas de marketing ──────────────────────────
// POST /notify { restaurante_id, phone, message, chat_id?, image_url?, image_data? }
app.post('/notify', async (req, res) => {
  const { restaurante_id, phone, message, chat_id, image_url, image_data } = req.body;
  if (!restaurante_id || !message || (!phone && !chat_id)) {
    return res.status(400).json({ error: 'Faltan datos' });
  }

  const found = findSessionByBaseId(restaurante_id);
  if (!found || !found.session.sock || found.session.status !== 'connected') {
    console.warn(`[notify] Sesión no conectada para baseId=${restaurante_id}`);
    return res.status(404).json({ error: 'Sesión no activa' });
  }
  const { session, sessionId } = found;
  const sock = session.sock;

  try {
    let jid;
    if (chat_id) {
      jid = toBaileysJid(chat_id);
    } else {
      const phoneNorm = normalizePhone(phone);
      const mapped =
        (chatIdMap[sessionId] && chatIdMap[sessionId][phoneNorm]) ||
        (chatIdMap[restaurante_id] && chatIdMap[restaurante_id][phoneNorm]);
      jid = mapped || `${phoneNorm}@s.whatsapp.net`;
    }

    if (!jid) return res.status(400).json({ error: 'Teléfono o chat_id inválido' });

    const hasMedia = !!(image_data || image_url);
    console.log(`[${sessionId}] Enviando notificación → ${jid}${hasMedia ? ' (con media)' : ''}`);

    if (hasMedia) {
      let media = null;
      try {
        media = await loadMediaBuffer(image_data || image_url);
      } catch (loadErr) {
        console.warn(`[${sessionId}] Falló carga de media (${loadErr.message})`);
        if (image_data && image_url) {
          try { media = await loadMediaBuffer(image_url); } catch (e2) {}
        }
      }

      if (media) {
        try {
          const payload = media.isVideo
            ? { video: media.buffer, caption: message, mimetype: media.mimetype }
            : { image: media.buffer, caption: message, mimetype: media.mimetype };
          await sock.sendMessage(jid, payload);
          logActivity(sessionId, { type: 'out', text: `Notif → ${jid.split('@')[0]}: 🖼️ ${message.substring(0, 30)}` });
          return res.json({ ok: true, media: true });
        } catch (mediaErr) {
          console.error(`[${sessionId}] Falló envío con media (${mediaErr.message}), enviando solo texto...`);
        }
      }
    }

    await sock.sendMessage(jid, { text: message });
    logActivity(sessionId, { type: 'out', text: `Notif → ${jid.split('@')[0]}: ${message.substring(0, 40)}` });
    res.json({ ok: true });
  } catch (e) {
    console.error(`[${sessionId}] Error enviando notificación a ${phone || chat_id}:`, e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Sincronización inmediata desde panel admin ───────────────────────────────────────────
app.post('/sync', (req, res) => {
  const { restaurante_id } = req.body;
  if (!restaurante_id) return res.status(400).json({ error: 'Falta restaurante_id' });

  const found = findSessionByBaseId(restaurante_id);
  if (!found) return res.status(404).json({ error: 'Sesión no activa' });

  const { sessionId } = found;
  syncRestaurantData(sessionId, getBaseId(sessionId));
  console.log(`[${sessionId}] 🔄 Sincronización forzada desde panel admin`);
  res.json({ ok: true });
});

// ── Inbox Chat Real ──────────────────────────────────────────────────────────────────────
app.get('/session/:id/chats', (req, res) => {
  const id = req.params.id;
  const s = sessions[id];
  if (!s || s.status !== 'connected') return res.status(400).json({ error: 'Session not ready' });

  ensureStores(id);
  const chats = Array.from(chatStore[id].values())
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
    .slice(0, 30);
  res.json({ chats });
});

app.get('/session/:id/chat/:chatId/messages', (req, res) => {
  const { id, chatId } = req.params;
  const s = sessions[id];
  if (!s || s.status !== 'connected') return res.status(400).json({ error: 'Session not ready' });

  ensureStores(id);
  const jid = toBaileysJid(chatId);
  const messages = msgStore[id].get(jid) || msgStore[id].get(chatId) || [];
  const chatInfo = chatStore[id].get(jid) || chatStore[id].get(chatId);
  res.json({ messages, chatName: chatInfo?.name || jid.split('@')[0] });
});

app.post('/session/:id/chat/:chatId/send', async (req, res) => {
  const { id, chatId } = req.params;
  const { message } = req.body;
  const s = sessions[id];
  if (!s || s.status !== 'connected' || !s.sock) return res.status(400).json({ error: 'Session not ready' });
  if (!message) return res.status(400).json({ error: 'Missing message' });

  try {
    const jid = toBaileysJid(chatId);
    const sent = await s.sock.sendMessage(jid, { text: message });
    const msgId = sent?.key?.id || String(Date.now());
    recordMessage(id, jid, {
      id: msgId,
      body: message,
      fromMe: true,
      timestamp: Math.floor(Date.now() / 1000),
      type: 'chat'
    });
    logActivity(id, { type: 'out', text: `Tú: ${message.substring(0, 40)}` });
    res.json({ success: true, messageId: msgId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Publicar Estado de WhatsApp (status@broadcast) ───────────────────────────────────────
// POST /status { restaurante_id, image_url, caption?, image_data? }
app.post('/status', async (req, res) => {
  const { restaurante_id, image_url, caption, image_data } = req.body;
  const mediaSource = image_data || image_url;
  if (!restaurante_id || !mediaSource) return res.status(400).json({ error: 'Faltan datos' });

  const found = findSessionByBaseId(restaurante_id);
  if (!found || !found.session.sock || found.session.status !== 'connected') {
    return res.status(400).json({ error: 'Sin sesión activa. Conecta WhatsApp primero en Ajustes.' });
  }
  const { session, sessionId } = found;
  const sock = session.sock;

  try {
    const media = await loadMediaBuffer(mediaSource);
    if (!media) throw new Error('No se pudo procesar la imagen/video');

    // Construir statusJidList: nuestro propio JID + contactos conocidos
    const ownJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
    const jidSet = new Set();
    if (ownJid) jidSet.add(ownJid);
    if (contactJids[sessionId]) {
      for (const j of contactJids[sessionId]) jidSet.add(j);
    }
    const statusJidList = Array.from(jidSet);

    const content = media.isVideo
      ? { video: media.buffer, caption: caption || '', mimetype: media.mimetype }
      : { image: media.buffer, caption: caption || '', mimetype: media.mimetype };

    await sock.sendMessage('status@broadcast', content, {
      backgroundColor: '#000000',
      statusJidList
    });

    console.log(`[/status] ✅ Estado publicado vía Baileys rest=${restaurante_id} (destinatarios=${statusJidList.length})`);
    res.json({ success: true, wa_published: true });
  } catch (e) {
    console.error(`[/status] Error publicando estado:`, e.message);
    res.status(502).json({ error: 'No se pudo publicar en el estado de WhatsApp (' + e.message + ').', wa_published: false });
  }
});

// ── Restauración automática de sesiones guardadas al iniciar ─────────────────────────────
async function restoreAllSavedSessions() {
  if (isShuttingDown) return;
  console.log('[restore] 🔍 Verificando sesiones guardadas en disco...');
  cleanLegacyChromiumDirs();

  const candidates = new Set();
  try {
    const entries = fs.readdirSync(DATA_DIR);
    for (const f of entries) {
      if (f.startsWith('session_') && f.endsWith('.json')) {
        try {
          const data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
          const id = f.replace('session_', '').replace('.json', '');
          const authDir = path.join(BAILEYS_DIR, id);
          if (data && (data.status === 'connected' || data.phone) && fs.existsSync(path.join(authDir, 'creds.json'))) {
            candidates.add(id);
          }
        } catch (e) {}
      }
    }
  } catch (e) {
    console.warn('[restore] Error leyendo DATA_DIR:', e.message);
    return;
  }

  for (const id of candidates) {
    if (isShuttingDown) break;
    if (manuallyDisconnected.has(id) || manuallyDisconnected.has(getBaseId(id))) {
      console.log(`[restore] Saltando ${id} — desconectado manualmente`);
      continue;
    }
    if (sessions[id]?.status === 'connected' || startingSessions.has(id)) continue;

    console.log(`[restore] 🚀 Restaurando sesión Baileys: ${id}`);
    createSession(id).catch(e => console.error(`[restore] Error restaurando ${id}:`, e.message));
    await new Promise(r => setTimeout(r, 1500));
  }
}

// ── Arranque del servidor Express ────────────────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 Servidor Express (Baileys v7) vivo en puerto ${PORT}`);
  console.log(`📂 Directorio de sesiones (DATA_DIR): ${DATA_DIR}`);
  console.log(`📡 Esperando peticiones API...\n`);

  setTimeout(() => {
    restoreAllSavedSessions().catch(e => console.error('[startup] Error restaurando sesiones:', e.message));
  }, 1000);
});

// Verificación periódica cada 3 minutos por si alguna sesión cayó silenciosamente
setInterval(() => {
  if (!isShuttingDown) {
    restoreAllSavedSessions().catch(e => console.warn('[heartbeat] Error:', e.message));
  }
}, 3 * 60 * 1000);

// GC suave cada 10 minutos
setInterval(() => {
  if (global.gc) { try { global.gc(); } catch (e) {} }
}, 10 * 60 * 1000);

// ── Graceful Shutdown para despliegues de Railway ────────────────────────────────────────
async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n🛑 Señal ${signal} recibida — cerrando sockets limpiamente y preservando sesiones...`);

  for (const [id, s] of Object.entries(sessions)) {
    try {
      if (s.reconnectTimer) clearTimeout(s.reconnectTimer);
      if (s.syncTimer) clearInterval(s.syncTimer);
      if (s.status === 'connected' && s.phone) {
        fs.writeFileSync(
          path.join(DATA_DIR, `session_${id}.json`),
          JSON.stringify({ status: 'connected', phone: s.phone, timestamp: Date.now() })
        );
      }
      if (s.sock) s.sock.end(new Error('Graceful shutdown'));
    } catch (e) {}
  }

  setTimeout(() => {
    console.log('✅ Sesiones preservadas. Proceso finalizado.');
    process.exit(0);
  }, 1500);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

// ── Self-ping keepalive (evita cold starts en Railway) ───────────────────────────────────
const SELF_URL = process.env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/health`
  : (process.env.RAILWAY_STATIC_URL
    ? `https://${process.env.RAILWAY_STATIC_URL}/health`
    : null);

if (SELF_URL) {
  setInterval(() => {
    fetch(SELF_URL)
      .then(() => console.log(`[keepalive] ping OK — ${new Date().toLocaleTimeString('es-CO')}`))
      .catch(e => console.warn(`[keepalive] ping falló: ${e.message}`));
  }, 10 * 60 * 1000);
}

// ── Funciones de ayuda para validación de horario (America/Bogota) ───────────────────────
function to12h(time24) {
  const [h, m] = time24.split(':').map(Number);
  const suffix = h < 12 ? 'am' : 'pm';
  const h12 = h % 12 || 12;
  const mm = String(m).padStart(2, '0');
  return `${h12}:${mm}${suffix}`;
}

function getNextOpeningTime(restauranteId) {
  const sched = restaurantSchedules[restauranteId];
  if (!sched || !Array.isArray(sched) || sched.length !== 7) return null;

  const now = new Date();
  const opts = { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit', weekday: 'long', hour12: false };
  const parts = new Intl.DateTimeFormat('en-US', opts).formatToParts(now);
  const hour   = parseInt(parts.find(p => p.type === 'hour').value);
  const minute = parseInt(parts.find(p => p.type === 'minute').value);
  const dayStr = parts.find(p => p.type === 'weekday').value;
  const dayMap = { 'Monday': 0, 'Tuesday': 1, 'Wednesday': 2, 'Thursday': 3, 'Friday': 4, 'Saturday': 5, 'Sunday': 6 };
  const dayNames = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
  const todayIdx = dayMap[dayStr];
  const currentMins = hour * 60 + minute;

  const todaySched = sched[todayIdx];
  if (todaySched && todaySched.open) {
    const [startH, startM] = todaySched.from.split(':').map(Number);
    if (startH * 60 + startM > currentMins) return to12h(todaySched.from);
  }

  for (let i = 1; i <= 7; i++) {
    const nextIdx = (todayIdx + i) % 7;
    const nextSched = sched[nextIdx];
    if (nextSched && nextSched.open) {
      const dayLabel = i === 1 ? 'de mañana' : `del ${dayNames[nextIdx]}`;
      return `${to12h(nextSched.from)} ${dayLabel}`;
    }
  }
  return null;
}

function isStoreOpen(restauranteId) {
  const sched = restaurantSchedules[restauranteId];
  if (!sched || !Array.isArray(sched) || sched.length !== 7) return true;

  const now = new Date();
  const options = { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit', weekday: 'long', hour12: false };
  const parts = new Intl.DateTimeFormat('en-US', options).formatToParts(now);

  const hour   = parseInt(parts.find(p => p.type === 'hour').value);
  const minute = parseInt(parts.find(p => p.type === 'minute').value);
  const dayStr = parts.find(p => p.type === 'weekday').value;
  const dayMap = { 'Monday': 0, 'Tuesday': 1, 'Wednesday': 2, 'Thursday': 3, 'Friday': 4, 'Saturday': 5, 'Sunday': 6 };
  const dayIdx = dayMap[dayStr];

  const todaySched = sched[dayIdx];
  if (!todaySched || !todaySched.open) return false;

  const currentTime = hour * 60 + minute;
  const [startH, startM] = todaySched.from.split(':').map(Number);
  const [endH, endM]     = todaySched.to.split(':').map(Number);

  return currentTime >= (startH * 60 + startM) && currentTime <= (endH * 60 + endM);
}
