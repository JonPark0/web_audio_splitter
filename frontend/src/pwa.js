/**
 * Installing the app: registers the service worker (sw.js) and keeps the
 * browser's install prompt for the header's Install button. Both need a
 * secure context (HTTPS or localhost); on plain http:// neither exists and
 * the app runs as an ordinary page.
 */
import { useSyncExternalStore } from 'react';

let promptEvent = null;
const listeners = new Set();

function setPrompt(event) {
  promptEvent = event;
  listeners.forEach((l) => l());
}

/** Call before rendering: the prompt event can fire early and only once. */
export function setupPwa() {
  // Chromium only. Not preventDefault()ed, so the browser's own install UI
  // stays (phones have no room for the button in the header).
  window.addEventListener('beforeinstallprompt', setPrompt);
  window.addEventListener('appinstalled', () => setPrompt(null));

  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('Service worker not registered:', err));
    });
  }
}

/** The install function while the browser offers installation, else null. */
export function useInstall() {
  const event = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => promptEvent
  );
  if (!event) return null;
  return () => {
    // An event can prompt only once; if dismissed, the browser sends a new one.
    setPrompt(null);
    event.prompt();
  };
}
