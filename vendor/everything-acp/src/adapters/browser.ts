import type { Browser, BrowserContext, Page } from 'playwright';
import type { ManifestOf } from '../manifest.js';
import type { AdapterSession } from '../types.js';
import { AdapterError, abortable, delay, throwIfAborted } from '../types.js';

export function browserSession(config: ManifestOf<'browser'>): AdapterSession {
  let browser: Browser | undefined, context: BrowserContext | undefined, page: Page | undefined;
  let broken = false;
  async function close() {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    page = undefined; context = undefined; browser = undefined;
  }
  return {
    async run(turn) {
      if (broken) throw new AdapterError('session_lost', 'Browser session was interrupted; create a new ACP session.');
      const abort = () => {
        broken = true;
        void (async () => {
          if (config.stopSelector && page) await page.locator(config.stopSelector).click({ timeout: 1000 }).catch(() => {});
          await close();
        })();
      };
      turn.signal.addEventListener('abort', abort, { once: true });
      try {
        throwIfAborted(turn.signal);
        if (!page) {
          const { chromium } = await import('playwright');
          await abortable(chromium.launch({ headless: config.headless, timeout: Math.min(config.timeoutMs, 30_000),
            ...(config.channel !== 'chromium' ? { channel: config.channel } : {}) }).then(value => {
            browser = value;
            if (turn.signal.aborted) void value.close();
          }), turn.signal);
          throwIfAborted(turn.signal);
          context = await browser!.newContext(config.storageStatePath ? { storageState: config.storageStatePath } : {});
          page = await context.newPage();
          page.setDefaultTimeout(Math.min(15_000, config.timeoutMs));
          await page.goto(config.url, { waitUntil: 'domcontentloaded' });
          if (config.newSessionSelector) await page.locator(config.newSessionSelector).click();
        }
        const active = page;
        const replies = active.locator(config.responseSelector);
        const beforeCount = await replies.count();
        const before = beforeCount ? await replies.last().innerText() : '';
        await active.locator(config.inputSelector).fill(turn.text);
        if (config.submitSelector) await active.locator(config.submitSelector).click();
        else await active.locator(config.inputSelector).press('Enter');
        while (true) {
          throwIfAborted(turn.signal);
          const count = await replies.count();
          const text = count ? await replies.last().innerText() : '';
          const changed = count > beforeCount || (text !== before && Boolean(text.trim()));
          if (changed && await active.locator(config.doneSelector).isVisible()) {
            if (!text.trim()) throw new AdapterError('empty_output', 'Browser completed without response text.');
            await turn.emit(text);
            return 'end_turn';
          }
          await delay(100, turn.signal);
        }
      } catch (error) { broken = true; await close(); throw error; }
      finally { turn.signal.removeEventListener('abort', abort); }
    },
    close,
  };
}
