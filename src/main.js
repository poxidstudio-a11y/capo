import './style.css';
import '@fontsource/inter/300.css';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/inter/800.css';
import './app.js';
import { Capacitor } from '@capacitor/core';

// PWA: hanya untuk versi web online (https). Aplikasi Android (Capacitor) dan desktop (Electron, app://)
// sudah membawa file sendiri, jadi tidak perlu service worker.
if ('serviceWorker' in navigator && location.protocol === 'https:' && !Capacitor.isNativePlatform()) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(err => console.warn('Service worker gagal:', err));
  });
}
