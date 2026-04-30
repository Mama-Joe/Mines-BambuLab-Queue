const mqtt = require('mqtt');
const https = require('https');

const MQTT_HOSTS = {
  us: 'us.mqtt.bambulab.com',
  eu: 'eu.mqtt.bambulab.com',
  cn: 'cn.mqtt.bambulab.com',
};

function extractUserIdFromToken(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    return payload.user_id || payload.uid || payload.sub || null;
  } catch {
    return null;
  }
}

class BambuClient {
  constructor(accessToken, region = 'us') {
    this.accessToken = accessToken;
    this.region = region;
    this.userId = extractUserIdFromToken(accessToken) || process.env.BAMBU_USER_ID;
    this.client = null;
    this.states = new Map(); // serial -> state object
    this.onUpdate = null;    // callback(serial, state)

    if (!this.userId) {
      console.warn('Could not extract user_id from token. Set BAMBU_USER_ID in .env');
    }
  }

  fetchDevices() {
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: 'api.bambulab.com',
        path: '/v1/iot-service/api/user/bind',
        method: 'GET',
        headers: { Authorization: `Bearer ${this.accessToken}` },
      }, res => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => {
          try {
            const json = JSON.parse(raw);
            resolve(json.devices || json.data?.devices || []);
          } catch (e) {
            reject(new Error(`Device list parse failed: ${raw.slice(0, 200)}`));
          }
        });
      });
      req.on('error', reject);
      req.end();
    });
  }

  connect(serials) {
    const host = MQTT_HOSTS[this.region] || MQTT_HOSTS.us;
    const clientId = `bambu_queue_manager_${Date.now()}`;

    this.client = mqtt.connect(`mqtts://${host}:8883`, {
      clientId,
      username: `u_${this.userId}`,
      password: this.accessToken,
      rejectUnauthorized: true,
      keepalive: 60,
      reconnectPeriod: 5000,
    });

    this.client.on('connect', () => {
      console.log(`[Bambu] Connected to MQTT (${host})`);
      serials.forEach(serial => {
        this.client.subscribe(`device/${serial}/report`, err => {
          if (err) console.error(`[Bambu] Subscribe failed for ${serial}:`, err.message);
        });
      });
    });

    this.client.on('message', (topic, message) => {
      const match = topic.match(/^device\/(.+)\/report$/);
      if (!match) return;
      const serial = match[1];

      try {
        const data = JSON.parse(message.toString());
        const print = data.print;
        if (!print) return;

        const prev = this.states.get(serial) || {};
        const updated = {
          serial,
          gcodeState:       print.gcode_state        ?? prev.gcodeState       ?? 'IDLE',
          remainingMinutes: print.mc_remaining_time   ?? prev.remainingMinutes ?? 0,
          percent:          print.mc_percent          ?? prev.percent          ?? 0,
          fileName:         print.subtask_name        ?? prev.fileName         ?? '',
          layerNum:         print.layer_num           ?? prev.layerNum         ?? 0,
          totalLayers:      print.total_layer_num     ?? prev.totalLayers      ?? 0,
          lastUpdate:       new Date(),
        };

        this.states.set(serial, updated);
        if (this.onUpdate) this.onUpdate(serial, updated);
      } catch (e) {
        console.error('[Bambu] Parse error:', e.message);
      }
    });

    this.client.on('error', err => console.error('[Bambu] MQTT error:', err.message));
    this.client.on('reconnect', ()  => console.log('[Bambu] Reconnecting...'));
    this.client.on('offline', ()    => console.log('[Bambu] MQTT offline'));
  }

  getState(serial) {
    return this.states.get(serial) || null;
  }

  disconnect() {
    this.client?.end();
  }
}

module.exports = BambuClient;
