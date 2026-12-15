import { defineConfig } from 'vitepress'

const GITHUB = 'https://github.com/codx-junior/codx-cloud-engine'

export default defineConfig({
  lang: 'en-US',
  title: 'codx-cloud-engine',
  description: 'A single-host KVM cloud with a Hetzner-compatible API and an operator console.',
  appearance: 'dark',
  cleanUrls: true,
  srcExclude: ['README.md', 'deploy/**'],
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
    ['meta', { name: 'theme-color', content: '#0e0e12' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'codx-cloud-engine' }],
    ['meta', { property: 'og:title', content: 'codx-cloud-engine' }],
    ['meta', { property: 'og:description', content: 'Single-host KVM cloud with a Hetzner-compatible API and an operator console.' }],
    ['meta', { property: 'og:image', content: 'https://cxj-cloud-engine.codx-junior.ai/social-card.png' }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:image', content: 'https://cxj-cloud-engine.codx-junior.ai/social-card.png' }],
  ],
  sitemap: { hostname: 'https://cxj-cloud-engine.codx-junior.ai' },
  themeConfig: {
    logo: '/logo.svg',
    siteTitle: 'codx-cloud-engine',
    nav: [
      { text: 'Guide', link: '/guide/getting-started' },
      { text: 'Architecture', link: '/architecture' },
      { text: 'Operations', link: '/operations' },
      { text: 'Apps', link: '/apps' },
      { text: 'API', link: '/api' },
      { text: 'Security', link: '/security' },
      { text: 'GitHub', link: GITHUB },
    ],
    sidebar: {
      '/': [
        {
          text: 'Introduction',
          items: [
            { text: 'Overview', link: '/' },
            { text: 'Getting started', link: '/guide/getting-started' },
          ],
        },
        {
          text: 'Reference',
          items: [
            { text: 'Architecture', link: '/architecture' },
            { text: 'Operations', link: '/operations' },
            { text: 'Apps', link: '/apps' },
            { text: 'API', link: '/api' },
            { text: 'Security', link: '/security' },
          ],
        },
        {
          text: 'Project',
          items: [{ text: 'License', link: '/license' }],
        },
      ],
    },
    socialLinks: [{ icon: 'github', link: GITHUB }],
    editLink: {
      pattern: `${GITHUB}/edit/main/docs/:path`,
      text: 'Edit this page on GitHub',
    },
    search: { provider: 'local' },
    footer: {
      message: 'Released under the AGPL-3.0-or-later license.',
      copyright: 'Copyright © 2026 codx-junior',
    },
  },
})
