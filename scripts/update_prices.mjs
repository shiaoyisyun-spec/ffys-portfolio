import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT_DIR = process.cwd();
const TARGET_HTML = path.join(ROOT_DIR, 'index.html');

if (!fs.existsSync(TARGET_HTML)) {
  throw new Error('找不到 index.html，请确认已将导出的 HTML 重命名为 index.html 并放在仓库根目录。');
}

// 启动本地静态服务器，避免 file:// 协议下的浏览器限制
const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/' || urlPath === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(TARGET_HTML).pipe(res);
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const pageUrl = `http://127.0.0.1:${port}/index.html`;

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();

  console.log(`正在打开页面: ${pageUrl}`);
  await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 120_000 });
  await page.waitForSelector('#openPriceUpdateBtn', { state: 'visible', timeout: 60_000 });

  const initialLatestDate = await page.locator('#latestDataDateBadge').textContent().catch(() => '');
  if (initialLatestDate) {
    console.log(`[更新前] ${initialLatestDate.trim()}`);
  }

  // 1. 打开「更新收盤價」弹窗
  await page.click('#openPriceUpdateBtn');
  await page.waitForSelector('#priceModal', { state: 'visible', timeout: 30_000 });

  // 确保全选所有标的
  const selectAll = page.locator('#priceSelectAllHead');
  if (await selectAll.isVisible()) {
    const isChecked = await selectAll.isChecked();
    if (!isChecked) {
      await selectAll.check();
    }
  }

  // 2. 点击「開始抓取」并持续输出进度，最长等待 20 分钟
  console.log('开始抓取最新收盘价...');
  await page.click('#fetchPricesBtn');

  const deadline = Date.now() + 20 * 60_000;
  let lastStatus = '';
  while (Date.now() < deadline) {
    const done = await page.evaluate(() => {
      const btn = document.getElementById('fetchPricesBtn');
      return Boolean(btn && !btn.disabled);
    });
    const curStatus = await page.locator('#priceStatus').innerText().catch(() => '');
    if (curStatus && curStatus !== lastStatus) {
      console.log(`[进度] ${curStatus}`);
      lastStatus = curStatus;
    }
    if (done) break;
    await page.waitForTimeout(10_000);
  }

  const stillBusy = await page.evaluate(() => {
    const btn = document.getElementById('fetchPricesBtn');
    return !btn || btn.disabled;
  });
  if (stillBusy) {
    throw new Error(`抓取超过 20 分钟仍未完成，最后状态: ${lastStatus}`);
  }

  // 打印抓取失败的标的与落后于整体最新日期的标的
  const diagnostics = await page.evaluate(() => {
    const rows = Array.isArray(window.priceRows)
      ? window.priceRows
      : (typeof priceRows !== 'undefined' && Array.isArray(priceRows) ? priceRows : []);
    const failed = [];
    let maxDate = '';
    const okDates = [];
    for (const r of rows) {
      if (r?.result?.ok && r.result.date) {
        if (r.result.date > maxDate) maxDate = r.result.date;
        okDates.push({ asset: r.asset, code: r.code, date: r.result.date });
      } else {
        failed.push({
          asset: r?.asset || '未知标的',
          code: r?.code || '',
          error: r?.result?.error || '抓取失败',
        });
      }
    }
    const lagging = okDates
      .filter((x) => maxDate && x.date < maxDate)
      .sort((a, b) => a.date.localeCompare(b.date));
    return { maxDate, failed, lagging };
  }).catch(() => ({ maxDate: '', failed: [], lagging: [] }));

  if (diagnostics.failed.length > 0) {
    console.log(`[失败明细] 共 ${diagnostics.failed.length} 档失败:`);
    for (const f of diagnostics.failed) {
      console.log(`  - ${f.asset} (${f.code}): ${f.error}`);
    }
  }
  if (diagnostics.lagging.length > 0) {
    console.log(`[日期落后] 整体最新交易日为 ${diagnostics.maxDate}，以下 ${diagnostics.lagging.length} 档日期落后:`);
    for (const l of diagnostics.lagging.slice(0, 15)) {
      console.log(`  - ${l.asset} (${l.code}): 停留在 ${l.date}`);
    }
  }

  // 3. 若有可写入的数据，点击「確認寫入並重算」并等待健康检查与弹窗关闭
  const applyBtn = page.locator('#applyPricesBtn');
  if (await applyBtn.isEnabled()) {
    console.log('正在写入数据并执行健康检查与重算...');
    await applyBtn.click();
    await page.waitForSelector('#priceModal', { state: 'hidden', timeout: 180_000 });
    await page.waitForTimeout(2000);
  } else {
    console.log('本次无新增可写入数据，关闭弹窗。');
    await page.click('#closePriceModalBtn');
    await page.waitForSelector('#priceModal', { state: 'hidden', timeout: 30_000 });
  }

  // 输出写入后的最新日期日志
  const applyStatus = await page.locator('#priceStatus').textContent().catch(() => '');
  const updatedLatestDate = await page.locator('#latestDataDateBadge').textContent().catch(() => '');
  console.log(`[更新后] ${(updatedLatestDate || '未读取到最新日期徽章').trim()}`);
  if (applyStatus && applyStatus.trim()) {
    console.log(`[写入摘要] ${applyStatus.trim()}`);
  }

  // 4. 触发「儲存檔案」并覆盖原 index.html
  console.log('正在导出更新后的 HTML...');
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 120_000 }),
    page.click('#exportHtmlBtn'),
  ]);

  const tempPath = path.join(ROOT_DIR, 'index.html.tmp');
  await download.saveAs(tempPath);

  const stat = fs.statSync(tempPath);
  if (stat.size < 1024 * 1024) {
    throw new Error(`导出的 HTML 文件异常过小 (${stat.size} bytes)，已取消覆盖。`);
  }

  fs.renameSync(tempPath, TARGET_HTML);
  console.log(`已成功原址覆盖 index.html（大小: ${(stat.size / 1024 / 1024).toFixed(2)} MB）`);
} finally {
  await browser.close();
  server.close();
}
