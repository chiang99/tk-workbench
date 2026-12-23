/**
 * 自动发布引擎
 * ---------------------------------------------------------------
 * 为什么不用官方 API：
 * TikTok Content Posting API 对未通过审核的应用强制 SELF_ONLY（仅自己可见），
 * 24 小时内最多 5 个账号，且要求账号本身设为私密。对矩阵号运营来说等于不可用。
 * 所以这里走的是"模拟真人在创作者中心上传"这条路径。
 *
 * 代价是选择器会随 TikTok 改版失效，所以每个关键节点都做了多重兜底 + 失败截图，
 * 出问题能直接看到卡在哪一步。
 */

import fs from 'node:fs';
import path from 'node:path';
import { LOG_ROOT } from './store.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => min + Math.random() * (max - min);

const UPLOAD_URLS = [
  'https://www.tiktok.com/tiktokstudio/upload?from=upload',
  'https://www.tiktok.com/upload?lang=en'
];

const SEL = {
  fileInput: 'input[type="file"]',
  // TikTok Studio 的 file input 是 display:none，靠它判断"页面没打开"会永远误判。
  // 真正的可点击入口是这个按钮。
  selectBtn: [
    '[data-e2e="select_video_button"]',
    'button:has-text("Pilih video")',
    'button:has-text("Select video")',
    'button:has-text("选择视频")'
  ],
  caption: [
    '[data-e2e="caption-input"] .public-DraftEditor-content',
    '[data-e2e="caption-input"]',
    '.public-DraftEditor-content',
    'div[contenteditable="true"]',
    'div[role="textbox"]',
    'textarea'
  ],
  // 界面语言跟随账号指纹，马来语号上按钮写的是 Siarkan，不是 Post。
  postBtn: [
    'button[data-e2e="post_video_button"]',
    'button[data-e2e="post-button"]',
    'button:has-text("Siarkan")',
    'button:has-text("Hantar")',
    'button:has-text("Post now")',
    'button:has-text("Post")',
    'button:has-text("发布")'
  ]
};

/**
 * 「继续发布？」二次确认弹窗
 * ---------------------------------------------------------------
 * 内容检查（Content check / 版权扫描）还没跑完时，点 Post 会弹这个框：
 *   Continue to post? We're still checking your video for potential issues.
 *   Do you want to continue posting before the check is complete?  [Cancel] [Post now]
 * 中文界面是「继续发布？…[取消] [立即发布]」。
 * 不点「Post now / 立即发布」就一直停在上传页，发布队列会卡在这里等人工介入。
 * 更危险的是它跟「自动内容检查」确认框长得一样，清理浮层时按 Cancel/Escape
 * 等于主动取消发布，所以必须单独识别、只能点确认按钮。
 */
const CHECK_MODAL = {
  titleHints: [
    '继续发布', 'Continue to post', 'Continue posting', 'Post anyway',
    'Lanjutkan', 'Teruskan menyiarkan', 'Tiếp tục đăng'
  ],
  bodyHints: [
    '仍在检查', '审核完成前', 'still checking', 'potential issues',
    'before the check', 'review is complete', 'sedang memeriksa'
  ],
  // 只按这些文字找「确认」按钮；匹配到「取消 / Cancel」一律跳过
  confirmLabels: [
    '立即发布', '仍然发布', '依然发布', '继续发布', '马上发布',
    'Post now', 'Publish now', 'Post anyway', 'Continue posting',
    'Siarkan sekarang', 'Teruskan', 'Ya, siarkan'
  ],
  cancelLabels: ['取消', 'Cancel', 'Batal', 'Batalkan', 'No thanks', '稍后']
};

const DIALOG_SEL = '.TUXModal, [role="dialog"], [class*="Modal"], [class*="modal"]';
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
const hasHint = (text, hints) => hints.some((h) => text.includes(h.toLowerCase()));

/**
 * 找到「继续发布？」弹窗并自动点确认按钮。
 * @returns {Promise<boolean>} 是否真的点了确认（false 表示当前没有这个弹窗）
 */
export async function confirmPendingCheck(page, log = () => {}) {
  let dialog = null;
  try {
    const list = page.locator(DIALOG_SEL);
    const n = await list.count();
    for (let i = 0; i < n; i++) {
      const d = list.nth(i);
      if (!(await d.isVisible({ timeout: 300 }).catch(() => false))) continue;
      const t = norm(await d.innerText().catch(() => ''));
      if (!t) continue;
      const title = hasHint(t, CHECK_MODAL.titleHints);
      const body = hasHint(t, CHECK_MODAL.bodyHints);
      const btn = hasHint(t, CHECK_MODAL.confirmLabels);
      if ((title && (body || btn)) || (body && btn)) { dialog = d; break; }
    }
  } catch {
    return false;
  }

  // 弹窗容器没落在常见选择器里时，退回按整页文字判断（仍然只按确认文字找按钮）
  const scope = dialog || page;
  if (!dialog) {
    const bodyText = norm(await page.evaluate(() => document.body.innerText || '').catch(() => ''));
    if (!hasHint(bodyText, CHECK_MODAL.titleHints) && !hasHint(bodyText, CHECK_MODAL.bodyHints)) return false;
  }

  const isCancel = (t) => CHECK_MODAL.cancelLabels.some((c) => t.toLowerCase().includes(c.toLowerCase()));
  let btn = null;
  let label = '';
  for (const l of CHECK_MODAL.confirmLabels) {
    const c = scope.getByRole
      ? scope.getByRole('button', { name: l, exact: false }).first()
      : scope.locator(`button:has-text("${l}")`).first();
    if (!(await c.isVisible({ timeout: 400 }).catch(() => false))) continue;
    const raw = (await c.innerText().catch(() => '')).trim();
    const t = norm(raw);
    if (isCancel(t)) continue;
    btn = c;
    label = raw || l;
    break;
  }
  if (!btn) return false;

  try {
    await btn.click({ force: true, timeout: 8000 });
  } catch {
    return false;
  }
  await sleep(rand(1200, 2200));
  log(`已自动确认「继续发布？」弹窗（点击 ${label}），内容检查继续在后台跑`);
  return true;
}

/** 在多个候选选择器里找第一个可见的 */
async function firstVisible(page, selectors, timeout = 8000) {
  const list = Array.isArray(selectors) ? selectors : [selectors];
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const sel of list) {
      try {
        const el = page.locator(sel).first();
        if (await el.isVisible({ timeout: 500 })) return el;
      } catch {}
    }
    await sleep(400);
  }
  return null;
}

async function shot(page, tag) {
  try {
    fs.mkdirSync(LOG_ROOT, { recursive: true });
    const file = path.join(LOG_ROOT, `${tag}-${Date.now()}.png`);
    await page.screenshot({ path: file, fullPage: false });
    return file;
  } catch {
    return null;
  }
}

/**
 * 关掉上传后弹出的"是否开启自动内容检查"弹窗。
 * 选 Batal（不开启）：开启等于给每次发布多加一道版权扫描门槛，
 * 测试视频会被它拦下来，量产号也不需要这层额外耗时。
 */
export async function dismissConsentModal(page, log = () => {}) {
  const modal = page.locator('.TUXModal').first();
  if (!(await modal.isVisible({ timeout: 3000 }).catch(() => false))) return false;

  // 这是「继续发布？」二次确认，不是 consent 框：绝不能按取消或 Escape（等于取消发布），
  // 交给 confirmPendingCheck 去点「立即发布」。
  const text = norm(await modal.innerText().catch(() => ''));
  if (hasHint(text, CHECK_MODAL.titleHints) || hasHint(text, CHECK_MODAL.bodyHints)) return false;

  const btn = await firstVisible(page, [
    '.TUXModal button:has-text("Batal")',
    '.TUXModal button:has-text("Cancel")',
    '.TUXModal button:has-text("取消")',
    '.TUXModal button[aria-label="Close"]'
  ], 4000);

  if (btn) {
    await btn.click({ force: true }).catch(() => {});
    await sleep(900);
    log('已关闭自动内容检查弹窗（选择不开启）');
    return true;
  }
  await page.keyboard.press('Escape').catch(() => {});
  await sleep(700);
  return false;
}

/**
 * 清掉挡在页面上的各类浮层。实测 TikTok Studio 至少有两层：
 *   1) 新手引导 react-joyride —— 全屏遮罩，连发布按钮都点不进去
 *   2) 「是否开启自动内容检查」确认框
 * 优先按 Escape：不会误点到引导的"下一步"，也不会误触任何提交按钮。
 */
export async function clearOverlays(page, log = () => {}) {
  const tourOverlay = () => page
    .locator('#react-joyride-portal [data-test-id="overlay"]')
    .first()
    .isVisible({ timeout: 800 })
    .catch(() => false);

  for (let i = 0; i < 4; i++) {
    // 优先处理「继续发布？」：它和 consent 框同属 .TUXModal，
    // 但只能点确认，不能走下面那套 Cancel/Escape 清理逻辑。
    if (await confirmPendingCheck(page, log)) { await sleep(600); continue; }

    if (await tourOverlay()) {
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(700);
      if (await tourOverlay()) {
        const skip = await firstVisible(page, [
          '#react-joyride-portal button[data-test-id="skip"]',
          '#react-joyride-portal button:has-text("Langkau")',
          '#react-joyride-portal button:has-text("Skip")',
          '#react-joyride-portal button[data-test-id="button-close"]',
          '#react-joyride-portal button[aria-label="Close"]'
        ], 1500);
        if (skip) {
          await skip.click({ force: true }).catch(() => {});
          await sleep(600);
        } else {
          await page.locator('#react-joyride-portal [data-test-id="overlay"]')
            .first().click({ force: true }).catch(() => {});
          await sleep(500);
        }
      }
      log('已关闭新手引导浮层');
      continue;
    }

    if (!(await dismissConsentModal(page, log))) break;
  }
}

/** 点击，被浮层挡住时先清理再强制点，避免整个流程被一层遮罩拖死 */
async function safeClick(page, locator, log = () => {}) {
  try {
    await locator.click({ timeout: 12000 });
    return true;
  } catch {
    log('点击被浮层拦截，清理后重试');
    await clearOverlays(page, log);
    try {
      await locator.click({ force: true, timeout: 6000 });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * 清空描述框。
 * TikTok Studio 会自动把文件名填进去（sample-vertical.mp4 → "sample-vertical"），
 * 不清掉的话文案开头永远挂着文件名，既难看也是明显的机器痕迹。
 */
async function clearCaption(page, editor, log = () => {}) {
  try {
    await editor.click({ timeout: 6000 });
  } catch {
    await editor.focus().catch(() => {});
  }
  await sleep(rand(200, 500));
  await page.keyboard.press('Control+A').catch(() => {});
  await sleep(rand(120, 300));
  await page.keyboard.press('Backspace').catch(() => {});
  await sleep(rand(220, 500));
  log('已清空自动填入的文件名');
}

/** 分段插入文案，模拟"边想边打"，同时兼容中文与 emoji */
async function typeCaption(page, editor, caption) {
  // 弹窗遮罩会拦截鼠标事件，但拦不住已经聚焦的元素的键盘输入。
  // 所以先试点击，点不动就直接 focus，两条路都能落字。
  try {
    await editor.click({ timeout: 8000 });
  } catch {
    await editor.focus().catch(() => {});
  }
  await sleep(rand(300, 800));
  const chunks = [];
  let i = 0;
  while (i < caption.length) {
    const n = Math.round(rand(2, 6));
    chunks.push(caption.slice(i, i + n));
    i += n;
  }
  for (const c of chunks) {
    await page.keyboard.insertText(c);
    await sleep(rand(60, 260));
  }
}

/**
 * 把视频塞进上传区。
 * 优先直接 setInputFiles（隐藏的 input 也能收文件），失败再退回
 * "点按钮 → 接住 filechooser" 这条真人路径。
 */
async function attachVideo(page, file) {
  const input = page.locator(SEL.fileInput).first();
  if (await input.count().catch(() => 0)) {
    try {
      await input.setInputFiles(file);
      return 'input';
    } catch {}
  }

  const btn = await firstVisible(page, SEL.selectBtn, 6000);
  if (!btn) return null;
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 15000 }),
    btn.click()
  ]);
  await chooser.setFiles(file);
  return 'chooser';
}

/**
 * 发布一个视频。
 * @returns {Promise<{ok:boolean, message:string, screenshot?:string}>}
 */
export async function publishVideo(session, account, post, log = () => {}) {
  const page = session.page;
  if (!page || page.isClosed()) throw new Error('发布失败：浏览器会话已关闭');

  if (!fs.existsSync(post.videoPath)) {
    throw new Error(`发布失败：视频文件不存在 ${post.videoPath}`);
  }

  // 1. 打开上传页
  let opened = false;
  for (const url of UPLOAD_URLS) {
    try {
      log(`打开上传页 ${url}`);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await sleep(rand(2500, 4500));
      if (page.url().includes('/login')) {
        throw new Error('未登录');
      }
      // 判断就绪不能看 file input 是否可见 —— 它是 display:none。
      // 只要 input 存在于 DOM，或者"选择视频"按钮可见，页面就是可用的。
      const inputCount = await page.locator(SEL.fileInput).count().catch(() => 0);
      const selectBtn = inputCount ? null : await firstVisible(page, SEL.selectBtn, 6000);
      if (inputCount > 0 || selectBtn) {
        opened = true;
        break;
      }
    } catch (e) {
      log(`上传页 ${url} 不可用：${e.message}`);
    }
  }

  if (!opened) {
    const s = await shot(page, `fail-open-${account.id}`);
    return {
      ok: false,
      message: '打不开创作者中心上传页，通常意味着登录态已失效，请重新手动登录一次',
      screenshot: s
    };
  }

  // 2. 塞入文件
  const how = await attachVideo(page, post.videoPath);
  if (!how) {
    const s = await shot(page, `fail-attach-${account.id}`);
    return { ok: false, message: '找不到视频上传入口（选择视频按钮未出现）', screenshot: s };
  }
  log(`视频已提交上传（${how === 'input' ? '直接注入 input' : '文件选择器'}），等待平台处理`);

  // 3. 等编辑区出现（说明文件被接受）
  const editor = await firstVisible(page, SEL.caption, 120000);
  if (!editor) {
    const s = await shot(page, `fail-editor-${account.id}`);
    return { ok: false, message: '等待编辑区超时，视频可能被平台拒绝（格式/时长/大小不符）', screenshot: s };
  }
  log('编辑区已就绪');

  // 3.5 上传后会叠两层浮层：新手引导全屏遮罩 + 自动内容检查确认框。
  // 不清掉的话，连文案输入框都点不进去。
  await clearOverlays(page, log);

  // 4. 填文案
  if (post.caption && post.caption.trim()) {
    await clearCaption(page, editor, log);
    await typeCaption(page, editor, post.caption.trim());
    log('文案已填写');
    await sleep(rand(800, 1800));
  }

  // 把最终文案读回来，文案错了会导致后面按文案核对时误判
  const typedCaption = await editor.innerText().catch(() => '');
  log(`描述框当前内容: ${String(typedCaption).replace(/\s+/g, ' ').trim().slice(0, 60)}`);

  // 4.5 点发布前把可能重新冒出来的浮层再清一遍
  await clearOverlays(page, log);

  // 5. 等发布按钮可用（视频处理完成前按钮是禁用态）
  log('等待视频处理完成');
  let postBtn = null;
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const btn = await firstVisible(page, SEL.postBtn, 1200);
    if (btn) {
      const disabled = await btn.isDisabled().catch(() => true);
      if (!disabled) { postBtn = btn; break; }
    }
    await sleep(2500);
  }

  if (!postBtn) {
    const s = await shot(page, `fail-process-${account.id}`);
    return { ok: false, message: '视频处理超时，发布按钮始终不可用', screenshot: s };
  }

  // 6. 发布
  await clearOverlays(page, log);
  const disabledNow = await postBtn.isDisabled().catch(() => null);
  log(`发布按钮状态: ${disabledNow === false ? '可点击' : `disabled=${disabledNow}`}`);
  await shot(page, `pre-post-${account.id}`);

  log('点击发布');
  const clicked = await safeClick(page, postBtn, log);
  if (!clicked) {
    const s = await shot(page, `fail-click-${account.id}`);
    return { ok: false, message: '发布按钮点击失败，通常是被浮层遮挡', screenshot: s };
  }
  await sleep(rand(4000, 7000));
  await shot(page, `post-clicked-${account.id}`);

  // 6.2 点击后 12 秒内，把闪现的提示/弹窗文字都记下来。
  // 发布失败常常只弹一句 toast，一闪就没了，不主动抓就什么都看不到。
  const seen = new Set();
  for (let i = 0; i < 6; i++) {
    const msgs = await page.evaluate(() => {
      const vis = (el) => {
        const st = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 1 && r.height > 1;
      };
      const sel = '[role="alert"],[role="dialog"],.TUXModal,[class*="Toast"],[class*="toast"],[class*="notify"],[class*="Notice"]';
      return [...document.querySelectorAll(sel)]
        .filter(vis)
        .map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 150))
        .filter(Boolean);
    }).catch(() => []);
    for (const m of msgs) {
      if (!seen.has(m)) { seen.add(m); log(`页面提示: ${m}`); }
    }
    // 提示文字留在日志里，同时立刻把「继续发布？」确认掉，不等人工点
    if (await confirmPendingCheck(page, log)) {
      await shot(page, `check-confirmed-${account.id}`);
    }
    await sleep(2000);
  }

  // 6.5 兜底：弹窗偶尔会比上面 12 秒观察窗更晚出现，再确认一次
  let confirmed = await confirmPendingCheck(page, log);
  if (confirmed) await sleep(rand(2500, 4000));

  // 其它版权/社区规范类二次确认（排除已处理的「继续发布？」）
  if (!confirmed) {
    const confirmBtn = await firstVisible(page, [
      'button:has-text("Siarkan juga")',
      'button:has-text("Post anyway")',
      'button:has-text("仍然发布")',
      'button:has-text("Continue anyway")'
    ], 4000);
    if (confirmBtn) {
      await safeClick(page, confirmBtn, log);
      log('已确认内容检查弹窗');
      await sleep(rand(3000, 5000));
    }
  }

  // 7. 校验结果：唯一可信的判据是「内容管理页里真的出现这条文案」。
  // 靠 URL 或页面提示文案会假阳性 —— 侧边栏、提示语里到处是 Siaran 这类词。
  const marker = (post.caption || '').split('#')[0].trim().slice(0, 20);
  const waitUrl = Date.now() + 90000;
  while (Date.now() < waitUrl && !page.url().includes('/tiktokstudio/content')) {
    // 「继续发布？」可能延迟冒出来；不处理就会白等 90 秒然后被判失败
    if (await confirmPendingCheck(page, log)) await sleep(rand(1500, 2500));
    await sleep(3000);
  }

  let verified = false;
  let lastText = '';
  for (let i = 0; i < 5 && !verified; i++) {
    if (!page.url().includes('/tiktokstudio/content')) {
      // 导航会清掉未处理的弹窗，所以离开上传页前再给一次确认机会
      await confirmPendingCheck(page, log);
      await page
        .goto('https://www.tiktok.com/tiktokstudio/content', { waitUntil: 'domcontentloaded', timeout: 45000 })
        .catch(() => {});
      await sleep(7000);
    }
    lastText = await page.evaluate(() => (document.body.innerText || '').toLowerCase()).catch(() => '');
    verified = marker ? lastText.includes(marker.toLowerCase()) : false;
    if (!verified) {
      log(`第 ${i + 1} 次核对：内容页暂未出现「${marker}」，6 秒后重试`);
      await sleep(6000);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    }
  }

  if (verified) {
    log(`内容页已确认出现「${marker}」`);
    return { ok: true, message: '已发布，且已到内容管理页核实' };
  }

  const s = await shot(page, `fail-post-${account.id}`);
  const stillThere = await page.url().includes('upload');
  return {
    ok: false,
    message: stillThere
      ? '点击发布后仍停在上传页，发布未生效（可能按钮为禁用态或被二次确认挡住）'
      : `发布未生效：内容页检索不到「${marker}」`,
    screenshot: s
  };
}
