import type { BrowserBookmark } from '../domain/browserBookmark';
import { huntianBridge } from '../infrastructure/services/huntianBridge';

let cachedBookmarks: BrowserBookmark[] | undefined;

export function getCachedHostBrowserBookmarks(): BrowserBookmark[] | undefined {
  return cachedBookmarks?.map((item) => ({ ...item }));
}

export async function collectHostBrowserBookmarks(): Promise<BrowserBookmark[] | undefined> {
  const reader = huntianBridge.get()?.getHostBrowserBookmarks;
  if (!reader) return cachedBookmarks;
  const items = await reader();
  cachedBookmarks = items;
  return getCachedHostBrowserBookmarks();
}

export async function applyHostBrowserBookmarks(items: BrowserBookmark[]): Promise<void> {
  const writer = huntianBridge.get()?.applyHostBrowserBookmarks;
  if (!writer) return;
  await writer(items);
  cachedBookmarks = items;
}
