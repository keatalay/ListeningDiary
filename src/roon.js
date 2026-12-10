'use strict';
// Connects to the Roon Core as an extension and feeds zone updates to the tracker.
// Pairing: after first start, enable "Fermata" in Roon > Settings > Extensions.
const fs = require('fs');
const path = require('path');
const RoonApi = require('node-roon-api');
const RoonApiStatus = require('node-roon-api-status');
const RoonApiTransport = require('node-roon-api-transport');
const RoonApiImage = require('node-roon-api-image');

function startRoon(tracker, { configDir, log = console.log } = {}) {
  const state = { paired: false, core_name: null, image: null };
  configDir = configDir || process.env.ROON_CONFIG_DIR || path.join(__dirname, '..', 'data');
  fs.mkdirSync(configDir, { recursive: true });
  const configFile = path.join(configDir, 'roon-config.json');
  const readConfig = () => { try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return {}; } };

  let transport = null;
  const roon = new RoonApi({
    extension_id: 'com.listeningdiary.tracker', // kept from the old name: Roon knows the extension by it
    display_name: 'Fermata',
    display_version: require('../package.json').version,
    publisher: 'Fermata',
    email: 'noreply@example.invalid',
    website: 'https://github.com/',
    log_level: 'none',
    // Store pairing tokens in the data volume instead of the working directory.
    get_persisted_state: () => readConfig().roonstate || {},
    set_persisted_state: s => { const c = readConfig(); c.roonstate = s; fs.writeFileSync(configFile, JSON.stringify(c, null, 2)); },

    core_paired(core) {
      state.paired = true;
      state.core_name = core.display_name;
      state.image = core.services.RoonApiImage;
      transport = core.services.RoonApiTransport;
      log(`[roon] paired with core "${core.display_name}"`);
      svcStatus.set_status(`Tracking listens from ${core.display_name}`, false);
      transport.subscribe_zones((response) => {
        if (response === 'Subscribed' || response === 'Changed') {
          try { tracker.update(Object.values(transport._zones || {}), new Date()); }
          catch (e) { log('[roon] tracker error', e); }
        }
      });
    },
    core_unpaired(core) {
      log(`[roon] unpaired from core "${core.display_name}"`);
      state.paired = false; state.image = null; transport = null;
      tracker.update([], new Date());
    },
  });

  const svcStatus = new RoonApiStatus(roon);
  roon.init_services({
    required_services: [RoonApiTransport, RoonApiImage],
    provided_services: [svcStatus],
  });
  svcStatus.set_status('Waiting for authorization in Roon > Settings > Extensions', false);

  // Optional: connect to a fixed core address when multicast discovery can't
  // reach it (e.g. Docker without host networking). ROON_CORE=192.168.1.10:9330
  if (process.env.ROON_CORE) {
    const [host, port] = process.env.ROON_CORE.trim().split(':');
    const target = `${host}:${Number(port || 9330)}`;
    log(`[roon] connecting to Roon Core at ${target}`);
    let warned = false;
    // The library only calls onclose for connections that opened; a refused
    // connection only reports onerror. Retry once per attempt either way.
    const connect = () => {
      let retried = false;
      const retry = () => {
        if (retried) return;
        retried = true;
        if (!state.paired && !warned) { log(`[roon] can't reach ${target} yet; retrying every 5s. Check ROON_CORE.`); warned = true; }
        setTimeout(connect, 5000);
      };
      roon.ws_connect({ host, port: Number(port || 9330), onclose: retry, onerror: retry });
    };
    connect();
  } else {
    log('[roon] looking for a Roon Core on the local network (set ROON_CORE if it is never found)');
    roon.start_discovery();
  }

  // Close idle sessions even when Roon sends nothing.
  const timer = setInterval(() => tracker.tick(new Date()), 60000);
  timer.unref();

  return {
    state,
    getImage(key, opts) {
      return new Promise((resolve, reject) => {
        if (!state.image) return reject(new Error('not paired'));
        state.image.get_image(key, opts, (err, contentType, body) => err ? reject(new Error(err)) : resolve({ contentType, body }));
      });
    },
  };
}

module.exports = { startRoon };
