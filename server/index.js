require('dotenv').config();
const express    = require('express');
const cors       = require('cors');
const BambuClient = require('./bambu');
const QueueManager = require('./queue');
const { notify } = require('./notify');

const PRINTER_CONFIG = require('./printers.json');

const app   = express();
const queue = new QueueManager();
const bambu = new BambuClient(process.env.BAMBU_ACCESS_TOKEN, process.env.BAMBU_REGION || 'us');

// TA-controlled overrides: printerId -> 'active' | 'ooo' | 'close'
const taOverrides = {};

// ─── Middleware ────────────────────────────────────────────────────────────────

app.use(cors({
  origin: process.env.FRONTEND_URL || '*',
  methods: ['GET', 'POST', 'DELETE'],
  allowedHeaders: ['Content-Type', 'X-TA-Password'],
}));
app.use(express.json());

function requireTA(req, res, next) {
  if (req.headers['x-ta-password'] !== process.env.TA_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }
  next();
}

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
        id:              cfg.id,
        material:        cfg.material,
        status:          override,        // 'ooo' | 'close'
        remainingMinutes: 0,
        percent:         0,
        fileName:        '',
        estimatedDone:   null,
        lastUpdate:      bState?.lastUpdate || null,
        stale:           false,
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
      id:              cfg.id,
      material:        cfg.material,
      status,
      remainingMinutes: bState?.remainingMinutes || 0,
      percent:         bState?.percent || 0,
      fileName:        bState?.fileName || '',
      estimatedDone,
      lastUpdate:      bState?.lastUpdate || null,
      stale,
    };
  });
}

/**
 * Simplified printer list used only for queue recalculation.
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

// ─── Bambu MQTT hook ─────────────────────────────────────────────────────────

bambu.onUpdate = () => recalcAndNotify();

// Periodic recalc catches cases where MQTT goes quiet but time passes
setInterval(recalcAndNotify, 60_000);

// ─── Public routes ────────────────────────────────────────────────────────────

app.get('/api/printers', (_req, res) => {
  res.json(buildPrinterList());
});

app.get('/api/queue', (_req, res) => {
  res.json(queue.getPublic());
});

// Student checks their own status using their private token
app.get('/api/queue/status/:token', (req, res) => {
  const status = queue.getByToken(req.params.token);
  if (!status) return res.json({ inQueue: false });
  res.json({ inQueue: true, ...status });
});

app.post('/api/queue/join', (req, res) => {
  const { name, email, phone, material } = req.body || {};

  if (!name?.trim() || !email?.trim() || !material) {
    return res.status(400).json({ error: 'Name, email, and material are required.' });
  }
  if (!['PLA', 'PETG', 'TPU'].includes(material)) {
    return res.status(400).json({ error: 'Invalid material type.' });
  }
  // Basic email format guard
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return res.status(400).json({ error: 'Invalid email address.' });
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
      leaveUrl: `${process.env.FRONTEND_URL}?leave=${result.token}`,
    }
  ).catch(e => console.error('[Notify] joined email failed:', e.message));

  res.json({
    success:        true,
    token:          result.token,
    position:       entry?.position || null,
    estimatedStart: entry?.estimatedStart || null,
  });
});

app.delete('/api/queue/leave/:token', (req, res) => {
  const result = queue.leaveByToken(req.params.token);
  if (result.error) return res.status(404).json(result);
  recalcAndNotify();
  res.json({ success: true });
});

// ─── TA routes (require X-TA-Password header) ─────────────────────────────────

app.get('/api/ta/queue', requireTA, (_req, res) => {
  res.json(queue.getFull());
});

app.post('/api/ta/printer/:id/override', requireTA, (req, res) => {
  const id = parseInt(req.params.id, 10);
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
  }

  recalcAndNotify();
  res.json({ success: true });
});

app.delete('/api/ta/queue/:id', requireTA, (req, res) => {
  const result = queue.removeById(req.params.id);
  if (result.error) return res.status(404).json(result);
  recalcAndNotify();
  res.json({ success: true });
});

// ─── Start ────────────────────────────────────────────────────────────────────

async function start() {
  const serials = PRINTER_CONFIG.map(p => p.serial);
  bambu.connect(serials);

  // Give MQTT a moment to populate initial states before first recalc
  setTimeout(recalcAndNotify, 6000);

  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`[Server] Listening on port ${PORT}`));
}

start().catch(e => {
  console.error('[Server] Fatal startup error:', e);
  process.exit(1);
});
