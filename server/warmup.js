/**
 * 养号引擎
 * ---------------------------------------------------------------
 * 新注册的账号直接发视频，是风控里最快被标记的行为之一。
 * 真人开号前几天的行为特征是：低强度、长停留、几乎不互动、没有规律。
 * 所以这里模拟的不是"刷视频"，而是"没有规律"。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => min + Math.random() * (max - min);
const chance = (p) => Math.random() < p;

/**
 * 阶段预案。数值偏保守是故意的 —— 养号失败的成本远高于慢几天。
 */
export const WARMUP_PLANS = {
  new: {
    label: '适应期 · 只浏览不互动',
    rounds: 6,
    scrollsPerRound: [2, 4],
    dwell: [6000, 16000],
    likeRate: 0,
    searchRate: 0
  },
  warming: {
    label: '成长期 · 少量点赞',
    rounds: 12,
    scrollsPerRound: [3, 6],
    dwell: [4000, 12000],
    likeRate: 0.07,
    searchRate: 0.15
  },
  ready: {
    label: '稳定期 · 正常互动',
    rounds: 16,
    scrollsPerRound: [3, 7],
    dwell: [3000, 10000],
    likeRate: 0.14,
    searchRate: 0.35
  }
};

const FEED_URL = 'https://www.tiktok.com/foryou';

/** 把 Chromium 的网络错误码翻成中文，日志里不再是一串看不懂的 net::XXX */
const NET_REASONS = {
  ERR_CONNECTION_RESET: '连接被重置',
  ERR_CONNECTION_REFUSED: '连接被拒绝',
  ERR_CONNECTION_TIMED_OUT: '连接超时',
  ERR_TIMED_OUT: '连接超时',
  ERR_PROXY_CONNECTION_FAILED: '代理连接失败',
  ERR_TUNNEL_CONNECTION_FAILED: '代理隧道建立失败',
  ERR_NAME_NOT_RESOLVED: '域名解析失败',
  ERR_INTERNET_DISCONNECTED: '网络已断开',
  ERR_EMPTY_RESPONSE: '代理无响应',
  ERR_ABORTED: '导航被中断',
  ERR_SOCKET_NOT_CONNECTED: '套接字未连接'
};

function netCode(msg) {
  const m = /net::([A-Z_]+)/.exec(String(msg || ''));
  return m ? m[1] : '';
}

/**
 * 打开推荐页，遇到网络抖动自动重试。
 * 跨境节点偶发 ERR_CONNECTION_RESET 很常见，一次失败就判整轮失败太冤；
 * 但节点真挂了重试也救不回来，所以最多 3 次，并把失败原因说清楚。
 */
async function gotoFeed(page, log, attempts = 3) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      await page.goto(FEED_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
      return;
    } catch (e) {
      lastErr = e;
      const code = netCode(e && e.message);
      if (i < attempts) {
        log(`打开推荐页失败（第 ${i}/${attempts} 次${code ? ` · ${NET_REASONS[code] || code}` : ''}），稍后重试…`);
        await sleep(rand(1800, 3200));
      }
    }
  }
  const code = netCode(lastErr && lastErr.message);
  const why = code ? ` · ${NET_REASONS[code] || code}（${code}）` : '';
  throw new Error(
    `无法打开 TikTok 推荐页（已重试 ${attempts} 次${why}）` +
    '。多半是该账号绑定的代理出口不通或节点已失效，请检查本地出口／更换节点后再试'
  );
}

/** 关掉可能挡路的弹层：cookie 提示、登录引导、下载 App 提示 */
async function dismissOverlays(page) {
  const selectors = [
    'button[data-e2e="cookie-banner-accept"]',
    'button:has-text("Accept all")',
    'button:has-text("全部接受")',
    'div[data-e2e="modal-close-inner-button"]',
    '[aria-label="Close"]'
  ];
  for (const sel of selectors) {
    try {
      const el = page.locator(sel).first();
      if (await el.isVisible({ timeout: 600 })) {
        await el.click({ timeout: 2000 });
        await sleep(rand(300, 900));
      }
    } catch {}
  }
}

/** 判断当前是否已登录 */
export async function isLoggedIn(page) {
  try {
    await page.goto('https://www.tiktok.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(rand(1500, 3000));
    const hasAvatar = await page.locator('[data-e2e="profile-icon"], [data-e2e="top-avatar"], a[href*="/@"]').first()
      .isVisible({ timeout: 4000 }).catch(() => false);
    const hasLoginBtn = await page.locator('[data-e2e="top-login-button"], button:has-text("Log in")').first()
      .isVisible({ timeout: 1500 }).catch(() => false);
    return hasAvatar && !hasLoginBtn;
  } catch {
    return false;
  }
}

/**
 * 执行一轮养号。
 * @param {import('playwright').Page} page
 * @param {'new'|'warming'|'ready'} stage
 * @param {(msg:string)=>void} log
 */
export async function runWarmup(page, stage = 'new', log = () => {}) {
  const plan = WARMUP_PLANS[stage] || WARMUP_PLANS.new;
  log(`养号开始：${plan.label}`);

  await gotoFeed(page, log, 3);
  await sleep(rand(2500, 5000));
  await dismissOverlays(page);

  // 未登录时 TikTok 会直接把 feed 挡住，这时候养号没有意义，必须先登录
  const loginWall = await page.locator('button:has-text("Log in"), [data-e2e="login-button"]')
    .first().isVisible({ timeout: 2000 }).catch(() => false);
  if (loginWall) {
    throw new Error('账号未登录，请先在「打开登录」里手动完成一次登录');
  }

  const likedKeys = new Set();
  let scrollTotal = 0;
  let likeCount = 0;

  for (let r = 0; r < plan.rounds; r++) {
    const scrolls = Math.round(rand(...plan.scrollsPerRound));
    for (let i = 0; i < scrolls; i++) {
      // 鼠标先移动再滚轮，纯 wheel 事件在行为模型里比键盘翻页更自然
      await page.mouse.move(rand(200, 1000), rand(200, 700), { steps: Math.round(rand(4, 12)) }).catch(() => {});
      await page.mouse.wheel(0, Math.round(rand(280, 900)));
      scrollTotal++;
      await sleep(rand(...plan.dwell) * (chance(0.15) ? 2.2 : 1));
    }

    // 偶尔刻意回看，模拟"上一条没看清"
    if (chance(0.2)) {
      await page.mouse.wheel(0, -Math.round(rand(200, 600)));
      await sleep(rand(2000, 5000));
    }

    // 小概率搜索，让兴趣画像不是纯随机流
    if (chance(plan.searchRate)) {
      try {
        const box = page.locator('input[data-e2e="search-user-input"], input[type="search"]').first();
        if (await box.isVisible({ timeout: 1500 })) {
          await box.click();
          await page.keyboard.type(pickKeyword(), { delay: Math.round(rand(90, 220)) });
          await page.keyboard.press('Enter');
          await sleep(rand(4000, 9000));
          await gotoFeed(page, log, 2);
          await sleep(rand(2000, 4000));
        }
      } catch {}
    }

    // 点赞：只点当前可见的第一条，且同一条不重复点
    if (chance(plan.likeRate)) {
      try {
        const likeBtn = page.locator('[data-e2e="like-icon"], [data-e2e="browse-like-icon"]').first();
        if (await likeBtn.isVisible({ timeout: 1500 })) {
          const key = `${r}-${scrollTotal}`;
          if (!likedKeys.has(key)) {
            likedKeys.add(key);
            await likeBtn.click({ timeout: 2000 });
            likeCount++;
            await sleep(rand(800, 2000));
          }
        }
      } catch {}
    }

    log(`第 ${r + 1}/${plan.rounds} 轮完成 · 累计滚动 ${scrollTotal} 次 · 点赞 ${likeCount} 次`);
  }

  log(`养号结束：滚动 ${scrollTotal} 次，点赞 ${likeCount} 次`);
  return { scrollTotal, likeCount, stage };
}

const KEYWORDS = [
  'outfit ideas', 'skincare routine', 'home workout', 'coffee recipe',
  'pet dog', 'travel vlog', 'kitchen gadgets', 'street food'
];
const pickKeyword = () => KEYWORDS[Math.floor(Math.random() * KEYWORDS.length)];
