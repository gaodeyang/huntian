"use strict";
const { contextBridge, ipcRenderer } = require("electron");
const listen = (channel, callback) => { const handler = (_event, value) => callback(value); ipcRenderer.on(channel, handler); return () => ipcRenderer.removeListener(channel, handler); };
contextBridge.exposeInMainWorld("huntian", {
  getPluginRuntimeStatus: () => ipcRenderer.invoke("huntian:plugins:status"),
  getPluginContributions: (query) => ipcRenderer.invoke("huntian:plugins:contributions", query),
  updatePluginSetting: (pluginId, settingId, value, scopeId) => ipcRenderer.invoke("huntian:plugins:update-setting", { pluginId, settingId, value, scopeId }),
  resetPluginSetting: (pluginId, settingId, scopeId) => ipcRenderer.invoke("huntian:plugins:reset-setting", { pluginId, settingId, scopeId }),
  onPluginContributionsChanged: (callback) => listen("huntian:plugins:contributions-changed", callback),
  getPluginViewResource: (payload) => ipcRenderer.invoke("huntian:plugins:host-ui-resource", payload),
  openHostDrawnPluginView: (payload) => ipcRenderer.invoke("huntian:plugins:host-ui-open", payload),
  closeHostDrawnPluginView: (instanceId) => ipcRenderer.invoke("huntian:plugins:host-ui-close", { instanceId }),
  sendHostDrawnPluginViewEvent: (instanceId, event) => ipcRenderer.invoke("huntian:plugins:host-ui-event", { instanceId, event }),
  onHostDrawnPluginViewUpdate: (callback) => listen("huntian:plugins:host-ui-update", callback),
  onPluginViewClosed: (callback) => listen("huntian:plugins:view-closed", callback),
});
