const express = require('express');
const cors = require('cors');
const { chromium } = require('playwright');

const app = express();
const PORT = process.env.PORT || 3000;

// ซ่อนหน้าต่างบอททำงาน (หากต้องการดูหน้าต่างบอทให้เปลี่ยนเป็น false)
const HEADLESS_MODE = true;

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const activeSessions = new Set();

function getArrowDownCount(rank) {
  const safeRank = Math.min(Math.max(Math.floor(Number(rank) || 1), 1), 20);
  return Math.max(safeRank - 1, 0);
}

async function closeBrowserSafely(browser, context, page, sessionRecord = null) {
  if (sessionRecord) {
    sessionRecord.closed = true;
    activeSessions.delete(sessionRecord);
  }
  try {
    if (page && !page.isClosed()) await page.close().catch(() => {});
  } catch (_) {}
  try {
    if (context) await context.close().catch(() => {});
  } catch (_) {}
  try {
    if (browser) await browser.close().catch(() => {});
  } catch (_) {}
}

app.post('/api/close-session', async (req, res) => {
  const sessions = Array.from(activeSessions);
  await Promise.all(
    sessions.map(rec => closeBrowserSafely(rec.browser, rec.context, rec.page, rec))
  );
  return res.json({ ok: true, closedCount: sessions.length });
});

app.post('/api/check-account', async (req, res) => {
  console.log('=== ข้อมูลที่ได้รับจากหน้าเว็บ ===', req.body);

  const { rank, bankIndex, bankCode, bankLabel, accountNumber, formattedAccount } = req.body || {};

  const rawRank = rank !== undefined
    ? Number(rank)
    : (bankIndex !== undefined ? Number(bankIndex) + 1 : 1);

  if (!accountNumber || Number.isNaN(rawRank) || rawRank < 1) {
    return res.json({
      ok: false,
      message: 'กรุณาเลือกธนาคารและกรอกเลขที่บัญชีให้ครบ'
    });
  }

  const targetRank = Math.min(Math.max(Math.floor(rawRank), 1), 20);
  const arrowDownCount = getArrowDownCount(targetRank);

  const sessionRecord = {
    browser: null,
    context: null,
    page: null,
    closed: false
  };
  activeSessions.add(sessionRecord);

  try {
    const browser = await chromium.launch({
      headless: HEADLESS_MODE,
      slowMo: HEADLESS_MODE ? 0 : 180,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox'
      ]
    });
    sessionRecord.browser = browser;

    if (sessionRecord.closed) {
      await closeBrowserSafely(browser, null, null, sessionRecord);
      return res.json({ ok: false, message: 'ยกเลิกรายการแล้ว' });
    }

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      locale: 'th-TH',
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    });
    sessionRecord.context = context;

    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const page = await context.newPage();
    sessionRecord.page = page;

    await page.goto('https://h25-thailand.games/register', {
      waitUntil: 'domcontentloaded',
      timeout: 30000
    });

    const allInputs = page.locator('input');
    await allInputs.first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(500);

    const bankInput = allInputs.first();
    await bankInput.click();
    await page.waitForTimeout(250);

    for (let i = 1; i <= arrowDownCount; i++) {
      await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(90);
    }

    await page.keyboard.press('Enter');
    await page.waitForTimeout(350);

    const accInputByPlaceholder = page.locator('input[placeholder*="บัญชี"]').first();
    const targetAccInput = (await accInputByPlaceholder.count().catch(() => 0)) > 0
      ? accInputByPlaceholder
      : allInputs.nth(1);

    await targetAccInput.click();
    await targetAccInput.fill('');
    await targetAccInput.fill(String(accountNumber));
    await page.waitForTimeout(300);

    await page.keyboard.press('Enter');
    await page.waitForTimeout(500);

    await page.evaluate(() => {
      const hasNextStep =
        document.body.innerText.includes('เบอร์โทร') ||
        document.body.innerText.includes('099-999-9999') ||
        document.body.innerText.includes('PIN');
      if (hasNextStep) return;

      const candidates = Array.from(document.querySelectorAll('button, [role="button"], a'));
      const target = candidates.find(el => {
        const txt = (el.innerText || '').trim();
        return txt === 'ถัดไป' || txt === '> ถัดไป' || txt.includes('ถัดไป');
      });
      if (target) target.click();
    });

    await page.waitForFunction(() => {
      const txt = document.body.innerText || '';
      const inputs = Array.from(document.querySelectorAll('input'));
      const filledNameInput = inputs.find(inp => {
        const ph = (inp.getAttribute('placeholder') || '').toLowerCase();
        const val = (inp.value || '').trim();
        return (ph.includes('ชื่อ') || ph.includes('บัญชี')) && val.length > 3 && !/^\d[\d-]+$/.test(val);
      });
      return (
        Boolean(filledNameInput) ||
        txt.includes('เบอร์โทร') ||
        txt.includes('099-999-9999') ||
        txt.includes('PIN') ||
        txt.includes('นาย ') ||
        txt.includes('นาง ') ||
        txt.includes('นางสาว ')
      );
    }, { timeout: 12000 }).catch(() => {});
    await page.waitForTimeout(1000);

    const extracted = await page.evaluate(({ expectedBank, rawAcc, fmtAcc, chosenRank }) => {
      const inputs = Array.from(document.querySelectorAll('input')).map(inp => ({
        placeholder: (inp.getAttribute('placeholder') || '').trim(),
        value: (inp.value || '').trim()
      }));

      const nameFromInput = inputs.find(item =>
        item.placeholder.includes('ชื่อ') && item.value.length > 0
      )?.value || '';

      const lines = (document.body.innerText || '')
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean);

      const ignoreWords = new Set([
        'Nothing found.',
        'สมัครสมาชิก',
        'สมัครง่ายๆเพียง 3 ขั้นตอน',
        'บัญชีธนาคาร',
        'ข้อมูลสมาชิก',
        'สำเร็จ',
        'เบอร์โทร',
        '+66',
        '099-999-9999',
        'รหัสเข้าสู่ระบบ PIN 6 หลัก',
        'กรอกรหัสผ่าน 6 หลัก',
        'ยืนยันรหัส PIN',
        'หาก เลขบัญชีและชื่อ ไม่ถูกต้องจะไม่สามารถถอนเงินได้',
        'OR',
        'Google',
        'Facebook',
        'Line',
        'Telegram',
        'มีชื่อเข้าใช้งานแล้ว เข้าสู่ระบบ',
        'ธนาคาร',
        'กรุณาเลือกธนาคาร',
        'เลขที่บัญชี',
        'ชื่อบัญชี',
        '> ถัดไป',
        'ถัดไป'
      ]);

      const cleanLines = lines.filter(line => {
        if (ignoreWords.has(line)) return false;
        if (/^KING\d+/i.test(line)) return false;
        if (/^[123]$/.test(line)) return false;
        return true;
      });

      let bankName = expectedBank || '';
      let accountName = nameFromInput;
      let accountNo = fmtAcc || rawAcc;

      const accIndex = cleanLines.findIndex(line => {
        const digitsOnly = line.replace(/\D/g, '');
        return (rawAcc && digitsOnly === rawAcc) || (fmtAcc && line.includes(fmtAcc));
      });

      if (!accountName && accIndex !== -1) {
        accountNo = cleanLines[accIndex];
        if (accIndex >= 1) accountName = cleanLines[accIndex - 1];
        if (accIndex >= 2) bankName = cleanLines[accIndex - 2];
      }

      if (!accountName) {
        const nameCandidate = cleanLines.find(line =>
          /^(นาย|นาง|นางสาว|น\.ส\.|MR\.|MRS\.|MS\.)\s*/i.test(line)
        );
        if (nameCandidate) accountName = nameCandidate;
      }

      return {
        bankName,
        accountName,
        accountNumber: accountNo,
        inputs,
        cleanLines
      };
    }, {
      expectedBank: bankLabel || '',
      rawAcc: String(accountNumber),
      fmtAcc: String(formattedAccount || ''),
      chosenRank: targetRank
    });

    console.log('ผลลัพธ์ที่ดึงได้:', extracted);

    await closeBrowserSafely(
      sessionRecord.browser,
      sessionRecord.context,
      sessionRecord.page,
      sessionRecord
    );

    if (extracted.accountName) {
      return res.json({
        ok: true,
        data: {
          bankName: extracted.bankName || bankLabel,
          accountName: extracted.accountName,
          accountNumber: extracted.accountNumber || formattedAccount || accountNumber
        }
      });
    }

    return res.json({
      ok: false,
      message: 'ไม่พบบัญชี'
    });
  } catch (err) {
    console.error('Bot error:', err);
    await closeBrowserSafely(
      sessionRecord.browser,
      sessionRecord.context,
      sessionRecord.page,
      sessionRecord
    );

    return res.status(500).json({
      ok: false,
      message: 'ไม่พบบัญชี'
    });
  } finally {
    await closeBrowserSafely(
      sessionRecord.browser,
      sessionRecord.context,
      sessionRecord.page,
      sessionRecord
    );
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
