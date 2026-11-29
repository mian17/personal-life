import { RouteLayout, routeLayoutMetadata } from '@life/app-kit';

export const metadata = routeLayoutMetadata(
  '/manifest-meditation.json',
  'Meditation',
  '/icon-meditation.png',
);

export default function MeditationLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <RouteLayout app="meditation">{children}</RouteLayout>;
}
