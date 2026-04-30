require('dotenv').config();
const express   = require('express');
const cors      = require('cors');
const rateLimit = require('express-rate-limit');
const helmet    = require('helmet');

const BambuClient  = require('./bambu');
const QueueManager = require('./queue');
const { notify }   = require('./notify');
const { containsProfanity } = require('./filter');

const PRINTER_CONFIG = require('./printers.json');

const app   = express();
const queue = new QueueManager();
const bambu = new BambuClient(
  process.env.BAMBU_ACCESS_TOKEN,
  process.env.BAMBU_REGION || 'us'
);

// TA-controlled overrides in memory: printerId -> 'ooo' | 'close'
// Restoring to 'active' removes the key. Lost on restart (TAs re-apply if needed).
const taOverrides = {};

// ─── Security middleware (OWASP A05 — Security Misconfiguration) ──────────────

// Helmet sets secure HTTP response headers:
// X-Content-Type-Options, X-Frame-Options, Strict-Transport-Security, etc.
// contentSecurityPolicy is omitted — this is an API server, not a page host.
app.use(helmet({ contentSecurityPolicy: false }));

// CORS: restrict to the configured frontend origin.
// Warn loudly if FRONTEND_URL is unset — open CORS is a security risk in production.
const allowedOrigin = process.env.FRONTEND_URL;
if (!allowedOrigin) {
  console.warn(
    '[Security] FRONTEND_URL is not set. CORS is open to all origins. ' +
    'Set FRONTEND_URL in .env before deploying to production.'
  );
}
app.use(cors({
  origin:         allowedOrigin || '*',
  methods:        ['GET', 'POST', 'DELETE'],
  allowedHeaders: ['Content-Type', 'X-TA-Password'],
}));

// Limit request body size to prevent DoS via oversized payloads (OWASP A04)
app.use(express.json({ limit: '10kb' }));

// ─── Rate limiting (OWASP A04 — Unrestricted Resource Consumption) ────────────

// Public read endpoints — supports 30-second polling from multiple browser tabs
const publicReadLimiter = rateLimit({
  windowMs:       60_000,
  max:            120,
  standardHeaders: true,
  legacyHeaders:  false,
  message:        { error: 'Too many requests. Please slow down.' },
});

// Queue join — strict limit to prevent registration spam and queue flooding
const joinLimiter = rateLimit({
  windowMs:       15 * 60_000, // 15-minute window
  max:            5,           // 5 attempts per IP per window
  standardHeaders: true,
  legacyHeaders:  false,
  message:        { error: 'Too many queue join attempts. Please wait before trying again.' },
});

// Token operations (status check, leave) — moderate limit
const tokenLimiter = rateLimit({
  windowMs:       60_000,
  max:            30,
  standardHeaders: true,
  legacyHeaders:  false,
  message:        { error: 'Too many requests. Please slow down.' },
});

// TA endpoints — strict limit to mitigate brute-force attacks on the shared password
const taLimiter = rateLimit({
  windowMs:       15 * 60_000,
  max:            20,
  standardHeaders: true,
  legacyHeaders:  false,
  message:        { error: 'Too many TA requests. Please wait.' },
});

// ─── Auth middleware ──────────────────────────────────────────────────────────

function requireTA(req, res, next) {
  const pw = req.headers['x-ta-password'];
  if (!pw || pw !== process.env.TA_PASSWORD) {
    // Audit log for failed access attempts — useful for detecting brute-force
    console.warn(
      `[Security] Failed TA auth from ${req.ip} at ${new Date().toISOString()}`
    );
    return res.status(401).json({ error: 'Unauthorized.' });
  }
  next();
}

// UUID v4 format guard — all token and entry-ID URL params must match this pattern.
// Prevents path traversal and injection attempts via URL parameters (OWASP A03).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function isValidUUID(v) { return UUID_RE.test(v); }

// ─── Input validation constants ───────────────────────────────────────────────

const VALID_MATERIALS = ['PLA', 'PETG', 'TPU'];
// RFC-5321 practical maximum; full spec allows 320 chars but 120 is sufficient
const EMAIL_RE  = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NAME_MAX  = 80;
const EMAIL_MAX = 120;
const PHONE_MAX = 20;

// ─── Printer helpers ──────────────────────────────────────────────────────────

/**
 * Builds the full printer list for the frontend API response.
 */
function buildPrinterList() {
  return PRINTER_CONFIG.map(cfg => {
    const bState   = bambu.getState(cfg.serial);
    const override = taOverrides[cfg.id] || 'active';

    if (override !== 'active') {
      return {
        id:               cfg.id,
        material:         cfg.material,
        status:           override,
        remainingMinutes: 0,
        percent:          0,
        fileName:         '',
        estimatedDone:    null,
        lastUpdate:       bState?.lastUpdate || null,
        stale:            false,
      };
    }

    const gcodeState = bState?.gcodeState || 'IDLE';
    let status = 'idle';
    let estimatedDone = null;

    if (gcodeState === 'RUNNING' || gcodeState === 'PAUSE') {
      status = 'printing';
      const minsLeft = bState.remainingMinutes || 0;
      estimatedDone = new Date(Date.now() + minsLeft * 60_000);
    } else if (gcodeState === 'FINISH') {
      status = 'done';
    }

    const stale = bState?.lastUpdate
      ? (Date.now() - bState.lastUpdate.getTime()) > 5 * 60_000
      : true;

    return {
      id:               cfg.id,
      material:         cfg.material,
      status,
      remainingMinutes: bState?.remainingMinutes || 0,
      percent:          bState?.percent || 0,
      fileName:         bState?.fileName || '',
      estimatedDone,
      lastUpdate:       bState?.lastUpdate || null,
      stale,
    };
  });
}

/**
 * Simplified printer list used only for queue recalculation scheduling.
 */
function printerPoolForQueue() {
  return PRINTER_CONFIG.map(cfg => {
    const bState   = bambu.getState(cfg.serial);
    const override = taOverrides[cfg.id] || 'active';

    if (override !== 'active') {
      return { id: cfg.id, material: cfg.material, available: false, estimatedDone: null };
    }

    const gcodeState = bState?.gcodeState || 'IDLE';
    let estimatedDone = null;

    if (gcodeState === 'RUNNING' || gcodeState === 'PAUSE') {
      const minsLeft = bState.remainingMinutes || 0;
      estimatedDone = new Date(Date.now() + minsLeft * 60_000);
    }

    return { id: cfg.id, material: cfg.material, available: true, estimatedDone };
  });
}

function recalcAndNotify() {
  const toNotify = queue.recalculate(printerPoolForQueue());
  toNotify.forEach(item => {
    notify(
      { name: item.name, email: item.email, phone: item.phone },
      'ready',
      {
        printerId: item.assignedPrinter,
        material:  item.material,
        leaveUrl:  `${process.env.FRONTEND_URL}?leave=${item.token}`,
      }
    ).catch(e => console.error('[Notify] ready email failed:', e.message));
  });
}

// ─── Bambu MQTT hooks ─────────────────────────────────────────────────────────

bambu.onUpdate = () => recalcAndNotify();

// When a printer transitions from printing → idle/done, release the active print
// slot so the assigned maker can rejoin the queue if they wish.
bambu.onPrinterComplete = (serial) => {
  const cfg = PRINTER_CONFIG.find(p => p.serial === serial);
  if (cfg) {
    queue.completePrint(cfg.id);
    console.log(`[Queue] Printer #${cfg.id} completed — print slot released`);
  }
  recalcAndNotify();
};

// Periodic recalc catches cases where MQTT goes quiet but time elapses
setInterval(recalcAndNotify, 60_000);

// ─── Public routes ────────────────────────────────────────────────────────────

app.get('/api/printers', publicReadLimiter, (_req, res) => {
  res.json(buildPrinterList());
});

app.get('/api/queue', publicReadLimiter, (_req, res) => {
  res.json(queue.getPublic());
});

// Maker checks their own position using the private token stored in their browser
app.get('/api/queue/status/:token', tokenLimiter, (req, res) => {
  // Validate token format before touching the queue (prevents injection via URL params)
  if (!isValidUUID(req.params.token)) {
    return res.status(400).json({ error: 'Invalid token format.' });
  }
  const status = queue.getByToken(req.params.token);
  if (!status) return res.json({ inQueue: false });
  res.json({ inQueue: true, ...status });
});

app.post('/api/queue/join', joinLimiter, (req, res) => {
  const { name, email, phone, material } = req.body || {};

  // Presence check
  if (!name?.trim() || !email?.trim() || !material) {
    return res.status(400).json({ error: 'Name, email, and material are required.' });
  }

  // Length limits — enforced server-side regardless of client-side maxlength attributes
  if (name.trim().length > NAME_MAX) {
    return res.status(400).json({ error: `Name must be ${NAME_MAX} characters or fewer.` });
  }
  if (email.trim().length > EMAIL_MAX) {
    return res.status(400).json({ error: `Email must be ${EMAIL_MAX} characters or fewer.` });
  }
  if (phone && phone.trim().length > PHONE_MAX) {
    return res.status(400).json({ error: `Phone must be ${PHONE_MAX} characters or fewer.` });
  }

  // Email format validation
  if (!EMAIL_RE.test(email.trim())) {
    return res.status(400).json({ error: 'Invalid email address.' });
  }

  // Material whitelist — reject anything not in the known set
  if (!VALID_MATERIALS.includes(material)) {
    return res.status(400).json({ error: 'Invalid material type.' });
  }

  // Profanity check on the display name shown to all users in the queue
  if (containsProfanity(name)) {
    return res.status(400).json({
      error: 'Queue name contains inappropriate language. Please use your real name.',
    });
  }

  const result = queue.join({ name, email, phone, material });
  if (result.error) return res.status(409).json(result);

  recalcAndNotify();

  const entry = queue.getByToken(result.token);

  notify(
    { name: name.trim(), email: email.trim() },
    'joined',
    {
      material,
      estimatedStart: entry?.estimatedStart || null,
      leaveUrl:       `${process.env.FRONTEND_URL}?leave=${result.token}`,
    }
  ).catch(e => console.error('[Notify] joined email failed:', e.message));

  res.json({
    success:        true,
    token:          result.token,
    position:       entry?.position || null,
    estimatedStart: entry?.estimatedStart || null,
  });
});

app.delete('/api/queue/leave/:token', tokenLimiter, (req, res) => {
  if (!isValidUUID(req.params.token)) {
    return res.status(400).json({ error: 'Invalid token format.' });
  }
  const result = queue.leaveByToken(req.params.token);
  if (result.error) return res.status(404).json(result);
  recalcAndNotify();
  res.json({ success: true });
});

// ─── TA routes (require X-TA-Password header) ─────────────────────────────────

app.get('/api/ta/queue', taLimiter, requireTA, (_req, res) => {
  res.json(queue.getFull());
});

app.post('/api/ta/printer/:id/override', taLimiter, requireTA, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: 'Invalid printer ID.' });
  }

  const { status } = req.body || {};
  if (!['active', 'ooo', 'close'].includes(status)) {
    return res.status(400).json({ error: 'Status must be active, ooo, or close.' });
  }
  if (!PRINTER_CONFIG.find(p => p.id === id)) {
    return res.status(404).json({ error: 'Printer not found.' });
  }

  if (status === 'active') {
    delete taOverrides[id];
  } else {
    taOverrides[id] = status;
    // Taking a printer out of service releases any active print slot for it,
    // allowing the assigned maker to rejoin the queue.
    queue.completePrint(id);
  }

  console.log(`[TA] Printer #${id} → '${status}' at ${new Date().toISOString()}`);
  recalcAndNotify();
  res.json({ success: true });
});

app.delete('/api/ta/queue/:id', taLimiter, requireTA, (req, res) => {
  if (!isValidUUID(req.params.id)) {
    return res.status(400).json({ error: 'Invalid entry ID format.' });
  }
  const result = queue.removeById(req.params.id);
  if (result.error) return res.status(404).json(result);
  console.log(`[TA] Entry ${req.params.id} removed at ${new Date().toISOString()}`);
  recalcAndNotify();
  res.json({ success: true });
});

// ─── Start ────────────────────────────────────────────────────────────────────

async function start() {
  // Fail fast on missing required secrets — never start with incomplete config
  const required = ['BAMBU_ACCESS_TOKEN', 'TA_PASSWORD', 'EMAIL_USER', 'EMAIL_APP_PASSWORD'];
  const missing  = required.filter(k => !process.env[k]);
  if (missing.length) {
    console.error(`[Server] Missing required env vars: ${missing.join(', ')}`);
    console.error('[Server] Copy server/.env.example to server/.env and fill in all values.');
    process.exit(1);
  }

  const serials = PRINTER_CONFIG.map(p => p.serial);
  bambu.connect(serials);

  // Give MQTT a moment to populate initial states before the first recalc
  setTimeout(recalcAndNotify, 6000);

  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`[Server] Listening on port ${PORT}`));
}

start().catch(e => {
  console.error('[Server] Fatal startup error:', e);
  process.exit(1);
});
