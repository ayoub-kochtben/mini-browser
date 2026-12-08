'use strict';
/**
 * Bridge between the UI (isolated renderer) and the engine (main process).
 * The renderer gets one call() function plus a small event subscription API;
 * it never touches Node directly.
 */
const { contextBridge, ipcRenderer } = require('electron');

const EVENTS = [
  'mb:flow',
  'mb:cache',
  'mb:log',
  'mb:proxy',
  'mb:intercept',
  'mb:intercept-pending',
  'mb:intercept-mode',
  'mb:open-tab',
];

contextBridge.exposeInMainWorld('mb', {
  /** Invoke an engine action: await mb.call('cache.list'). */
  call(action, payload) {
    return ipcRenderer.invoke('mb', { action, payload }).then((res) => {
      if (res && res.__error) throw new Error(res.__error);
      return res;
    });
  },
  /** Subscribe to an engine event; returns an unsubscribe function. */
  on(channel, fn) {
    if (!EVENTS.includes(channel)) throw new Error('canal inconnu: ' + channel);
    const wrapped = (_e, payload) => fn(payload);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
});
