/**
 * 数据层
 * 单机低频场景，用 JSON 文件足够，不引入数据库依赖。
 * 每次写入整档落盘 + 原子替换，避免半截文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 默认数据目录；可用 TK_DATA_ROOT 覆盖，便于隔离测试或多实例，不影响默认行为
export const DATA_ROOT = process.env.TK_DATA_ROOT
  ? path.resolve(process.env.TK_DATA_ROOT)
  : path.resolve(__dirname, '..', 'data');
export const PROFILE_ROOT = path.join(DATA_ROOT, 'profiles');
export const VIDEO_ROOT = path.join(DATA_ROOT, 'videos');
export const LOG_ROOT = path.join(DATA_ROOT, 'logs');

const DB_FILE = path.join(DATA_ROOT, 'db.json');

// 私信自动回复：配置由 autoreply.js 归一化补全，这里只负责持久化容器
const DEFAULT_AUTO_REPLY = {
  config: {},      // 归一化后的完整配置（首次读取时补全并写回）
  records: [],     // 每个会话只处理一次：去重 + 待发送清单 + 历史记录
  baseline: {},    // { [accountId]: { ids: { convId: preview }, at } }
  stats: { date: '', sent: 0 }
};

const DEFAULT_DB = {
  accounts: [], proxies: [], posts: [], logs: [], converters: [],
  schedules: [], warmupSchedules: [], autoReply: DEFAULT_AUTO_REPLY
};

function ensureDirs() {
  for (const d of [DATA_ROOT, PROFILE_ROOT, VIDEO_ROOT, LOG_ROOT]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

let cache = null;

export function load() {
  ensureDirs();
  if (cache) return cache;
  if (fs.existsSync(DB_FILE)) {
    try {
      cache = { ...DEFAULT_DB, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) };
    } catch {
      cache = structuredClone(DEFAULT_DB);
    }
  } else {
    cache = structuredClone(DEFAULT_DB);
    save();
  }
  if (!Array.isArray(cache.accounts)) cache.accounts = [];
  // 平滑升级：旧库没有定时养号计划时补一个空数组（只写一次）
  if (!Array.isArray(cache.warmupSchedules)) {
    cache.warmupSchedules = [];
    save();
  }
  // 平滑升级：旧库没有私信自动回复容器时补齐（只写一次）
  if (!cache.autoReply || typeof cache.autoReply !== 'object') {
    cache.autoReply = structuredClone(DEFAULT_AUTO_REPLY);
    save();
  }
  if (!Array.isArray(cache.autoReply.records)) { cache.autoReply.records = []; save(); }
  if (!cache.autoReply.baseline || typeof cache.autoReply.baseline !== 'object') {
    cache.autoReply.baseline = {}; save();
  }
  if (!cache.autoReply.stats || typeof cache.autoReply.stats !== 'object') {
    cache.autoReply.stats = { date: '', sent: 0 }; save();
  }
  if (!cache.autoReply.config || typeof cache.autoReply.config !== 'object') {
    cache.autoReply.config = {}; save();
  }
  // 平滑升级：旧数据没有 order 字段时，按现有数组顺序补齐；只写一次，之后不再触发
  if (cache.accounts.some((a) => typeof a.order !== 'number')) {
    cache.accounts.forEach((a, i) => { if (typeof a.order !== 'number') a.order = i; });
    save();
  }
  return cache;
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const syncSleep = (ms) => Atomics.wait(SLEEP_BUF, 0, 0, ms);

/**
 * 整档落盘 + 原子替换。
 * Windows 上杀软/索引会短暂锁住目标文件，rename 偶发 EPERM；
 * 高频写日志时不能因此崩掉整个服务，所以重试，最后兜底直接覆写。
 */
export function save() {
  ensureDirs();
  const tmp = DB_FILE + '.tmp';
  const json = JSON.stringify(cache, null, 2);
  fs.writeFileSync(tmp, json, 'utf8');
  for (let i = 0; i < 5; i++) {
    try {
      fs.renameSync(tmp, DB_FILE);
      return;
    } catch (e) {
      const retryable = e && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY');
      if (!retryable) throw e;
      if (i < 4) syncSleep(20 * (i + 1));
    }
  }
  // 极端情况仍写不进去：退化为直接覆写，保住进程和数据，不用原子性换可用性
  fs.writeFileSync(DB_FILE, json, 'utf8');
  try { fs.unlinkSync(tmp); } catch {}
}

export const newId = (prefix = '') =>
  prefix + crypto.randomBytes(6).toString('hex');

/** 账号种子：一次性生成后永不变更，指纹由它派生 */
export const newSeed = () => crypto.randomBytes(16).toString('hex');

export function addLog(level, msg, accountId = null) {
  const db = load();
  const entry = { t: Date.now(), level, msg, accountId };
  db.logs.push(entry);
  if (db.logs.length > 2000) db.logs.splice(0, db.logs.length - 2000);
  // 同时落一份按天文件，便于事后复盘
  try {
    const day = new Date().toISOString().slice(0, 10);
    fs.appendFileSync(
      path.join(LOG_ROOT, `${day}.log`),
      `${new Date(entry.t).toISOString()} [${level}] ${accountId ? `(${accountId}) ` : ''}${msg}\n`,
      'utf8'
    );
  } catch {}
  save();
  return entry;
}

export const findAccount = (id) => load().accounts.find((a) => a.id === id);
export const findPost = (id) => load().posts.find((p) => p.id === id);
