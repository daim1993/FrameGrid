'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const INVOKE = new Set([
  'app:status', 'app:logs', 'app:open-logs', 'app:pending-file', 'app:quit',
  'farm:state', 'farm:submit', 'farm:job', 'farm:node', 'farm:preview', 'farm:log', 'farm:become-manager', 'farm:rejoin',
  'project:inspect', 'project:locate', 'path:portable',
  'dialog:project', 'dialog:folder', 'dialog:file',
  'shell:open', 'shell:show',
  'settings:get', 'settings:set',
  'engines:rescan', 'ae:templates', 'cache:info', 'cache:clear',
  'node:pause',
  'update:check', 'update:install', 'update:token', 'update:news',
  'win:minimize', 'win:maximize', 'win:close',
]);
const EVENTS = new Set(['status', 'farm-dirty', 'toast', 'log', 'open-file', 'settings']);

contextBridge.exposeInMainWorld('fg', {
  invoke(channel, ...args) {
    if (!INVOKE.has(channel)) return Promise.reject(new Error(`Blocked channel ${channel}`));
    return ipcRenderer.invoke(channel, ...args);
  },
  on(channel, callback) {
    if (!EVENTS.has(channel)) return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  pathForFile(file) {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return file && file.path ? file.path : '';
    }
  },
  platform: process.platform,
});
