import type { CloudStatus, CloudTarget } from '@mornihosting/shared';
import { api } from '@/lib/api';

/** Which clouds are connected (admins only). Small on purpose: the backups tab loads it too. */
export const cloudQuery = {
  queryKey: ['cloud'],
  queryFn: () => api<CloudStatus>('/api/cloud'),
} as const;

/** Colour of each cloud's tile (its own colour, no logo). */
export const CLOUD_TILES: Readonly<Record<CloudTarget, string>> = {
  onedrive: 'bg-[#0078d4] text-white',
  icloud: 'bg-gradient-to-br from-[#3ea4f5] to-[#9bd0fb] text-white',
};
