const { v4: uuidv4 } = require('uuid');
const fs   = require('fs');
const path = require('path');

const QUEUE_FILE         = path.join(__dirname, 'queue.json');
const ACTIVE_PRINTS_FILE = path.join(__dirname, 'active_prints.json');

// How long a print slot is assumed to take (used to schedule the next person)
const ASSUMED_PRINT_MS = 2 * 60 * 60 * 1000; // 2 hours

// Notify this many ms before the printer becomes free (gives student time to walk over)
const NOTIFY_EARLY_MS = 5 * 60 * 1000; // 5 minutes

class QueueManager {
  constructor() {
    this.queue        = this._load();
    // Tracks makers whose print is currently in progress (notified and left queue).
    // Maps normalized email -> { printerId, startedAt }
    // Persisted to disk so a server restart doesn't accidentally grant a second slot.
    this.activePrints = this._loadActivePrints();
  }

  // ── Persistence ──────────────────────────────────────────────────────────────

  _load() {
    try {
      if (fs.existsSync(QUEUE_FILE)) {
        const raw = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
        return raw.map(item => ({
          ...item,
          joinedAt:       new Date(item.joinedAt),
          estimatedStart: item.estimatedStart ? new Date(item.estimatedStart) : null,
        }));
      }
    } catch (e) {
      console.error('[Queue] Failed to load queue:', e.message);
    }
    return [];
  }

  _save() {
    try {
      fs.writeFileSync(QUEUE_FILE, JSON.stringify(this.queue, null, 2));
    } catch (e) {
      console.error('[Queue] Failed to save queue:', e.message);
    }
  }

  _loadActivePrints() {
    try {
      if (fs.existsSync(ACTIVE_PRINTS_FILE)) {
        // Stored as array of [email, data] pairs for JSON compatibility with Map
        const raw = JSON.parse(fs.readFileSync(ACTIVE_PRINTS_FILE, 'utf8'));
        return new Map(raw.map(([email, data]) => [
          email,
          { ...data, startedAt: new Date(data.startedAt) },
        ]));
      }
    } catch (e) {
      console.error('[Queue] Failed to load active prints:', e.message);
    }
    return new Map();
  }

  _saveActivePrints() {
    try {
      fs.writeFileSync(
        ACTIVE_PRINTS_FILE,
        JSON.stringify([...this.activePrints.entries()], null, 2)
      );
    } catch (e) {
      console.error('[Queue] Failed to save active prints:', e.message);
    }
  }

  // ── One-print-at-a-time enforcement ──────────────────────────────────────────

  /**
   * Mark a maker as actively printing on a specific printer.
   * Called when a notified user is removed from the queue (they went to print).
   * Prevents them from rejoining until completePrint() is called for that printer.
   */
  startPrint(email, printerId) {
    this.activePrints.set(email.toLowerCase().trim(), {
      printerId,
      startedAt: new Date(),
    });
    this._saveActivePrints();
  }

  /**
   * Release the active print slot for a given printer.
   * Called when a printer transitions back to idle/finished, or when a TA
   * marks it OOO/close. Allows the assigned maker to rejoin the queue.
   * @param {number} printerId
   */
  completePrint(printerId) {
    let changed = false;
    for (const [email, data] of this.activePrints) {
      if (data.printerId === printerId) {
        this.activePrints.delete(email);
        changed = true;
      }
    }
    if (changed) this._saveActivePrints();
  }

  isPrintInProgress(email) {
    return this.activePrints.has(email.toLowerCase().trim());
  }

  // ── Queue operations ──────────────────────────────────────────────────────────

  isEmailQueued(email) {
    return this.queue.some(item => item.email === email.toLowerCase().trim());
  }

  join({ name, email, phone, material }) {
    const normalizedEmail = email.toLowerCase().trim();

    // Block duplicate active queue entries
    if (this.isEmailQueued(normalizedEmail)) {
      return { error: 'This email is already in the queue. You can only hold one spot at a time.' };
    }

    // Block rejoining while a print is still in progress on the assigned printer
    if (this.isPrintInProgress(normalizedEmail)) {
      return { error: 'Your print is currently in progress. You can rejoin the queue once your print is complete.' };
    }

    const item = {
      id:              uuidv4(),
      token:           uuidv4(), // secret — given only to the maker, used for self-removal
      name:            name.trim(),
      email:           normalizedEmail,
      phone:           phone?.trim() || null,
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
    const item = this.queue[idx];

    // If they were already notified (called to the printer), start tracking their
    // active print so they cannot immediately rejoin while their job is running.
    if (item.notified && item.assignedPrinter !== null) {
      this.startPrint(item.email, item.assignedPrinter);
    }

    this.queue.splice(idx, 1);
    this._save();
    return { success: true };
  }

  removeById(id) {
    const idx = this.queue.findIndex(i => i.id === id);
    if (idx === -1) return { error: 'Queue entry not found.' };
    const item = this.queue[idx];

    // Same active print tracking as leaveByToken — TA removal after notification
    // means the maker went to the printer
    if (item.notified && item.assignedPrinter !== null) {
      this.startPrint(item.email, item.assignedPrinter);
    }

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

  // TA view: full contact info except tokens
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
    const now   = new Date();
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

      // Notify if the printer will be free within NOTIFY_EARLY_MS and not yet notified
      if (!item.notified && (assigned.time - now) <= NOTIFY_EARLY_MS) {
        item.notified = true;
        toNotify.push({ ...item });
      }

      // Return printer to pool after the assumed print duration
      pool.push({ id: assigned.id, time: new Date(assigned.time.getTime() + ASSUMED_PRINT_MS) });
      pool.sort((a, b) => a.time - b.time);
    });

    this._save();
    return toNotify;
  }
}

module.exports = QueueManager;
