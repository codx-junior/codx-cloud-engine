import { defineConfig } from 'vitepress'

const GITHUB = 'https://github.com/codx-junior/codx-cloud-engine'
const SITE = 'https://cxj-cloud-engine.codx-junior.ai'
const OG_IMAGE = `${SITE}/social_card_2.jpeg`
const SITE_DESCRIPTION = 'A single-host KVM cloud with a Hetzner-compatible API and an operator console.'
const OG_IMAGE_ALT = 'codx-cloud-engine — the open-source orchestration engine for AI-driven dev workspaces'

function canonicalUrl(relativePath) {
  if (!relativePath || relativePath === '404.md') return null
  const clean = relativePath
    .replace(/(^|\/)index\.md$/, '$1')
    .replace(/\.md$/, '')
  return new URL(`/${clean.replace(/^\/+/, '')}`, SITE).href
}

export default defineConfig({
  lang: 'en-US',
  title: 'codx-cloud-engine',
  description: SITE_DESCRIPTION,
  appearance: 'dark',
  cleanUrls: true,
  srcExclude: ['README.md', 'deploy/**'],
  head: [
    ['link', { rel: 'icon', type: 'image/png', href: '/favicon.png' }],
    ['link', { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' }],
    ['meta', { name: 'theme-color', content: '#0e0e12' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'codx-cloud-engine' }],
    ['meta', { property: 'og:locale', content: 'en_US' }],
    ['meta', { property: 'og:image', content: OG_IMAGE }],
    ['meta', { property: 'og:image:type', content: 'image/jpeg' }],
    ['meta', { property: 'og:image:width', content: '2720' }],
    ['meta', { property: 'og:image:height', content: '1530' }],
    ['meta', { property: 'og:image:alt', content: OG_IMAGE_ALT }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:image', content: OG_IMAGE }],
    ['meta', { name: 'twitter:image:alt', content: OG_IMAGE_ALT }],
  ],
  sitemap: { hostname: SITE },
  transformHead({ pageData, title, description }) {
    const canonical = canonicalUrl(pageData.relativePath)
    if (!canonical) return []
    const pageDescription = pageData.description || description || SITE_DESCRIPTION
    const pageTitle = title || 'codx-cloud-engine'
    return [
      ['link', { rel: 'canonical', href: canonical }],
      ['meta', { property: 'og:url', content: canonical }],
      ['meta', { property: 'og:title', content: pageTitle }],
      ['meta', { property: 'og:description', content: pageDescription }],
      ['meta', { name: 'twitter:title', content: pageTitle }],
      ['meta', { name: 'twitter:description', content: pageDescription }],
    ]
  },
  themeConfig: {
    logo: '/logo.webp',
    siteTitle: 'codx-cloud-engine',
    nav: [
      { text: 'Guide', link: '/guide/getting-started' },
      { text: 'MCP', link: '/guide/mcp' },
      { text: 'Screenshots', link: '/screenshots' },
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
            { text: 'DeepSeek Harness (MCP)', link: '/guide/mcp' },
            { text: 'Screenshots', link: '/screenshots' },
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
