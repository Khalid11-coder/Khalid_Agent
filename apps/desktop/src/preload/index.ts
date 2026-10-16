import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { API_CHANNEL, EVENT_NAMES, type Bridge, type MainEvents } from '../shared/api.js';

/** The only door between the UI and the system: typed calls in, whitelisted events out. */
const bridge: Bridge = {
  // Main replies { ok, value } | { ok: false, error } so error messages arrive clean (no IPC prefix).
  call: async (method, ...args) => {
    const reply = (await ipcRenderer.invoke(API_CHANNEL, method, ...args)) as { ok: true; value: never } | { ok: false; error: string };
    if (!reply.ok) throw new Error(reply.error);
    return reply.value;
  },
  on(event, listener) {
    if (!EVENT_NAMES.includes(event)) throw new Error(`Unknown event ${event}`);
    const wrapped = (_e: IpcRendererEvent, payload: MainEvents[typeof event]) => listener(payload);
    ipcRenderer.on(event, wrapped);
    return () => ipcRenderer.removeListener(event, wrapped);
  },
};

contextBridge.exposeInMainWorld('ka', bridge);
