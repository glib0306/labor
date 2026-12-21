import React from 'react';
import type { AppProps } from 'next/app';
import Head from 'next/head';
// Fonts ship with the app (no Google Fonts / CDN), so the UI renders offline.
import '@fontsource/roboto/400.css';
import '@fontsource/roboto/500.css';
import '@fontsource/roboto/700.css';
import { AuthProvider } from '../lib/auth';
import { ColorModeProvider } from '../lib/colorMode';

export default function App({ Component, pageProps }: AppProps) {
  return (
    <ColorModeProvider>
      <Head>
        <title>ILWMS</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
      </Head>
      <AuthProvider>
        <Component {...pageProps} />
      </AuthProvider>
    </ColorModeProvider>
  );
}
