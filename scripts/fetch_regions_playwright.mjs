// Fetch upstream HTML using a real headless browser (Playwright) to bypass anti-bot/WAF.
// Adds resilient retries when anti-bot returns a lightweight placeholder page without data.
// Usage:
//   REGION_SOURCES_JSON='{"kyiv":"https://..."}' node scripts/fetch_regions_playwright.mjs           # all regions
//   node scripts/fetch_regions_playwright.mjs kyiv                                                   # only one region
//   REGION=kyiv node scripts/fetch_regions_playwright.mjs                                            # only one via env
//
// Env overrides:
//   MAX_FETCH_RETRY=3           # attempts per region (default 3)
//   MIN_HTML_BYTES=1500         # minimal acceptable HTML size (default 1500)
//   FETCH_BACKOFF_MS=2000       # base backoff in ms (default 2000)
//   LOCAL_SOCKS_PROXY=socks5://127.0.0.1:1080 # optional local unauthenticated SOCKS relay
//
// Notes:
// - Requires: Node.js 18+, Playwright (Chromium). In CI run: `npx playwright install --with-deps chromium`
// - Outputs: writes HTML to outputs/<region>.html

import fs from 'node:fs/promises';
import path from 'node:path';

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch (err) {
  console.error('[ERROR] Playwright is not installed. Install with: npx playwright install --with-deps chromium');
  process.exit(2);
}

const raw = process.env.REGION_SOURCES_JSON || '{}';
/** @type {Record<string,string>} */
let sources;
try {
  sources = JSON.parse(raw);
} catch (e) {
  console.error('[ERROR] REGION_SOURCES_JSON is not valid JSON');
  process.exit(1);
}

const onlyRegion = process.argv[2] || process.env.REGION || null;
const regions = onlyRegion ? [onlyRegion] : Object.keys(sources);

await fs.mkdir('outputs', { recursive: true });

const localSocksProxy = process.env.LOCAL_SOCKS_PROXY?.trim();
let proxy;
if (localSocksProxy) {
  let parsedProxy;
  try {
    parsedProxy = new URL(localSocksProxy);
  } catch {
    console.error('[ERROR] LOCAL_SOCKS_PROXY is not a valid URL');
    process.exit(1);
  }
  if (
    !['socks5:', 'socks5h:'].includes(parsedProxy.protocol)
    || !['127.0.0.1', 'localhost', '[::1]'].includes(parsedProxy.hostname)
    || parsedProxy.username
    || parsedProxy.password
    || !parsedProxy.port
  ) {
    console.error('[ERROR] LOCAL_SOCKS_PROXY must be an unauthenticated SOCKS5 URL on localhost');
    process.exit(1);
  }
  proxy = { server: localSocksProxy };
  console.log(`[INFO] (PW) Using local SOCKS relay at ${parsedProxy.host}`);
}

const browser = await chromium.launch({ headless: true, ...(proxy && { proxy }) });
const context = await browser.newContext({
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  locale: 'uk-UA',
  timezoneId: 'Europe/Kyiv',
});

const MAX_RETRY = Number(process.env.MAX_FETCH_RETRY || 3);
const MIN_BYTES = Number(process.env.MIN_HTML_BYTES || 1500);
const BACKOFF_MS = Number(process.env.FETCH_BACKOFF_MS || 2000);

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function hasMaintenanceNotice(text) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  return /ми\s+проводимо\s+технічні\s+роботи.{0,120}деякі\s+сервіси\s+тимчасово\s+недоступні/i.test(normalized);
}

function isSuspectHtml(html) {
  if (!html) return true;
  const len = html.length;
  // Heuristic: anti-bot pages are very small and do not contain the expected markers
  const hasMarkers = html.includes('DisconSchedule.fact') && html.includes('DisconSchedule.preset');
  return len < MIN_BYTES || !hasMarkers;
}

async function fetchWithRetry(ctx, url, region) {
  let lastHtml = '';
  let lastReason = 'No response received';
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    const page = await ctx.newPage();
    try {
      if (attempt > 1) {
        console.log(`[INFO] (PW RETRY) Attempt ${attempt}/${MAX_RETRY} region='${region}' url=${url}`);
      } else {
        console.log(`[INFO] (PW) Fetching region='${region}' url=${url}`);
      }
      const response = await page.goto(url, { waitUntil: 'networkidle', timeout: 120_000 });
      const status = response?.status();
      if (status && (status < 200 || status >= 400)) {
        lastReason = `HTTP ${status}`;
        console.warn(`[WARN] (PW) ${lastReason} for region='${region}' on attempt ${attempt}/${MAX_RETRY}`);
        if (attempt < MAX_RETRY) {
          const jitter = Math.floor(Math.random() * 400);
          await sleep(BACKOFF_MS * attempt + jitter);
        }
        continue;
      }
      // Small extra wait to let client-side scripts settle if any
      await page.waitForTimeout(500);
      const pageText = await page.locator('body').innerText();
      const html = await page.content();
      lastHtml = html;
      const suspect = isSuspectHtml(html);
      const bytes = html.length;
      if (!suspect) {
        if (hasMaintenanceNotice(pageText)) {
          console.warn(`[WARN] (PW) Maintenance notice is present but schedule data is available for region='${region}'`);
        }
        return { ok: true, html, bytes, attempt };
      }
      if (hasMaintenanceNotice(pageText)) {
        lastReason = 'Maintenance notice is present without schedule data';
        console.warn(`[WARN] (PW) ${lastReason} for region='${region}' on attempt ${attempt}/${MAX_RETRY}`);
        if (attempt < MAX_RETRY) {
          const jitter = Math.floor(Math.random() * 400);
          await sleep(BACKOFF_MS * attempt + jitter);
        }
        continue;
      }
      // Log reason and backoff before next try (unless last)
      const reason = `${bytes} bytes${bytes < MIN_BYTES ? ' < MIN_HTML_BYTES' : ''}${html.includes('DisconSchedule.fact') ? '' : ', missing DisconSchedule.fact'}${html.includes('DisconSchedule.preset') ? '' : ', missing DisconSchedule.preset'}`;
      lastReason = reason;
      console.warn(`[WARN] (PW) Suspect HTML for region='${region}' on attempt ${attempt}/${MAX_RETRY}: ${reason}`);
      if (attempt < MAX_RETRY) {
        const jitter = Math.floor(Math.random() * 400);
        await sleep(BACKOFF_MS * attempt + jitter);
      }
    } catch (e) {
      lastReason = e?.message || String(e);
      console.warn(`[WARN] (PW) Error attempt ${attempt}/${MAX_RETRY} region='${region}': ${lastReason}`);
      if (attempt < MAX_RETRY) {
        const jitter = Math.floor(Math.random() * 400);
        await sleep(BACKOFF_MS * attempt + jitter);
      }
    } finally {
      await page.close();
    }
  }
  return { ok: false, html: lastHtml, bytes: (lastHtml || '').length, attempt: MAX_RETRY, reason: lastReason };
}

let attemptedRegions = 0;
let successfulRegions = 0;
for (const r of regions) {
  const url = sources[r];
  if (!url) {
    console.warn(`[WARN] No URL configured for region '${r}' — skipping`);
    continue;
  }
  const outFile = path.join('outputs', `${r}.html`);
  // Prevent a previous local fetch from being parsed if this fetch yields no valid data.
  await fs.rm(outFile, { force: true });
  attemptedRegions++;
  const res = await fetchWithRetry(context, url, r);
  if (res.ok) {
    await fs.writeFile(outFile, res.html);
    successfulRegions++;
    console.log(`[OK] (PW) Saved ${outFile} (${res.bytes} bytes)`);
  } else {
    console.warn(`[WARN] (PW) Skipped region='${r}' after ${res.attempt} attempts: ${res.reason}`);
  }
}

await browser.close();
if (localSocksProxy && attemptedRegions > 0 && successfulRegions === 0) {
  console.error('[ERROR] No regions could be fetched through the SOCKS relay');
  process.exitCode = 1;
}
