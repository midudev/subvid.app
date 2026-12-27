// @ts-check
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';

import tailwindcss from '@tailwindcss/vite';
import cloudflare from '@astrojs/cloudflare';
import sitemap from '@astrojs/sitemap';

// Marker Home.astro leaves at the end of the landing markup.
const LANDING_END = '<span id="landing-end" hidden></span>';

/**
 * Extract the localized editor UI and start fetching the demo alongside
 * the upload module on wide screens. On mobile the observer decides when
 * it's close enough to fetch. The worker starts once the demo runs.
 * @returns {import('astro').AstroIntegration}
 */
function optimizeLanding() {
  return {
    name: 'optimize-landing',
    hooks: {
      'astro:build:done': async ({ dir }) => {
        const root = fileURLToPath(dir);
        const pages = (await readdir(root, { recursive: true })).filter((file) =>
          file.endsWith('.html')
        );
        /** @type {Map<string, Promise<string>>} */
        const sources = new Map();
        const read = (/** @type {string} */ url) => {
          if (!sources.has(url)) sources.set(url, readFile(`${root}${url}`, 'utf8').catch(() => ''));
          return /** @type {Promise<string>} */ (sources.get(url));
        };

        for (const page of pages) {
          const file = `${root}${page}`;
          let html = await readFile(file, 'utf8');
          if (!html.includes(LANDING_END)) continue;

          // Only the upload UI belongs on the critical path. Keep the localized
          // template and the session bundle independently cacheable under /_astro.
          const template = html.match(/<template id="session-ui">([\s\S]*?)<\/template>/);
          if (!template || !template[1].includes('id="session-strings"'))
            throw new Error(`Missing session template in ${page}`);
          const hash = createHash('sha256').update(template[1]).digest('hex').slice(0, 16);
          const url = `/_astro/session-${hash}.txt`;
          await writeFile(`${root}${url}`, template[1]);
          html = html.replace(template[0], `<template id="session-ui" data-src="${url}"></template>`);

          const entries = [...html.matchAll(/<script type="module" src="([^"]+)"/g)].map(
            (match) => match[1]
          );
          for (const entry of entries) {
            const code = await read(entry);
            const demo = code.match(/import\(["'`]\.\/(homeDemo\.[\w-]+\.js)["'`]\)/);
            if (!demo) continue;
            const url = entry.slice(0, entry.lastIndexOf('/') + 1) + demo[1];
            const link = `<link rel="modulepreload" media="(min-width: 960px)" href="${url}">`;
            html = html.replace(LANDING_END, LANDING_END + link);
          }
          await writeFile(file, html);
        }
      }
    }
  };
}

// https://astro.build/config
export default defineConfig({
  // Production URL — required for absolute canonical/hreflang/OG URLs and the
  // sitemap. Update this if the site is served from a different domain.
  site: 'https://subvid.app',
  output: 'server',
  devToolbar: {
    enabled: false
  },
  // Inline the landing styles. The editor loads its own stylesheet on demand.
  build: {
    inlineStylesheets: 'always'
  },
  // The Cloudflare adapter targets the Workers runtime for edge middleware,
  // while the public pages are emitted as prerendered static assets.
  adapter: cloudflare({ imageService: 'compile' }),
  i18n: {
    locales: ['en', 'es'],
    defaultLocale: 'en',
    routing: {
      prefixDefaultLocale: false
    }
  },
  integrations: [
    optimizeLanding(),
    sitemap({
      i18n: {
        defaultLocale: 'en',
        locales: { en: 'en', es: 'es' }
      }
    })
  ],
  vite: {
    plugins: [tailwindcss()],
    optimizeDeps: {
      exclude: ['mediabunny']
    },
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url))
      }
    },
    worker: {
      format: 'es'
    }
  }
});