import path from 'node:path';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { print } from './prompt.js';

/** Explicit user command only. Resolve the project-owned Playwright installation. */
export async function browserCheck(args: string[]): Promise<number> {
  const [address, selector, expected] = args;
  if (!address) throw new Error('Usage: orbit browser <local URL> [click selector] [expected text]');
  const url = new URL(address);
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Browser checks require a local development server.');
  }
  const local = createRequire(path.resolve('package.json'));
  let chromium;
  try { ({ chromium } = local('playwright')); }
  catch { throw new Error('Install Playwright in this project and install Chromium with npx playwright install chromium.'); }
  const dir = path.resolve('.orbit-local', 'browser', String(Date.now()));
  await fs.mkdir(dir, { recursive: true });
  const browser = await chromium.launch();
  let failed = false;
  try {
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' });
      await context.tracing.start({ screenshots: true, snapshots: true });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e: Error) => errors.push(e.message));
      page.on('console', (m: { type(): string; text(): string }) => { if (m.type() === 'error') errors.push(m.text()); });
      page.setDefaultTimeout(10_000);
      try {
        const response = await page.goto(url.href);
        if (!response?.ok()) errors.push('HTTP ' + response?.status());
        if (selector) await page.locator(selector).click();
        if (expected) await page.getByText(expected).first().waitFor({ state: 'visible' });
        if (await page.evaluate('document.documentElement.scrollWidth > innerWidth + 1')) errors.push('Horizontal overflow');
      } catch (e) { errors.push(String(e)); }
      finally {
        await page.screenshot({ path: path.join(dir, width + '.png'), fullPage: true });
        await context.tracing.stop({ path: path.join(dir, width + '.zip') });
        await context.close();
      }
      print(width + 'px ' + (errors.length ? errors.join('\n') : 'passed'));
      if (errors.length) failed = true;
    }
  } finally { await browser.close(); }
  print('Saved screenshots and traces in ' + dir);
  return failed ? 1 : 0;
}
