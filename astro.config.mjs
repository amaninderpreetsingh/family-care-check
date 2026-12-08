import cloudflare from '@astrojs/cloudflare';
import react from '@astrojs/react';
import { defineConfig } from 'astro/config';

// Islands are mounted by component scripts, not client:* directives, so
// @astrojs/react never adds the React Refresh setup that .tsx files need in dev.
const reactRefreshInDev = {
  name: 'react-refresh-in-dev',
  hooks: {
    'astro:config:setup': ({ command, injectScript }) => {
      if (command === 'dev') injectScript('page', "import '@vitejs/plugin-react/preamble';");
    },
  },
};

export default defineConfig({
  // Canonical and share links. The deploy workflow sets it for the workers.dev preview,
  // and render-wrangler-config.mjs checks it.
  site: process.env.FCC_SITE_URL || 'https://familycarecheck.com',
  output: 'server',
  // Every page lives at /plan, not /plan/, whether prerendered or not.
  trailingSlash: 'never',
  build: { format: 'file' },
  // Lossless. Astro 7's default ('jsx') drops the spaces between inline
  // elements that the ported mock HTML relies on.
  compressHTML: true,
  // No accounts, so no sessions (and no KV namespace).
  session: false,
  adapter: cloudflare({
    // The deploy workflow points this at its rendered config, so prerendered
    // pages are built with the live PUBLIC_* values.
    configPath: process.env.FCC_WRANGLER_CONFIG ?? 'wrangler.toml',
    // Images are pre-sized files; nothing is resized at runtime.
    imageService: 'passthrough',
  }),
  integrations: [react(), reactRefreshInDev],
  devToolbar: { enabled: false },
  vite: {
    // 0 = never inline a script or asset. The CSP has no 'unsafe-inline' scripts.
    build: { assetsInlineLimit: 0 },
    // Fail instead of moving to the next port, which may be another worker's.
    server: { strictPort: true },
  },
});
