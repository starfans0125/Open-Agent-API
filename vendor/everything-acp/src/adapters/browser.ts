import type { Browser, BrowserContext, Page } from 'playwright';
import type { ManifestOf } from '../manifest.js';
import type { AdapterSession } from '../types.js';
import { AdapterError, abortable, delay, throwIfAborted } from '../types.js';
import { completedSample } from './ui-observation.js';

export function browserSession(config: ManifestOf<'browser'>): AdapterSession {
  let browser: Browser | undefined, context: BrowserContext | undefined, page: Page | undefined;
  let broken = false;
  let closing: Promise<void> | undefined;
  function close(stop = false): Promise<void> {
    broken = true;
    return closing ??= (async () => {
      if (stop && config.stopSelector && page) await page.locator(config.stopSelector).click({ timeout: 1000 }).catch(() => {});
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
      page = undefined; context = undefined; browser = undefined;
    })();
  }
  return {
    async run(turn) {
      if (broken) throw new AdapterError('session_lost', 'Browser session was interrupted; create a new ACP session.');
      let awaitingReply = false;
      const abort = () => { void close(awaitingReply); };
      turn.signal.addEventListener('abort', abort, { once: true });
      try {
        throwIfAborted(turn.signal);
        if (!page) {
          const { chromium } = await import('playwright');
          throwIfAborted(turn.signal);
          await abortable(chromium.launch({ headless: config.headless, timeout: Math.min(config.timeoutMs, 30_000),
            ...(config.channel !== 'chromium' ? { channel: config.channel } : {}) }).then(value => {
            if (broken || turn.signal.aborted) return value.close().catch(() => {});
            browser = value;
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
        const observe = () => replies.evaluateAll(nodes => {
          const last = nodes.at(-1);
          if (last && !(last instanceof HTMLElement)) throw new Error('Browser response selector must identify HTML elements.');
          return { count: nodes.length, text: last?.innerText ?? '' };
        });
        const done = active.locator(config.doneSelector);
        const before = await observe();
        await active.locator(config.inputSelector).fill(turn.text);
        throwIfAborted(turn.signal);
        if (config.submitSelector) await active.locator(config.submitSelector).click();
        else await active.locator(config.inputSelector).press('Enter');
        awaitingReply = true;
        while (true) {
          throwIfAborted(turn.signal);
          const text = await completedSample(() => done.isVisible(), async () => {
            const next = await observe();
            return next.count > before.count || (next.text !== before.text && next.text.trim()) ? next.text : undefined;
          });
          if (text !== undefined) {
            awaitingReply = false;
            throwIfAborted(turn.signal);
            if (!text.trim()) throw new AdapterError('empty_output', 'Browser completed without response text.');
            await turn.emit(text); throwIfAborted(turn.signal);
            return 'end_turn';
          }
          await delay(100, turn.signal);
        }
      } catch (error) { await close(); throwIfAborted(turn.signal); throw error; }
      finally { turn.signal.removeEventListener('abort', abort); }
    },
    close,
  };
}
