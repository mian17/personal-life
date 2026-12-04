import '@life/ui/styles.css';
import { headers } from 'next/headers';
import { SCRIPT_NONCE_HEADER } from '@/lib/auth/csp-nonce';
import { TimeZoneSync } from './time-zone-sync';

export const metadata = {
  title: 'Personal Life',
  description: 'Personal notes API and UI',
  icons: { icon: '/icon.svg' },
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f4f4f1' },
    { media: '(prefers-color-scheme: dark)', color: '#16171a' },
  ],
};

/** Appearance plumbing, before first paint: the stored scheme lands on `html`. The screen's
    accent scope is not this script's job — each area layout declares its own scope, so the
    accent follows a client-side route change with no reload. The scope cannot live on `html`
    because tokens.css reaches its accents through a descendant selector. */
const applyStoredTheme = `try{var choice=localStorage.getItem('calm-theme');if(choice==='light'||choice==='dark'){document.documentElement.dataset.theme=choice}}catch(unavailableStorage){}`;

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // The nonce `proxy.ts` minted for this response. Its CSP header names the same
  // value, so this is the only inline script the browser will run; anything that
  // ever appears without the stamp is refused.
  const scriptNonce = (await headers()).get(SCRIPT_NONCE_HEADER) ?? undefined;

  return (
    <html lang="en" suppressHydrationWarning>
      <body suppressHydrationWarning>
        <script nonce={scriptNonce} dangerouslySetInnerHTML={{ __html: applyStoredTheme }} />
        <TimeZoneSync />
        {children}
      </body>
    </html>
  );
}
