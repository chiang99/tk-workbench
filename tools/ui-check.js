/** 临时验证脚本：检查卡片 IP 行、标题就地编辑是否生效，并截图 */
import { chromium } from 'playwright';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

await page.goto('http://localhost:7788', { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);

const before = await page.locator('.card-name').first().textContent();
console.log('原始名称:', before);
console.log('IP 行:', (await page.locator('.card-meta').first().innerText()).replace(/\n/g, ' | '));

await page.screenshot({ path: 'ui-1.png' });

// 点标题 → 输入 → 回车
await page.locator('.card-name').first().click();
await page.waitForTimeout(400);
const hasInput = await page.locator('.card-name-input').count();
console.log('点击后出现输入框:', hasInput > 0);
await page.locator('.card-name-input').fill('MY-已改名测试');
await page.screenshot({ path: 'ui-2.png' });
await page.keyboard.press('Enter');
await page.waitForTimeout(1600);

const after = await page.locator('.card-name').first().textContent().catch(() => '(元素不在)');
console.log('回车后名称:', after);

// 改回去
await page.locator('.card-name').first().click();
await page.waitForTimeout(300);
await page.locator('.card-name-input').fill(String(before).trim());
await page.keyboard.press('Enter');
await page.waitForTimeout(1600);
console.log('恢复后名称:', await page.locator('.card-name').first().textContent());

console.log('页面报错:', errors.length ? errors : '无');
await browser.close();
