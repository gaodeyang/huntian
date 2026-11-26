"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("hostBrowser", Object.freeze({
  snapshot: () => ipcRenderer.invoke("huntian:host-browser:snapshot"),
  command: (command) => ipcRenderer.invoke("huntian:host-browser:command", command),
  listBookmarks: () => ipcRenderer.invoke("huntian:host-browser:bookmarks:list"),
  saveBookmark: (bookmark) => ipcRenderer.invoke("huntian:host-browser:bookmarks:upsert", bookmark),
  removeBookmark: (id) => ipcRenderer.invoke("huntian:host-browser:bookmarks:remove", id),
  listDownloads: () => ipcRenderer.invoke("huntian:host-browser:downloads:list"),
  onDownloadsChanged: (callback) => {
    const listener = (_event, downloads) => callback(downloads);
    ipcRenderer.on("huntian:host-browser:downloads-changed", listener);
    return () => ipcRenderer.removeListener("huntian:host-browser:downloads-changed", listener);
  },
  onBookmarksChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("huntian:host-browser:bookmarks-changed", listener);
    return () => ipcRenderer.removeListener("huntian:host-browser:bookmarks-changed", listener);
  },
  onSiteIconsChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("huntian:host-browser:site-icons-changed", listener);
    return () => ipcRenderer.removeListener("huntian:host-browser:site-icons-changed", listener);
  },
  onShortcut: (callback) => {
    const listener = (_event, shortcut) => callback(shortcut);
    ipcRenderer.on("huntian:host-browser:shortcut", listener);
    return () => ipcRenderer.removeListener("huntian:host-browser:shortcut", listener);
  },
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("huntian:host-browser:state", listener);
    return () => ipcRenderer.removeListener("huntian:host-browser:state", listener);
  },
}));
