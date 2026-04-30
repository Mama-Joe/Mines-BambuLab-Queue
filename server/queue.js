const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');

const QUEUE_FILE = path.join(__dirname, 'queue.json');

// How long a print slot is assumed to take (so we can schedule the next person)
const ASSUMED_PRINT_MS = 2 * 60 * 60 * 1000; // 2 hours

// Notify this many ms before the printer becomes free (gives student time to walk over)
const NOTIFY_EARLY_MS = 5 * 60 * 1000; // 5 minutes

class QueueManager {
  constructor() {
    this.queue = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(QUEUE_FILE)) {
        const raw = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
        return raw.map(item => ({
          ...item,
          joinedAt:      new Date(item.joinedAt),
          estimatedStart: item.estimatedStart ? new Date(item.estimatedStart) : null,
        }));
      }
    } catch (e) {
      console.error('[Queue] Failed to load:', e.message);
    }
    return [];
  }

  _save() {
    try {
      fs.writeFileSync(QUEUE_FILE, JSON.stringify(this.queue, null, 2));
    } catch (e) {
      console.error('[Queue] Failed to save:', e.message);
    }
  }

  isEmailQueued(email) {
    return this.queue.some(item => item.email === email.toLowerCase().trim());
  }

  join({ name, email, phone, material }) {
    const normalizedEmail = email.toLowerCase().trim();

    if (this.isEmailQueued(normalizedEmail)) {
      return { error: 'This email is already in the queue. You can only hold one spot at a time.' };
    }

    const item = {
      id:              uuidv4(),
      token:           uuidv4(), // secret — given only to the student, used for self-removal
      name:            name.trim(),
      email:           normalizedEmail,
      phone:           phone?.trim() || null, // stored for future SMS
      material,
      joinedAt:        new Date(),
      assignedPrinter: null,
      estimatedStart:  null,
      notified:        false,
    };

    this.queue.push(item);
    this._save();
    return { success: true, id: item.id, token: item.token };
  }

  leaveByToken(token) {
    const idx = this.queue.findIndex(i => i.token === token);
    if (idx === -1) return { error: 'Invalid or expired queue token.' };
    this.queue.splice(idx, 1);
    this._save();
    return { success: true };
  }

  removeById(id) {
    const idx = this.queue.findIndex(i => i.id === id);
    if (idx === -1) return { error: 'Queue entry not found.' };
    this.queue.splice(idx, 1);
    this._save();
    return { success: true };
  }

  getByToken(token) {
    const idx = this.queue.findIndex(i => i.token === token);
    if (idx === -1) return null;
    const { token: _t, ...safe } = this.queue[idx];
    return { ...safe, position: idx + 1 };
  }

  // Public view: name + material + timing only (no contact info, no tokens)
  getPublic() {
    return this.queue.map((item, i) => ({
      position:        i + 1,
      name:            item.name,
      material:        item.material,
      estimatedStart:  item.estimatedStart,
      assignedPrinter: item.assignedPrinter,
    }));
  }

  // TA view: full info except tokens
  getFull() {
    return this.queue.map((item, i) => {
      const { token: _t, ...rest } = item;
      return { ...rest, position: i + 1 };
    });
  }

  /**
   * Recalculate printer assignments for every person in the queue.
   * printers: [{ id, material, available: bool, estimatedDone: Date|null }]
   * Returns array of queue items that need to be notified right now.
   */
  recalculate(printers) {
    const now = new Date();
    const pools = { PLA: [], PETG: [], TPU: [] };

    printers.forEach(p => {
      if (!p.available) return;
      const avail = (p.estimatedDone && p.estimatedDone > now)
        ? new Date(p.estimatedDone)
        : new Date(now);
      if (pools[p.material]) {
        pools[p.material].push({ id: p.id, time: avail });
      }
    });

    Object.keys(pools).forEach(k => pools[k].sort((a, b) => a.time - b.time));

    const toNotify = [];

    this.queue.forEach(item => {
      const pool = pools[item.material];
      if (!pool || pool.length === 0) {
        item.assignedPrinter = null;
        item.estimatedStart  = null;
        return;
      }

      const assigned = pool.shift();
      item.assignedPrinter = assigned.id;
      item.estimatedStart  = new Date(assigned.time);

      // Notify if printer will be free within NOTIFY_EARLY_MS and not yet notified
      if (!item.notified && (assigned.time - now) <= NOTIFY_EARLY_MS) {
        item.notified = true;
        toNotify.push({ ...item });
      }

      // Return printer to pool after assumed print time
      pool.push({ id: assigned.id, time: new Date(assigned.time.getTime() + ASSUMED_PRINT_MS) });
      pool.sort((a, b) => a.time - b.time);
    });

    this._save();
    return toNotify;
  }
}

module.exports = QueueManager;
