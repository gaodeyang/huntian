const { setTimeout: delay } = require('node:timers/promises');

// The bundled renderer has a different storage origin, even in the same profile.
async function loadDevRenderer(win, url) {
  for (let attempt = 0; ; attempt++) {
    try {
      await win.loadURL(url);
      return;
    } catch (error) {
      if (win.isDestroyed?.() || error.code === 'ERR_ABORTED') throw error;
      if (attempt || !['ERR_FAILED', 'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_RESET', 'ERR_NETWORK_CHANGED'].includes(error.code)) {
        throw new Error(`Cannot load Vite at ${new URL(url).origin}. Check the dev server and restart the window. ${error.message}`, { cause: error });
      }
      await delay(350);
      if (win.isDestroyed?.()) throw error;
    }
  }
}

module.exports = { loadDevRenderer };
