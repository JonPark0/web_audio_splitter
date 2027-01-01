import { test, expect } from '../support/fixtures.mjs';

// Installing as an app: manifest, icons, the Install button, and the service
// worker (blocked for every other spec, see playwright.config.mjs).

test.use({ serviceWorkers: 'allow' });

const PNG = [0x89, 0x50, 0x4e, 0x47];

test('the manifest is installable and its icons are the sizes it says', async ({ page }) => {
  await page.goto('/');
  const manifestUrl = await page.locator('link[rel=manifest]').evaluate((l) => l.href);
  const manifest = await (await page.request.get(manifestUrl)).json();
  expect(manifest).toMatchObject({ name: 'Audio Splitter', start_url: '/', display: 'standalone' });
  expect(manifest.icons.map((i) => i.purpose)).toContain('maskable');

  const touchIcon = await page.locator('link[rel=apple-touch-icon]').evaluate((l) => l.href);
  const icons = [...manifest.icons.map((i) => [i.src, parseInt(i.sizes, 10)]), [touchIcon, 180]];
  for (const [src, size] of icons) {
    const body = await (await page.request.get(src)).body();
    expect([...body.subarray(0, 4)], src).toEqual(PNG);
    expect([body.readUInt32BE(16), body.readUInt32BE(20)], src).toEqual([size, size]);
  }
});

test('Install shows while the browser offers it and opens its prompt once', async ({ page }) => {
  await page.goto('/');
  const install = page.getByRole('banner').getByRole('button', { name: 'Install' });
  await expect(page.getByRole('navigation', { name: 'Sections' })).toBeVisible();
  await expect(install).toHaveCount(0);
  await page.evaluate(() => {
    window.prompts = 0;
    const e = new Event('beforeinstallprompt', { cancelable: true });
    e.prompt = async () => { window.prompts += 1; };
    window.dispatchEvent(e);
  });
  if (page.viewportSize().width < 640) {
    await expect(install).toBeHidden(); // the browser's own install UI covers phones
    return;
  }
  await install.click();
  expect(await page.evaluate(() => window.prompts)).toBe(1);
  await expect(install).toHaveCount(0);
});

test('with the server gone the app still opens, every section included; /api is never cached', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Playwright routes service worker requests in Chromium only');
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  const cached = await page.evaluate(async () => {
    const urls = [];
    for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) urls.push(new URL(r.url).pathname);
    return urls;
  });
  expect(cached).toContain('/index.html');
  expect(cached.filter((u) => u.startsWith('/api'))).toEqual([]);

  // Not visited yet, so only the service worker can have these chunks.
  await context.setOffline(true);
  await page.goto('/#/library');
  await page.reload();
  await expect(page).toHaveTitle(/^Library/);
  await expect(page.getByRole('main').getByRole('heading', { name: /^Library/ }).first()).toBeAttached();
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Arrange', exact: true }).click();
  await expect(page).toHaveTitle(/^Arrange/);
  await expect(page.getByText('This screen ran into a problem.')).toHaveCount(0);

  // A navigation under /api must not be answered with the app's page.
  const other = await context.newPage();
  await expect(other.goto('/api/tasks')).rejects.toThrow();
});
