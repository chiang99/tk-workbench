/**
 * 出口 IP 性质判定（启发式）
 * ---------------------------------------------------------------
 * 单独抽一文件，是因为「浏览器出口自检」和「代理链接导入」两处都要用。
 * 这里只是关键词匹配，覆盖不全 —— 唯一可靠的做法是看 org 的实际主体。
 * 自洽性通过 ≠ IP 干净，这两件事必须分开看。
 */

export const HOSTING_HINTS = [
  'cloud', 'hosting', 'datacenter', 'data center', 'server', 'vps', 'colo',
  'amazon', 'aws', 'google', 'microsoft', 'azure', 'digitalocean', 'linode',
  'vultr', 'ovh', 'hetzner', 'leaseweb', 'contabo', 'alibaba', 'aliyun',
  'tencent', 'oracle', 'akamai', 'cloudflare', 'ntt', 'cogent', 'gtt',
  'level3', 'choopa', 'psychz', 'm247', 'zenlayer', 'packet', 'fdcservers',
  'evoxt', 'hostinger', 'ionos', 'scaleway', 'upcloud', 'kamatera', 'civo',
  'bandwagon', 'racknerd', 'buyvm', 'hosthatch', 'greencloud', 'cloudie',
  'vmiss', 'akkocloud', 'silicloud', 'netcup', 'servarica', 'virtono',
  'cyberjet', 'cyberverse', 'colocrossing', 'frantech', 'ikoula', 'vinahost'
];

/** 命中返回关键词，未命中返回 null */
export function hostingHit(org = '', hostname = '') {
  const o = String(org || '').toLowerCase();
  const h = String(hostname || '').toLowerCase();
  return HOSTING_HINTS.find((k) => o.includes(k) || h.includes(k)) || null;
}
