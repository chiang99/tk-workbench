/**
 * 指纹编译器
 * ---------------------------------------------------------------
 * 设计原则：
 * 1) 确定性 —— 同一个 seed 永远生成同一套指纹。指纹漂移本身就是风控信号。
 * 2) 自洽性 —— 时区、语言、地理位置、UA 平台必须全部指向同一个国家，
 *    任何一个维度说漏嘴（例如美国 IP + 中文时区）就等于自己举报自己。
 * 3) 不追求"随机到最独特"，追求"落在该国真实用户的主流分布里"。
 *    过于独特 = 显眼。
 */

// 兜底用的 Chromium 主版本。真实版本由 browser.js 在启动时探测并覆盖，
// 这里只在探测失败时使用。UA 一旦写进账号档案就不再改动 —— 设备身份不能漂移。
export const LOCKED_CHROME_MAJOR = '159';

/**
 * 国家画像表。
 * 时区给多个候选（同一国家内部也有地域差异，固定单一反而机械），
 * 创建账号时按 seed 挑一个并永久固定。
 */
export const COUNTRIES = {
  us: { label: '美国',       tz: ['America/New_York', 'America/Chicago', 'America/Los_Angeles'], locale: 'en-US', langs: ['en-US', 'en'],    platform: 'Win32',   gpu: 'win' },
  gb: { label: '英国',       tz: ['Europe/London'],                          locale: 'en-GB', langs: ['en-GB', 'en'],    platform: 'Win32',   gpu: 'win' },
  ca: { label: '加拿大',     tz: ['America/Toronto', 'America/Vancouver'],   locale: 'en-CA', langs: ['en-CA', 'en'],    platform: 'Win32',   gpu: 'win' },
  au: { label: '澳大利亚',   tz: ['Australia/Sydney', 'Australia/Melbourne'],locale: 'en-AU', langs: ['en-AU', 'en'],    platform: 'Win32',   gpu: 'win' },
  de: { label: '德国',       tz: ['Europe/Berlin'],                          locale: 'de-DE', langs: ['de-DE', 'de', 'en'], platform: 'Win32', gpu: 'win' },
  fr: { label: '法国',       tz: ['Europe/Paris'],                           locale: 'fr-FR', langs: ['fr-FR', 'fr', 'en'], platform: 'Win32', gpu: 'win' },
  it: { label: '意大利',     tz: ['Europe/Rome'],                            locale: 'it-IT', langs: ['it-IT', 'it', 'en'], platform: 'Win32', gpu: 'win' },
  es: { label: '西班牙',     tz: ['Europe/Madrid'],                          locale: 'es-ES', langs: ['es-ES', 'es'],    platform: 'Win32',   gpu: 'win' },
  nl: { label: '荷兰',       tz: ['Europe/Amsterdam'],                       locale: 'nl-NL', langs: ['nl-NL', 'nl', 'en'], platform: 'Win32', gpu: 'win' },
  jp: { label: '日本',       tz: ['Asia/Tokyo'],                             locale: 'ja-JP', langs: ['ja-JP', 'ja'],    platform: 'Win32',   gpu: 'win' },
  kr: { label: '韩国',       tz: ['Asia/Seoul'],                             locale: 'ko-KR', langs: ['ko-KR', 'ko'],    platform: 'Win32',   gpu: 'win' },
  sg: { label: '新加坡',     tz: ['Asia/Singapore'],                         locale: 'en-SG', langs: ['en-SG', 'en', 'zh-CN'], platform: 'Win32', gpu: 'win' },
  my: { label: '马来西亚',   tz: ['Asia/Kuala_Lumpur'],                      locale: 'ms-MY', langs: ['ms-MY', 'ms', 'en'], platform: 'Win32', gpu: 'win' },
  th: { label: '泰国',       tz: ['Asia/Bangkok'],                           locale: 'th-TH', langs: ['th-TH', 'th', 'en'], platform: 'Win32', gpu: 'win' },
  vn: { label: '越南',       tz: ['Asia/Ho_Chi_Minh'],                       locale: 'vi-VN', langs: ['vi-VN', 'vi', 'en'], platform: 'Win32', gpu: 'win' },
  id: { label: '印尼',       tz: ['Asia/Jakarta'],                           locale: 'id-ID', langs: ['id-ID', 'id', 'en'], platform: 'Win32', gpu: 'win' },
  ph: { label: '菲律宾',     tz: ['Asia/Manila'],                            locale: 'en-PH', langs: ['en-PH', 'en', 'tl'], platform: 'Win32', gpu: 'win' },
  in: { label: '印度',       tz: ['Asia/Kolkata'],                           locale: 'en-IN', langs: ['en-IN', 'en', 'hi'], platform: 'Win32', gpu: 'win' },
  br: { label: '巴西',       tz: ['America/Sao_Paulo'],                      locale: 'pt-BR', langs: ['pt-BR', 'pt', 'en'], platform: 'Win32', gpu: 'win' },
  mx: { label: '墨西哥',     tz: ['America/Mexico_City'],                    locale: 'es-MX', langs: ['es-MX', 'es'],    platform: 'Win32',   gpu: 'win' },
  ar: { label: '阿根廷',     tz: ['America/Argentina/Buenos_Aires'],         locale: 'es-AR', langs: ['es-AR', 'es'],    platform: 'Win32',   gpu: 'win' },
  ae: { label: '阿联酋',     tz: ['Asia/Dubai'],                             locale: 'ar-AE', langs: ['ar-AE', 'ar', 'en'], platform: 'Win32', gpu: 'win' },
  sa: { label: '沙特',       tz: ['Asia/Riyadh'],                            locale: 'ar-SA', langs: ['ar-SA', 'ar', 'en'], platform: 'Win32', gpu: 'win' },
  tr: { label: '土耳其',     tz: ['Europe/Istanbul'],                        locale: 'tr-TR', langs: ['tr-TR', 'tr', 'en'], platform: 'Win32', gpu: 'win' },
  ru: { label: '俄罗斯',     tz: ['Europe/Moscow'],                          locale: 'ru-RU', langs: ['ru-RU', 'ru', 'en'], platform: 'Win32', gpu: 'win' },
  pl: { label: '波兰',       tz: ['Europe/Warsaw'],                          locale: 'pl-PL', langs: ['pl-PL', 'pl', 'en'], platform: 'Win32', gpu: 'win' },
  hk: { label: '中国香港',   tz: ['Asia/Hong_Kong'],                         locale: 'zh-HK', langs: ['zh-HK', 'zh', 'en'], platform: 'Win32', gpu: 'win' },
  tw: { label: '中国台湾',   tz: ['Asia/Taipei'],                            locale: 'zh-TW', langs: ['zh-TW', 'zh', 'en'], platform: 'Win32', gpu: 'win' }
};

/**
 * GPU 池：按平台分。同平台内多候选，避免所有号共用同一个 renderer 串。
 * 这些是真实机器上最高频的组合，不是随便编的。
 */
const GPU_POOL = {
  win: [
    { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (Intel)',  renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (Intel)',  renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (AMD)',    renderer: 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)' }
  ],
  mac: [
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)' },
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)' },
    { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) Iris(TM) Plus Graphics OpenGL Engine, OpenGL 4.1)' }
  ]
};

/**
 * 分辨率池：桌面主流，按平台略有差异。
 * 上限与常见桌面一致、不放 2560 档 —— 本机若是 1080p，抽到 2560x1440 会让
 * Playwright 的页面比 Windows 允许的真实窗口还宽，右侧内容被裁掉一大截。
 * （已有账号指纹已固化，不受这里影响；运行时还有 browser.js 的窗口钳制兜底。）
 */
const SCREEN_POOL = {
  Win32:   [[1920, 1080], [1366, 768], [1536, 864], [1680, 1050]],
  MacIntel:[[1920, 1080], [1440, 900], [1512, 982]]
};

/** 可复现伪随机：mulberry32。同 seed 同序列。 */
function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function makeRng(seed) {
  let a = hashSeed(String(seed));
  return function rng() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rng, arr) => arr[Math.floor(rng() * arr.length) % arr.length];
const intBetween = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

/**
 * 编译一份指纹。
 * @param {string} seed  账号唯一种子（创建后不可变）
 * @param {string} countryCode 国家代码，见 COUNTRIES
 * @param {object} extra 可覆盖项 { chromeMajor, platform }
 */
export function buildFingerprint(seed, countryCode, extra = {}) {
  const country = COUNTRIES[countryCode];
  if (!country) throw new Error(`未知国家代码: ${countryCode}`);

  const rng = makeRng(seed + '|' + countryCode);
  const platform = extra.platform || country.platform;
  const chromeMajor = String(extra.chromeMajor || LOCKED_CHROME_MAJOR);

  const timezoneId = pick(rng, country.tz);
  const [screenW, screenH] = pick(rng, SCREEN_POOL[platform] || SCREEN_POOL.Win32);
  const gpu = pick(rng, GPU_POOL[platform === 'MacIntel' ? 'mac' : 'win']);

  // 视口略小于屏幕，符合真实浏览器（带窗口边框与任务栏）
  const viewportW = screenW - intBetween(rng, 0, 40);
  const viewportH = screenH - intBetween(rng, 110, 170);

  // 注意：Chrome 110 起 UA 做了缩减，版本段固定为 <major>.0.0.0。
  // 写成像 159.0.6543.21 这种完整版本号，反而是明显的伪造痕迹。
  const osToken = platform === 'MacIntel'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : 'Windows NT 10.0; Win64; x64';

  const userAgent =
    `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
    `Chrome/${chromeMajor}.0.0.0 Safari/537.36`;

  return {
    userAgent,
    platform,
    timezoneId,
    locale: country.locale,
    languages: country.langs,
    viewport: { width: viewportW, height: viewportH },
    screen: { width: screenW, height: screenH },
    colorDepth: 24,
    pixelRatio: platform === 'MacIntel' ? 2 : 1,
    hardwareConcurrency: pick(rng, [4, 8, 8, 12, 16]),
    deviceMemory: pick(rng, [8, 8, 8, 16]),
    webgl: gpu,
    // 噪声种子：canvas / audio 各自独立，但都由账号 seed 派生，保证稳定
    canvasNoiseSeed: hashSeed(seed + '|canvas'),
    audioNoiseSeed: hashSeed(seed + '|audio'),
    country: countryCode,
    countryLabel: country.label,
    chromeMajor
  };
}

/**
 * 生成注入脚本。
 * Playwright 原生的 timezoneId / locale / userAgent / viewport 已经能覆盖大头，
 * 这里补的是它管不到的部分：webdriver 标记、WebGL、Canvas、Audio、plugins、权限查询。
 */
export function fingerprintInitScript(fp) {
  return `
(() => {
  const FP = ${JSON.stringify({
    platform: fp.platform,
    languages: fp.languages,
    hardwareConcurrency: fp.hardwareConcurrency,
    deviceMemory: fp.deviceMemory,
    webgl: fp.webgl,
    canvasSeed: fp.canvasNoiseSeed,
    audioSeed: fp.audioNoiseSeed
  })};

  // --- 1. 去掉 navigator.webdriver（Playwright 会置 true）---
  try {
    Object.defineProperty(Navigator.prototype, 'webdriver', {
      get: () => undefined,
      configurable: true
    });
  } catch (e) {}

  // --- 2. navigator 硬件与语言细节 ---
  const patch = (obj, prop, value) => {
    try { Object.defineProperty(obj, prop, { get: () => value, configurable: true }); } catch (e) {}
  };
  patch(navigator, 'platform', FP.platform);
  patch(navigator, 'languages', Object.freeze(FP.languages.slice()));
  patch(navigator, 'hardwareConcurrency', FP.hardwareConcurrency);
  patch(navigator, 'deviceMemory', FP.deviceMemory);
  patch(navigator, 'maxTouchPoints', 0);

  // --- 3. WebGL 厂商渲染器 ---
  try {
    const patchGL = (proto) => {
      if (!proto) return;
      const orig = proto.getParameter;
      proto.getParameter = function (p) {
        if (p === 37445) return FP.webgl.vendor;   // UNMASKED_VENDOR_WEBGL
        if (p === 37446) return FP.webgl.renderer; // UNMASKED_RENDERER_WEBGL
        return orig.apply(this, arguments);
      };
    };
    patchGL(window.WebGLRenderingContext && WebGLRenderingContext.prototype);
    patchGL(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype);
  } catch (e) {}

  // --- 4. Canvas 噪声（固定 seed 的确定性微扰，肉眼不可见）---
  try {
    let s = FP.canvasSeed >>> 0;
    const nextNoise = () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return (s / 4294967296 - 0.5) * 0.06;
    };
    const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function () {
      const data = origGetImageData.apply(this, arguments);
      if (data && data.data && data.data.length) {
        // 只扰动极少量像素，避免影响页面渲染
        for (let i = 0; i < data.data.length; i += 4 * 997) {
          data.data[i] = Math.min(255, Math.max(0, data.data[i] + nextNoise() * 255));
        }
      }
      return data;
    };
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function () {
      try {
        const ctx = this.getContext('2d');
        if (ctx && this.width && this.height) {
          ctx.getImageData(0, 0, Math.min(this.width, 8), Math.min(this.height, 8));
        }
      } catch (e) {}
      return origToDataURL.apply(this, arguments);
    };
  } catch (e) {}

  // --- 5. AudioContext 指纹 ---
  try {
    const origGetChannelData = AudioBuffer.prototype.getChannelData;
    AudioBuffer.prototype.getChannelData = function () {
      const data = origGetChannelData.apply(this, arguments);
      let s = FP.audioSeed >>> 0;
      for (let i = 0; i < data.length; i += 1000) {
        s = (s * 1103515245 + 12345) >>> 0;
        data[i] = data[i] + (s / 4294967296 - 0.5) * 1e-7;
      }
      return data;
    };
  } catch (e) {}

  // --- 6. plugins / mimeTypes 非空（无头环境常为空数组）---
  try {
    const fakePlugin = { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer', description: 'Portable Document Format' };
    Object.defineProperty(Navigator.prototype, 'plugins', {
      get: () => Object.assign([fakePlugin], { item: () => fakePlugin, namedItem: () => fakePlugin }),
      configurable: true
    });
  } catch (e) {}

  // --- 7. 通知权限查询的一致性 ---
  try {
    const origQuery = Permissions.prototype.query;
    Permissions.prototype.query = function (params) {
      if (params && params.name === 'notifications') {
        return Promise.resolve({ state: Notification.permission, onchange: null });
      }
      return origQuery.apply(this, arguments);
    };
  } catch (e) {}

  // --- 8. 屏蔽 Playwright 注入留下的痕迹 ---
  try { delete window.__playwright; delete window.__pw_manual; } catch (e) {}
  try {
    Object.keys(window).forEach((k) => {
      if (/^__(playwright|pw)/.test(k)) { try { delete window[k]; } catch (e) {} }
    });
  } catch (e) {}
})();
`;
}
