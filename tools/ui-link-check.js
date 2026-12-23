/** 临时验证：代理链接导入的界面流程（用法：node tools/ui-link-check.js "<代理链接>"） */
import { chromium } from 'playwright';

const link = process.argv[2] || 'http://127.0.0.1:1080';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

await page.goto('http://localhost:7788', { waitUntil: 'networkidle' });
await page.click('#btnNewAccount');
await page.waitForTimeout(500);

await page.fill('#fLink', link);
await page.click('#btnResolveLink');

await page.waitForSelector('.link-ok', { timeout: 60000 });
await page.waitForTimeout(600);

console.log('提示区:', (await page.locator('#linkResult').innerText()).replace(/\n/g, ' | ').slice(0, 240));
console.log('已填代理:', await page.inputValue('#fProxy'));
console.log('已选国家:', await page.inputValue('#fCountry'));
console.log('自动命名:', await page.inputValue('#fName'));
await page.screenshot({ path: 'ui-link.png' });

console.log('页面报错:', errors.length ? errors : '无');
await browser.close();
