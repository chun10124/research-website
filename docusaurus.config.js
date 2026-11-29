// @ts-check
// 載入 .env，讓 REACT_APP_* 在 build 時可被注入前端
import 'dotenv/config';

// `@type` JSDoc annotations allow editor autocompletion and type checking
// (when paired with `@ts-check`).
// There are various equivalent ways to declare your Docusaurus config.
// See: https://docusaurus.io/docs/api/docusaurus-config

import {themes as prismThemes} from 'prism-react-renderer';

// This runs in Node.js - Don't use client-side code here (browser APIs, JSX...)

/** @type {import('@docusaurus/types').Config} */
const config = {
  plugins: [
    // lightweight-charts 只有 ESM（exports 只給 import 條件），伺服器端建置會用 require 解析而失敗；
    // 圖表只在瀏覽器的 useEffect 裡動態載入，伺服器端直接換成空模組即可
    () => ({
      name: 'lightweight-charts-server-stub',
      configureWebpack: (_config, isServer) => (isServer ? { resolve: { alias: { 'lightweight-charts': false } } } : {}),
    }),
  ],
  title: 'TzuChun-Research',
  tagline: '研究網站',
  favicon: 'img/author.jpeg',

  // Future flags, see https://docusaurus.io/docs/api/docusaurus-config#future
  future: {
    v4: true, // Improve compatibility with the upcoming Docusaurus v4
  },

  // Set the production url of your site here
  url: 'https://chun10124.github.io',
  // 子路徑：站點在 /research-website/，Docusaurus 會以此作為資源前綴，避免相對路徑載到 index.html 導致 JSON parse 錯誤
  baseUrl: '/research-website/',

  // GitHub pages deployment config.
  // If you aren't using GitHub pages, you don't need these.
  organizationName: 'chun10124', // Usually your GitHub org/user name.
  projectName: 'research-website', // Usually your repo name.
  deploymentBranch: 'gh-pages',
  onBrokenLinks: 'throw',

  // Even if you don't use internationalization, you can use this field to set
  // useful metadata like html lang. For example, if your site is Chinese, you
  // may want to replace "en" with "zh-Hans".
  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  presets: [
    [
      'classic',
      /** @type {import('@docusaurus/preset-classic').Options} */
      ({
        docs: {
          sidebarPath: './sidebars.js',
          // Please change this to your repo.
          // Remove this to remove the "edit this page" links.
          editUrl:
            'https://github.com/facebook/docusaurus/tree/main/packages/create-docusaurus/templates/shared/',
        },
        blog: {
          showReadingTime: true,
          feedOptions: {
            type: ['rss', 'atom'],
            xslt: true,
          },
          // Please change this to your repo.
          // Remove this to remove the "edit this page" links.
          editUrl:
            'https://github.com/facebook/docusaurus/tree/main/packages/create-docusaurus/templates/shared/',
          // Useful options to enforce blogging best practices
          onInlineTags: 'warn',
          onInlineAuthors: 'warn',
          onUntruncatedBlogPosts: 'warn',
        },
        theme: {
          customCss: './src/css/custom.css',
        },
      }),
    ],
  ],

  themeConfig:
    /** @type {import('@docusaurus/preset-classic').ThemeConfig} */
    ({
      // Replace with your project's social card
      image: 'img/docusaurus-social-card.jpg',
      colorMode: {
        respectPrefersColorScheme: true,
      },
      navbar: {
        title: '首頁',
        logo: {
          alt: 'My Site Logo',
          src: 'img/IMG_8558.jpeg',
        },
        items: [
          {
            to: '/journal', // 指向您在 src/pages/journal.js 中創建的頁面
            label: '交易',
            position: 'left', // 放在左側
          },
          {
            to: '/performance',
            label: '績效',
            position: 'left',
          },
          {
            to: '/AnalysisPage', // 指向您在 src/pages/journal.js 中創建的頁面
            label: '追蹤表', // 導航欄上顯示的名稱
            position: 'left', // 放在左側
          },
          {
            to: '/subscriptions',
            label: '訂閱',
            position: 'left',
          },
          // 白板、心智圖、日曆暫時從導覽列隱藏（頁面保留，直接輸入網址仍可開）
          // {
          //   to: '/whiteboard', // 指向白板頁面
          //   label: '白板', // 導航欄上顯示的名稱
          //   position: 'left', // 放在左側
          // },
          // {
          //   to: '/mindmap', // 指向心智圖頁面
          //   label: '心智圖', // 導航欄上顯示的名稱
          //   position: 'left', // 放在左側
          // },
          // {
          //   to: '/calendar',
          //   label: '日曆',
          //   position: 'left',
          // },
          {
            to: '/IBDRsRankingPage',
            label: 'RS',
            position: 'left',
          },
          {
            to: '/futures-chips',
            label: '籌碼',
            position: 'left',
          },
          {
            to: '/disposition',
            label: '處置股',
            position: 'left',
          },
        ],
      },
      footer: {
        style: 'dark',
        links: [
          {
            title: 'Docs',
            items: [
              {
                label: 'Tutorial',
                to: '/docs/intro',
              },
            ],
          },
          {
            title: 'Community',
            items: [
              {
                label: 'Stack Overflow',
                href: 'https://stackoverflow.com/questions/tagged/docusaurus',
              },
              {
                label: 'Discord',
                href: 'https://discordapp.com/invite/docusaurus',
              },
              {
                label: 'X',
                href: 'https://x.com/docusaurus',
              },
            ],
          },
          {
            title: 'More',
            items: [
              {
                label: 'GitHub',
                href: 'https://github.com/facebook/docusaurus',
              },
            ],
          },
        ],
        copyright: `Copyright © ${new Date().getFullYear()} My Project, Inc. Built with Docusaurus.`,
      },
      prism: {
        theme: prismThemes.github,
        darkTheme: prismThemes.dracula,
      },
    }),
};

export default config;
