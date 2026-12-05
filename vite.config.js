import { defineConfig } from 'vite';

// base './' wajib agar aset terbaca dari dalam aplikasi Capacitor (file lokal).
export default defineConfig({
  base: './',
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 1500 },
  server: { port: 5173, strictPort: true }
});
