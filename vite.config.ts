import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import {defineConfig} from 'vite';
import {injectBuildPublicUrlIntoHtml, validatePublicAppUrl} from './server/publicAppUrl.ts';

function resolveBuildPublicUrl(): string | null {
  return validatePublicAppUrl(process.env.PUBLIC_APP_URL, {
    isProduction: process.env.NODE_ENV === 'production',
    requireInProduction: false,
    context: 'build',
  });
}

export default defineConfig(() => {
  const buildPublicUrl = resolveBuildPublicUrl();
  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'inject-public-app-url',
        apply: 'build',
        transformIndexHtml(html: string): string {
          return injectBuildPublicUrlIntoHtml(html, buildPublicUrl);
        },
      },
    ],
    resolve: {
      alias: {
        '@': import.meta.dirname,
      },
    },
    server: {
      host: process.env.HOST || '127.0.0.1',
      port: 3000,
      allowedHosts: true as const,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Exclude non-frontend directories from dev file watching when HMR is active.
      watch:
        process.env.DISABLE_HMR === 'true'
          ? null
          : {
              ignored: ['**/.agents/**', '**/docs/**', '**/data/**', '**/tests/**'],
            },
    },
  };
});
