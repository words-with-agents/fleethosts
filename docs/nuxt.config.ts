import { detectHost } from 'vite-hub'

// Local builds and CI run on Node with SQLite. A Cloudflare build (Workers Builds sets WORKERS_CI, `vitehub deploy
// --host cloudflare` sets VITEHUB_HOST) targets D1 and KV, and `pnpm run deploy` applies D1 migrations and uploads the
// Worker.
const host = detectHost() ?? 'node'

export default defineNuxtConfig({
  modules: ['vite-hub/nuxt', 'vite-hub/docs/nuxt'],
  docs: {
    site: {
      name: 'fleethosts',
      url: 'https://fleethosts.loadsheet.dev',
      description: 'Reach machines over ssh and Tailscale: resolve hosts and tags, run a command on each, and record the fleet a program last saw.',
    },
    // The header links beside the logo. ViteHub Docs names the first one "Docs" and the rest by their labels.
    start: {
      section: 'guide',
      links: [
        { label: 'Guide', to: '/guide' },
        { label: 'API', to: '/reference/api' },
      ],
    },
    github: { repo: 'words-with-agents/fleethosts', dir: 'docs/content' },
    socials: [
      { label: 'fleethosts on npmx', icon: 'i-lucide-package', to: 'https://npmx.dev/package/fleethosts' },
      { label: '@_onmax on X', icon: 'i-simple-icons-x', to: 'https://x.com/_onmax' },
    ],
    seoAudit: 'error',
    // The install tabs' order and logos.
    parser: 'parser.ts',
  },
  vitehub: {
    name: 'fleethosts-docs',
    database: host === 'cloudflare'
      ? { driver: 'cloudflare', databaseName: 'fleethosts-docs', databaseId: process.env.FLEETHOSTS_DOCS_D1_ID, migrateOnDeploy: true }
      : true,
    kv: host === 'cloudflare'
      ? { driver: 'cloudflare', namespaceName: 'fleethosts-docs', namespaceId: process.env.FLEETHOSTS_DOCS_KV_ID }
      : true,
    console: true,
  },
  nitro: {
    cloudflare: {
      wrangler: {
        routes: [{ pattern: 'fleethosts.loadsheet.dev', custom_domain: true }],
        workers_dev: false,
      },
    },
  },
  fonts: {
    // The ViteHub theme names Geist only in --font-sans and --font-mono, which @nuxt/fonts 1.x doesn't scan.
    families: ['Geist', 'Geist Mono'].map(name => ({
      name,
      provider: 'google',
      weights: ['400 700'],
      styles: ['normal'],
      subsets: ['latin', 'latin-ext'],
      global: true,
    })),
  },
  compatibilityDate: '2026-11-01',
})
