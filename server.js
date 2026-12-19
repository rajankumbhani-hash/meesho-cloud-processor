const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const AdmZip = require('adm-zip');
const { chromium } = require('playwright');

const app = express();
const PORT = process.env.PORT || 3000;

const UPLOAD_DIR = path.join(__dirname, 'uploads');
const SESSION_FILE = path.join(__dirname, 'sessions', 'meesho-auth.json');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 100 * 1024 * 1024 }
});

const ISSUE_LABELS = {
  wrong_return: 'I have received wrong return',
  damaged_return: 'I have received damaged return',
  not_received: 'I have not received my Return/RTO shipment',
  missing_items: 'Item/s are missing in my return',
  wrong_barcode_rto: 'I have received a wrong barcoded package in RTO'
};

const logs = [];
function addLog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  logs.push(line);
  if (logs.length > 100) logs.shift();
}

function guessMediaType(name) {
  const lower = name.toLowerCase();
  if (/\.(mp4|mov|avi|mkv|webm)$/.test(lower)) return 'video';
  if (/\.(jpe?g|png|webp|gif)$/.test(lower)) return 'image';
  return 'other';
}

function extractZipToTemp(zipPath) {
  const extracted = [];
  const outDir = path.join(UPLOAD_DIR, 'zip_' + Date.now());
  fs.mkdirSync(outDir, { recursive: true });

  const zip = new AdmZip(zipPath);
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    const baseName = path.basename(entry.entryName);
    if (baseName.startsWith('.') || entry.entryName.includes('__MACOSX')) continue;
    if (guessMediaType(baseName) === 'other') continue;

    const targetPath = path.join(outDir, baseName);
    fs.writeFileSync(targetPath, entry.getData());
    extracted.push({ path: targetPath, originalname: baseName, type: guessMediaType(baseName) });
  }
  return extracted;
}

function mapClaimFiles(fileList, isRow5) {
  const mapped = { barcode: null, product: null, waybill: null, video: null };
  const unassignedImages = [];

  for (const f of fileList) {
    const name = f.originalname.toLowerCase();
    if (f.type === 'video' || /\.(mp4|mov|avi|mkv|webm)$/.test(name)) {
      mapped.video = f.path;
    } else if (/(waybill|reverse|bill|awb|label|rto|slip)/.test(name)) {
      mapped.waybill = f.path;
    } else if (!isRow5 && /(barcode|bar_|qr|code|scan)/.test(name)) {
      mapped.barcode = f.path;
    } else if (/(product|item|wrong|received|prod|photo)/.test(name)) {
      mapped.product = f.path;
    } else {
      unassignedImages.push(f.path);
    }
  }

  for (const imgPath of unassignedImages) {
    if (!mapped.product) mapped.product = imgPath;
    else if (!mapped.waybill) mapped.waybill = imgPath;
    else if (!isRow5 && !mapped.barcode) mapped.barcode = imgPath;
  }

  return mapped;
}

async function clickByText(page, text, exact = false) {
  const target = text.toLowerCase().trim();
  return page.evaluate(({ target, exact }) => {
    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const els = Array.from(document.querySelectorAll('a, button, div, span, p, li, [role="tab"]'));
    for (const el of els) {
      if (el.children.length === 0 && isVisible(el)) {
        const t = (el.textContent || '').trim().toLowerCase();
        if (exact ? t === target : t.includes(target)) {
          el.scrollIntoView({ block: 'center' });
          el.click();
          return true;
        }
      }
    }
    return false;
  }, { target, exact });
}

async function clickViewAllReturns(page) {
  return page.evaluate(() => {
    const allEls = Array.from(document.querySelectorAll('h1, h2, h3, h4, div, span, p, a'));
    const heading = allEls.find(el =>
      el.children.length === 0 &&
      (el.textContent || '').trim().toLowerCase().includes('returns/rto & exchange')
    );
    if (!heading) return false;
    let card = heading;
    for (let depth = 0; depth < 6; depth++) {
      card = card.parentElement;
      if (!card || card === document.body) break;
      const viewAll = Array.from(card.querySelectorAll('a, button, div, span, p')).find(el =>
        el.children.length === 0 &&
        (el.textContent || '').trim().toLowerCase() === 'view all'
      );
      if (viewAll) {
        viewAll.click();
        return true;
      }
    }
    return false;
  });
}

async function lookupSubOrderFromAwb(page, awb) {
  const searchUrl = 'https://supplier.meesho.com/panel/v3/new/fulfillment/hkzeu/returns/search-returns?q=' + encodeURIComponent(awb);
  addLog(`Searching Returns for AWB: ${awb}`);
  await page.goto(searchUrl, { waitUntil: 'networkidle', timeout: 45000 });
  await page.waitForTimeout(3000);

  const subOrder = await page.evaluate(() => {
    const cells = Array.from(document.querySelectorAll('td, [role="cell"], div'));
    for (const el of cells) {
      if (el.children.length > 1) continue;
      const compact = (el.innerText || el.textContent || '').replace(/\s+/g, '');
      const m = compact.match(/^(\d{15,20}_\d{1,3})$/);
      if (m) return m[1];
    }
    const bodyCompact = (document.body.innerText || '').replace(/\s*_\s*/g, '_').replace(/(\d)\s+(\d)/g, '$1$2');
    const m2 = bodyCompact.match(/\b(\d{15,20}_\d{1,3})\b/);
    return m2 ? m2[1] : '';
  });

  addLog(subOrder ? `Found Sub Order ID: ${subOrder}` : 'Sub Order ID not found on Returns page');
  return subOrder;
}

async function runClaimAutomation({ issueMode, subOrder, awb, description, autoSubmit, mappedFiles }) {
  const issueText = ISSUE_LABELS[issueMode] || ISSUE_LABELS.wrong_return;
  if (!fs.existsSync(SESSION_FILE)) {
    throw new Error('Meesho session not saved yet! First save your cookies in the "Meesho Session Setup" section.');
  }

  addLog(`Launching headless Chromium for: ${issueText}`);
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });

  try {
    const context = await browser.newContext({ storageState: SESSION_FILE });
    const page = await context.newPage();

    if (!subOrder && awb) {
      subOrder = await lookupSubOrderFromAwb(page, awb);
    }

    addLog('Opening Meesho Supplier Support...');
    await page.goto('https://supplier.meesho.com/panel/v3/new/experience/xqpns/support/1/1/create', {
      waitUntil: 'domcontentloaded',
      timeout: 45000
    });
    await page.waitForTimeout(3000);

    // Ensure we reach the form via Help -> View All -> Issue -> Raise a Ticket
    for (let attempt = 0; attempt < 5; attempt++) {
      const formReady = await page.locator('input[placeholder*="Sub Order" i]').count();
      if (formReady > 0) break;

      await clickByText(page, 'Help', true);
      await page.waitForTimeout(1000);

      if (await clickByText(page, 'Raise a Ticket', false)) {
        await page.waitForTimeout(1500);
        continue;
      }
      if (await clickByText(page, issueText, false)) {
        await page.waitForTimeout(1500);
        await clickByText(page, 'Raise a Ticket', false);
        await page.waitForTimeout(1500);
        continue;
      }
      if (await clickViewAllReturns(page)) {
        await page.waitForTimeout(1500);
        await clickByText(page, issueText, false);
        await page.waitForTimeout(1500);
        await clickByText(page, 'Raise a Ticket', false);
        await page.waitForTimeout(1500);
      }
    }

    if (subOrder) {
      addLog(`Filling Sub Order: ${subOrder}`);
      await page.locator('input[placeholder*="Sub Order" i]').first().fill(subOrder);
      await page.waitForTimeout(1000);
    }

    if (awb) {
      addLog(`Filling AWB: ${awb}`);
      await page.locator('input[placeholder*="AWB" i]').first().fill(awb);
      await page.waitForTimeout(1000);
    }

    // Select State of the packet -> Intact
    const stateBtn = page.locator('button[aria-haspopup="listbox"]').first();
    if (await stateBtn.count()) {
      await stateBtn.click();
      await page.waitForTimeout(500);
      const intactOpt = page.locator('[role="option"]', { hasText: /^Intact$/i }).first();
      if (await intactOpt.count()) {
        await intactOpt.click();
        addLog('Selected State of the packet: Intact');
      }
      await page.waitForTimeout(600);
    }

    const packetInput = page.locator('input[placeholder*="Packet" i]').first();
    if (await packetInput.count()) {
      await packetInput.fill('NA');
    }

    if (description) {
      const descInput = page.locator('textarea').first();
      if (await descInput.count()) {
        await descInput.fill(description);
      }
    }

    // Attach files
    const fileInputs = page.locator('input[type="file"]');
    const count = await fileInputs.count();
    addLog(`Found ${count} file inputs on ticket form`);

    const orderedFiles = issueMode === 'wrong_barcode_rto'
      ? [mappedFiles.product, mappedFiles.waybill, mappedFiles.video]
      : [mappedFiles.barcode, mappedFiles.product, mappedFiles.waybill, mappedFiles.video];

    for (let i = 0; i < orderedFiles.length && i < count; i++) {
      if (orderedFiles[i]) {
        await fileInputs.nth(i).setInputFiles(orderedFiles[i]);
        addLog(`Attached file #${i + 1}: ${path.basename(orderedFiles[i])}`);
        await page.waitForTimeout(700);
      }
    }

    if (autoSubmit && description && description.trim().length > 0) {
      const submitBtn = page.locator('button', { hasText: /^Submit$/i }).first();
      if (await submitBtn.count() && await submitBtn.isEnabled()) {
        await submitBtn.click();
        addLog('Clicked Submit!');
      } else {
        addLog('Submit button not enabled yet — skipped auto-submit.');
      }
    } else {
      addLog('Paused before Submit (Auto-Submit OFF or Description blank).');
    }

    await page.waitForTimeout(2000);
    return { ok: true, subOrder, awb };
  } finally {
    await browser.close();
  }
}

app.get('/api/status', (req, res) => {
  res.json({
    sessionSaved: fs.existsSync(SESSION_FILE),
    logs: logs.slice(-25)
  });
});

app.post('/api/save-session', (req, res) => {
  try {
    const raw = req.body.storageState;
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || (!parsed.cookies && !parsed.origins)) {
      return res.status(400).json({ ok: false, error: 'Invalid storageState JSON. Must include cookies.' });
    }

    // Auto-fix Cookie-Editor sameSite values for Playwright
    if (Array.isArray(parsed.cookies)) {
      parsed.cookies = parsed.cookies.map((c) => {
        const s = String(c.sameSite || '').toLowerCase();
        let sameSite = 'Lax';
        if (s === 'strict') sameSite = 'Strict';
        else if (s === 'none' || s === 'no_restriction') sameSite = 'None';
        else if (s === 'lax') sameSite = 'Lax';
        return { ...c, sameSite };
      });
    }

    fs.writeFileSync(SESSION_FILE, JSON.stringify(parsed, null, 2));
    addLog('Meesho session cookies saved successfully.');
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/submit-claim', upload.array('files', 10), async (req, res) => {
  try {
    const { issueMode = 'wrong_return', subOrder = '', awb = '', description = '', autoSubmit = 'false' } = req.body;
    const isRow5 = issueMode === 'wrong_barcode_rto';

    const expandedFiles = [];
    for (const f of req.files || []) {
      const lower = f.originalname.toLowerCase();
      if (lower.endsWith('.zip')) {
        addLog(`Extracting uploaded ZIP: ${f.originalname}`);
        expandedFiles.push(...extractZipToTemp(f.path));
      } else {
        expandedFiles.push({ path: f.path, originalname: f.originalname, type: guessMediaType(lower) });
      }
    }

    const mappedFiles = mapClaimFiles(expandedFiles, isRow5);
    addLog(`Mapped files -> barcode:${!!mappedFiles.barcode} product:${!!mappedFiles.product} waybill:${!!mappedFiles.waybill} video:${!!mappedFiles.video}`);

    const result = await runClaimAutomation({
      issueMode,
      subOrder: subOrder.trim(),
      awb: awb.trim(),
      description: description.trim(),
      autoSubmit: autoSubmit === 'true' || autoSubmit === true,
      mappedFiles
    });

    res.json({ ok: true, result, logs: logs.slice(-20) });
  } catch (err) {
    addLog(`ERROR: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message, logs: logs.slice(-20) });
  }
});

app.listen(PORT, () => {
  addLog(`Meesho Cloud Processor running on port ${PORT}`);
});
