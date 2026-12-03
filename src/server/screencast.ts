import type { Page } from 'playwright';

/**
 * Streams the page as JPEG frames over the Chrome DevTools Protocol. Each frame is acknowledged so
 * Chromium keeps sending; frames only arrive when the page repaints. Returns a stop function.
 */
export async function startScreencast(page: Page, onFrame: (jpegBase64: string) => void): Promise<() => Promise<void>> {
  const cdp = await page.context().newCDPSession(page);
  cdp.on('Page.screencastFrame', (f: { data: string; sessionId: number }) => {
    onFrame(f.data);
    cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 800, everyNthFrame: 2 });
  let stopped = false;
  return async () => {
    if (stopped) return;
    stopped = true;
    await cdp.send('Page.stopScreencast').catch(() => {});
    await cdp.detach().catch(() => {});
  };
}
