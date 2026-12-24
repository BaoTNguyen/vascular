import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';

const plexusTarget = process.env.VASCULAR_PLEXUS_URL || 'http://127.0.0.1:8787';

export default defineConfig({
  plugins: [tailwindcss(), svelte()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: plexusTarget,
        changeOrigin: true,
      },
    },
  },
});
