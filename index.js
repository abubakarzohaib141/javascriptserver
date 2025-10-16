import express from 'express';
import puppeteer from 'puppeteer';

const app = express();
app.use(express.json({ limit: '10mb' }));

// --- tiny sleep helper to replace page.waitForTimeout ---
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- basic health routes so the browser shows something ---
app.get('/', (_req, res) => {
  res.type('html').send(`
    <html>
      <head><title>DLS Puppeteer Server</title></head>
      <body style="font-family:system-ui;padding:24px">
        <h1>✅ DLS Puppeteer Server</h1>
        <p>Service is live. Use <code>POST /submit-dls</code> to submit fields.</p>
        <pre>
POST /submit-dls
Content-Type: application/json
{
  "fields": {
    "governorate": "محافظة العاصمة",
    "directorate": "اراضي عمان",
    "village": "خلدا",
    "basin": "وادي صقرة",
    "sector": "جدول الأحياء (0)",
    "parcel": "00042"
  },
  "chatId": 12345
}
        </pre>
        <p>Health: <a href="/health">/health</a></p>
      </body>
    </html>
  `);
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'dls-puppeteer-server', time: new Date().toISOString() });
});

// --- helper: try selecting value in native <select> ---
async function selectInDropdown(page, selector, value, waitMs = 1200) {
  if (!value) return false;
  try {
    const ok = await page.evaluate((sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      el.value = val;
      const ev = new Event('change', { bubbles: true });
      el.dispatchEvent(ev);
      return true;
    }, selector, value);
    await sleep(waitMs);
    return ok;
  } catch {
    return false;
  }
}

// --- helper: best-effort click on any of these selectors ---
async function clickFirst(page, selectors = [], postWait = 800) {
  for (const sel of selectors) {
    try {
      await page.$eval(sel, el => el instanceof HTMLElement);
      await page.click(sel);
      await sleep(postWait);
      return true;
    } catch {}
  }
  return false;
}

// --- main API used by n8n ---
app.post('/submit-dls', async (req, res) => {
  let browser;
  try {
    const { fields, chatId } = req.body || {};
    if (!fields) return res.status(400).json({ success: false, error: 'Missing fields in body' });

    // Prefer the Chrome installed by `npx puppeteer browsers install chrome`
    const executablePath = await puppeteer.executablePath();

    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--window-size=1920,1080',
      ],
    });

    const page = await browser.newPage();
    page.setDefaultTimeout(90000);

    // Go to DLS
    await page.goto('https://maps.dls.gov.jo/dlsweb/', {
      waitUntil: 'networkidle2',
      timeout: 60000,
    });

    // Give the app a beat to settle
    await sleep(2000);

    // Try clicking any visible "search" CTA (site can change)
    await clickFirst(page, [
      'button:has-text("بحث")',
      '.search-btn',
      '#search-btn',
      'button[type="submit"]',
    ], 1200);

    // Fill selects (best-effort)
    await selectInDropdown(page, '#form-gov-select',         fields.governorate, 1200);
    await selectInDropdown(page, '#form-directorate-select', fields.directorate, 1200);
    await selectInDropdown(page, '#form-village-select',     fields.village, 1200);
    await selectInDropdown(page, '#form-hode-select',        fields.basin, 1200);
    await selectInDropdown(page, '#form-sector-select',      fields.sector, 1200);
    await selectInDropdown(page, '#form-parcel-select',      fields.parcel, 1200);

    // Submit
    await clickFirst(page, [
      'button[type="submit"]',
      'input[type="submit"]',
      'button.btn-submit',
      '#submit-btn',
      'button:has-text("بحث")',
    ], 1500);

    // Wait for any map UI to be present (but don’t hard crash if not)
    try {
      await page.waitForSelector('.map, #map, canvas, .leaflet-container, .ol-viewport', { timeout: 10000 });
    } catch {}

    const currentUrl = page.url();

    // Try to derive coords from URL / DOM / map object
    const locationData = await page.evaluate(() => {
      const urlParams = new URLSearchParams(window.location.search);
      let lat = urlParams.get('lat') || urlParams.get('latitude') || urlParams.get('y');
      let lng = urlParams.get('lng') || urlParams.get('longitude') || urlParams.get('x');

      const el = document.querySelector('[data-lat],[data-lng],[data-latitude],[data-longitude]');
      if (el) {
        lat = lat || el.getAttribute('data-lat') || el.getAttribute('data-latitude');
        lng = lng || el.getAttribute('data-lng') || el.getAttribute('data-longitude');
      }

      if (window.map && typeof window.map.getCenter === 'function') {
        const c = window.map.getCenter();
        lat = lat || c?.lat;
        lng = lng || c?.lng;
      }
      return { latitude: lat || null, longitude: lng || null, url: window.location.href, found: Boolean(lat && lng) };
    });

    const screenshot_base64 = (await page.screenshot({ type: 'jpeg', quality: 80 })).toString('base64');

    return res.json({
      success: true,
      chatId: chatId ?? null,
      location: {
        latitude: locationData.latitude,
        longitude: locationData.longitude,
        mapUrl: locationData.url || currentUrl,
        found: locationData.found,
      },
      screenshot_base64,
      fields,
    });
  } catch (err) {
    console.error('[submit-dls] error:', err);
    return res.status(500).json({ success: false, error: String(err?.message || err) });
  } finally {
    try { await browser?.close(); } catch {}
  }
});

// --- 404 JSON for unknown routes (nice for APIs) ---
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found', method: req.method, path: req.path });
});

// --- start with auto-fallback port in dev ---
const DEFAULT_PORT = Number(process.env.PORT) || 3000;
function start(port) {
  const server = app.listen(port, () => {
    console.log(`✅ Server running on http://localhost:${port}`);
  });
  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.warn(`⚠️ Port ${port} in use, trying ${port + 1}...`);
      start(port + 1);
    } else {
      console.error(err);
    }
  });
}
start(DEFAULT_PORT);
