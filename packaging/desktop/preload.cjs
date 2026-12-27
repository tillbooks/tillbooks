// preload.cjs: the only bridge between the Studio page and the desktop app (sandboxed, context-isolated).
//
// It exposes exactly what TillApp.swift's WKScriptMessageHandlers expose, under the same names, so the
// Studio finds them where it already looks (app/src/lib/studio-key.ts reads
// `window.webkit.messageHandlers.till` and `.tillPick`):
//   - till.postMessage({ type: 'rekey' })  ask the app for a fresh ticket (no reply);
//   - tillPick.postMessage()               open the native file picker; resolves to a path or null;
//   - tillAgent.postMessage(address)       open an agent app with a question filled in; resolves to true or false.
// Nothing else: no Node, no ipcRenderer, no file access. The main process also checks that every message
// comes from the main frame of the Studio on 127.0.0.1:<port> before acting on it.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('webkit', {
  messageHandlers: {
    till: {
      postMessage(body) {
        const type = body && typeof body.type === 'string' ? body.type : '';
        ipcRenderer.send('till', { type });
      },
    },
    tillPick: {
      postMessage() {
        return ipcRenderer.invoke('tillPick');
      },
    },
    tillAgent: {
      postMessage(address) {
        return ipcRenderer.invoke('tillAgent', typeof address === 'string' ? address : '');
      },
    },
  },
});
