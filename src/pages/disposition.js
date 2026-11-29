import React from 'react';
import Layout from '@theme/Layout';
import BrowserOnly from '@docusaurus/BrowserOnly';

export default function DispositionRoute() {
  return (
    <Layout title="處置股" description="處置股追蹤、策略篩選、交易引導與模擬交易">
      <BrowserOnly fallback={<div>載入處置股中...</div>}>
        {() => {
          const DispositionPage = require('../components/DispositionPage.jsx').default;
          return <DispositionPage />;
        }}
      </BrowserOnly>
    </Layout>
  );
}
