"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("hostBrowserDownloads", Object.freeze({
  list: () => ipcRenderer.invoke("huntian:host-browser:downloads:list"),
  theme: () => ipcRenderer.invoke("huntian:host-browser:downloads:theme"),
  command: (type, id) => ipcRenderer.invoke("huntian:host-browser:downloads:command", { type, id }),
  onChanged: (callback) => {
    const listener = (_event, items) => callback(items);
    ipcRenderer.on("huntian:host-browser:downloads-changed", listener);
    return () => ipcRenderer.removeListener("huntian:host-browser:downloads-changed", listener);
  },
  onTheme: (callback) => {
    const listener = (_event, theme) => callback(theme);
    ipcRenderer.on("huntian:host-browser:theme", listener);
    return () => ipcRenderer.removeListener("huntian:host-browser:theme", listener);
  },
}));
