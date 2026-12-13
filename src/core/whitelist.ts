import * as crypto from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import * as path from 'path';
import type { Vault } from './vault';
import { detectPublicIp, type DetectOptions } from './ipdetect';
import { aliyunSignature, aliyunEnc, applyBceSignature, volcSigningHeaders } from './proxy';
import { tcloudCall } from './tcloud';

/**
 * 白名单模块（整合 easy_whitelist 的能力，Node 原生实现）：
 * 探测本机公网 IP → 更新云安全组白名单。
 * 凭据直接从保险库取，**不写 env、不落盘、不进命令行**。
 *
 * - 阿里云：ECS 前缀列表（Prefix List）—— 先 DescribePrefixListAttributes 取现有条目，
 *   再 ModifyPrefixList 做「移除旧条目 + 加入当前 IP」的**替换**语义（避免旧 IP 长期滞留白名单）。
 * - 腾讯云：VPC 地址模板（Address Template）—— ModifyAddressTemplateAttribute 的
 *   AddressesExtra 本身就是整体替换，直接传当前 IP 即可。
 */

export type WhitelistProvider = 'aliyun' | 'tencent' | 'baidu' | 'volcengine';

export interface WhitelistBinding {
  id: string;
  name?: string;
  provider: WhitelistProvider;
  /** 云账号资产 id（AK/SK 从保险库取，本表不存任何密钥） */
  assetId: string;
  region: string;
  securityGroupId?: string;
  /** 阿里云：前缀列表 ID */
  prefixListId?: string;
  /** 腾讯云：地址模板 ID */
  addressTemplateId?: string;
  /** 百度云：改哪个端口的来源 IP 规则（默认 tcp / 1-65535） */
  protocol?: string;
  portRange?: string;
  enabled: boolean;
  lastIp?: string;
  lastRunAt?: string;
  lastResult?: 'ok' | 'fail' | 'skipped';
  lastMessage?: string;
  createdAt: string;
  updatedAt: string;
}

/** 绑定存储：只含资源 ID，不含任何密钥 → 普通 JSON 即可 */
export class WhitelistStore {
  private file: string;
  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'whitelist.json');
  }
  private read(): WhitelistBinding[] {
    if (!fs.existsSync(this.file)) return [];
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8')) || [];
    } catch {
      return [];
    }
  }
  private write(list: WhitelistBinding[]) {
    fs.writeFileSync(this.file, JSON.stringify(list, null, 2));
  }
  list(): WhitelistBinding[] {
    return this.read();
  }
  get(id: string): WhitelistBinding | undefined {
    return this.read().find((b) => b.id === id);
  }
  add(input: Omit<WhitelistBinding, 'id' | 'createdAt' | 'updatedAt'>): WhitelistBinding {
    const now = new Date().toISOString();
    const b: WhitelistBinding = { ...input, id: crypto.randomUUID(), createdAt: now, updatedAt: now };
    const list = this.read();
    list.push(b);
    this.write(list);
    return b;
  }
  update(id: string, patch: Partial<WhitelistBinding>): WhitelistBinding | undefined {
    const list = this.read();
    const i = list.findIndex((b) => b.id === id);
    if (i < 0) return undefined;
    list[i] = { ...list[i], ...patch, id, updatedAt: new Date().toISOString() };
    this.write(list);
    return list[i];
  }
  remove(id: string): boolean {
    const list = this.read();
    const kept = list.filter((b) => b.id !== id);
    if (kept.length === list.length) return false;
    this.write(kept);
    return true;
  }

  // ===== 定时调度配置（应用内；系统级定时见 scripts/whitelist_run.ts） =====

  private schedFile(): string {
    return path.join(path.dirname(this.file), 'whitelist_schedule.json');
  }
  getSchedule(): WhitelistSchedule {
    const f = this.schedFile();
    if (!fs.existsSync(f)) return { enabled: false, intervalMinutes: 30 };
    try {
      return { enabled: false, intervalMinutes: 30, ...JSON.parse(fs.readFileSync(f, 'utf8')) };
    } catch {
      return { enabled: false, intervalMinutes: 30 };
    }
  }
  setSchedule(patch: Partial<WhitelistSchedule>): WhitelistSchedule {
    const cur = this.getSchedule();
    const next: WhitelistSchedule = { ...cur, ...patch };
    if (next.intervalMinutes < 1) next.intervalMinutes = 1;
    // 启用时若没有下次运行时间，立即排一次；停用时清空
    if (next.enabled && !next.nextRunAt) next.nextRunAt = Date.now() + next.intervalMinutes * 60000;
    if (!next.enabled) next.nextRunAt = undefined;
    fs.writeFileSync(this.schedFile(), JSON.stringify(next, null, 2));
    return next;
  }
}

export interface WhitelistSchedule {
  enabled: boolean;
  intervalMinutes: number;
  /** 下次运行时间戳（ms）；停用为 undefined */
  nextRunAt?: number;
  lastRunAt?: string;
  lastSummary?: string;
}

// ===== 阿里云 ECS RPC 调用 =====

export interface AliyunRpcOptions {
  accessKeyId: string;
  accessKeySecret: string;
  action: string;
  params?: Record<string, string>;
  version?: string; // 默认 2014-05-26（ECS）
  endpoint?: string; // 默认 ecs.aliyuncs.com；测试可指向本地 echo
  fetcher?: (url: string, init?: any) => Promise<any>;
}

/** 组装阿里云 RPC 公共参数并签名，返回完整 query 串 */
export function buildAliyunRpcQuery(opts: AliyunRpcOptions): string {
  const params: Record<string, string> = {
    Action: opts.action,
    Format: 'JSON',
    Version: opts.version || '2014-05-26',
    AccessKeyId: opts.accessKeyId,
    SignatureMethod: 'HMAC-SHA1',
    SignatureVersion: '1.0',
    SignatureNonce: crypto.randomBytes(12).toString('hex'),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    ...(opts.params || {}),
  };
  const sig = aliyunSignature(params, opts.accessKeySecret, 'GET');
  params['Signature'] = sig;
  return Object.keys(params)
    .sort()
    .map((k) => `${aliyunEnc(k)}=${aliyunEnc(params[k])}`)
    .join('&');
}

export async function aliyunRpcCall(opts: AliyunRpcOptions): Promise<any> {
  const host = opts.endpoint || 'ecs.aliyuncs.com';
  const protocol = host.startsWith('127.0.0.1') || host.startsWith('localhost') ? 'http' : 'https';
  const query = buildAliyunRpcQuery(opts);
  const url = `${protocol}://${host}/?${query}`;
  const fetcher = opts.fetcher || ((globalThis as any).fetch as (u: string, i?: any) => Promise<any>);
  const res = await fetcher(url, { method: 'GET' });
  const text = typeof res?.text === 'function' ? await res.text() : String(res ?? '');
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

export interface AliyunUpdateResult {
  ok: boolean;
  message: string;
  added?: string[];
  removed?: string[];
}

/** 把前缀列表内容替换为当前 IP 列表（移除旧条目，加入新条目） */
export async function aliyunUpdatePrefixList(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  region: string;
  prefixListId: string;
  ips: string[];
  endpoint?: string;
  fetcher?: (url: string, init?: any) => Promise<any>;
}): Promise<AliyunUpdateResult> {
  if (!opts.ips.length) return { ok: false, message: '拒绝以空 IP 列表更新前缀列表' };

  // 1) 取现有条目
  const cur = await aliyunRpcCall({
    accessKeyId: opts.accessKeyId,
    accessKeySecret: opts.accessKeySecret,
    action: 'DescribePrefixListAttributes',
    params: { RegionId: opts.region, PrefixListId: opts.prefixListId },
    endpoint: opts.endpoint,
    fetcher: opts.fetcher,
  });
  const entries: any[] = cur?.Entries?.Entry || [];
  const oldCidrs: string[] = entries.map((e) => e?.Cidr).filter(Boolean);

  const toRemove = oldCidrs.filter((c) => !opts.ips.includes(c));
  const toAdd = opts.ips.filter((ip) => !oldCidrs.includes(ip));

  if (!toRemove.length && !toAdd.length) {
    return { ok: true, message: '前缀列表内容已是最新，无需变更', added: [], removed: [] };
  }

  // 2) 移除旧 + 加入新
  const params: Record<string, string> = { RegionId: opts.region, PrefixListId: opts.prefixListId };
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  toRemove.forEach((c, i) => {
    params[`RemoveEntry.${i + 1}.Cidr`] = c;
  });
  toAdd.forEach((ip, i) => {
    params[`AddEntry.${i + 1}.Cidr`] = ip;
    params[`AddEntry.${i + 1}.Description`] = `flintkeep@${stamp}`;
  });

  const res = await aliyunRpcCall({
    accessKeyId: opts.accessKeyId,
    accessKeySecret: opts.accessKeySecret,
    action: 'ModifyPrefixList',
    params,
    endpoint: opts.endpoint,
    fetcher: opts.fetcher,
  });
  if (res?.Code && res.Code !== 'Success') {
    return { ok: false, message: `阿里云返回错误 ${res.Code}: ${res.Message || ''}`, added: toAdd, removed: toRemove };
  }
  return { ok: true, message: `已更新为 ${opts.ips.join(', ')}`, added: toAdd, removed: toRemove };
}

// ===== 腾讯云 VPC 调用 =====

export async function tencentUpdateTemplate(opts: {
  secretId: string;
  secretKey: string;
  region: string;
  addressTemplateId: string;
  ips: string[];
  endpoint?: string;
  fetcher?: (url: string, init?: any) => Promise<any>;
}): Promise<{ ok: boolean; message: string }> {
  if (!opts.ips.length) return { ok: false, message: '拒绝以空 IP 列表更新地址模板' };
  const r = await tcloudCall({
    secretId: opts.secretId,
    secretKey: opts.secretKey,
    region: opts.region,
    action: 'ModifyAddressTemplateAttribute',
    endpoint: opts.endpoint,
    fetcher: opts.fetcher,
    payload: {
      AddressTemplateId: opts.addressTemplateId,
      // AddressesExtra 为整体替换语义
      AddressesExtra: opts.ips.map((ip) => ({ Address: ip, Description: 'flintkeep' })),
    },
  });
  if (!r.ok) return { ok: false, message: r.error || '腾讯云调用失败' };
  return { ok: true, message: `已更新为 ${opts.ips.join(', ')}` };
}

// ===== 云资源下拉数据（地域 / 白名单目标） =====

/**
 * 地域 ID 与地址模板 ID 都是云上生成的字符串，让用户手填既不知道从哪复制、又极易填错
 * （填错了执行时才报「找不到资源」）。所以这两项一律**下拉选择**：先用账号的 AK/SK
 * 拉取真实列表，用户点一下即可。AK/SK 只在本次请求内使用，不落盘。
 */
export interface CloudOption {
  id: string;
  name: string;
  /** 副标题：如地址模板里现有的 IP，便于确认选的是不是那个模板 */
  desc?: string;
}

/**
 * 腾讯云的地域兜底值。
 * `X-TC-Region` 头为空会被网关拒（`MissingParameter: Region`），
 * 所以任何腾讯云调用都必须带一个合法地域；这里用广州。
 */
export const TC_DEFAULT_REGION = 'ap-guangzhou';

/** 腾讯云地域列表（DescribeRegions） */
export async function tencentListRegions(opts: {
  secretId: string;
  secretKey: string;
  /**
   * 兜底地域。DescribeRegions 本身是全局接口，但腾讯云网关要求 X-TC-Region 头**非空**，
   * 传空串会直接报 `MissingParameter: The request is missing the required parameter Region`（实测）。
   * 传任意合法地域即可，返回的仍是全部地域列表。
   */
  region?: string;
  endpoint?: string;
  fetcher?: (url: string, init?: any) => Promise<any>;
}): Promise<CloudOption[]> {
  const r = await tcloudCall({
    secretId: opts.secretId,
    secretKey: opts.secretKey,
    region: opts.region || TC_DEFAULT_REGION,
    action: 'DescribeRegions',
    payload: {},
    endpoint: opts.endpoint,
    fetcher: opts.fetcher,
  });
  if (!r.ok) throw new Error(r.error || '腾讯云 DescribeRegions 失败');
  const set = r.data?.Response?.RegionSet || [];
  return set.map((x: any) => ({
    id: String(x.Region),
    name: x.RegionName ? `${x.RegionName}（${x.Region}）` : String(x.Region),
  }));
}

/** 腾讯云 VPC 地址模板列表（地域相关，DescribeAddressTemplates） */
export async function tencentListAddressTemplates(opts: {
  secretId: string;
  secretKey: string;
  region: string;
  endpoint?: string;
  fetcher?: (url: string, init?: any) => Promise<any>;
}): Promise<CloudOption[]> {
  const r = await tcloudCall({
    secretId: opts.secretId,
    secretKey: opts.secretKey,
    region: opts.region,
    action: 'DescribeAddressTemplates',
    payload: { Limit: '100' },
    endpoint: opts.endpoint,
    fetcher: opts.fetcher,
  });
  if (!r.ok) throw new Error(r.error || '腾讯云 DescribeAddressTemplates 失败');
  const set = r.data?.Response?.AddressTemplateSet || [];
  return set.map((x: any) => {
    const addrs: string[] = x.AddressSet || [];
    return {
      id: String(x.AddressTemplateId),
      name: x.AddressTemplateName ? `${x.AddressTemplateName}（${x.AddressTemplateId}）` : String(x.AddressTemplateId),
      desc: addrs.length ? `现有 ${addrs.length} 条：${addrs.slice(0, 3).join(', ')}${addrs.length > 3 ? ' …' : ''}` : '（暂无条目）',
    };
  });
}

/** 阿里云地域列表（ECS DescribeRegions） */
export async function aliyunListRegions(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  endpoint?: string;
  fetcher?: (url: string, init?: any) => Promise<any>;
}): Promise<CloudOption[]> {
  const r = await aliyunRpcCall({
    accessKeyId: opts.accessKeyId,
    accessKeySecret: opts.accessKeySecret,
    action: 'DescribeRegions',
    params: {},
    endpoint: opts.endpoint,
    fetcher: opts.fetcher,
  });
  const set = r?.Regions?.Region || [];
  return (Array.isArray(set) ? set : []).map((x: any) => ({
    id: String(x.RegionId),
    name: x.LocalName ? `${x.LocalName}（${x.RegionId}）` : String(x.RegionId),
  }));
}

/** 阿里云前缀列表（地域相关，DescribePrefixLists） */
export async function aliyunListPrefixLists(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  region: string;
  endpoint?: string;
  fetcher?: (url: string, init?: any) => Promise<any>;
}): Promise<CloudOption[]> {
  const r = await aliyunRpcCall({
    accessKeyId: opts.accessKeyId,
    accessKeySecret: opts.accessKeySecret,
    action: 'DescribePrefixLists',
    params: { RegionId: opts.region },
    endpoint: opts.endpoint,
    fetcher: opts.fetcher,
  });
  const set = r?.PrefixLists?.PrefixList || [];
  return (Array.isArray(set) ? set : []).map((x: any) => ({
    id: String(x.PrefixListId),
    name: x.PrefixListName ? `${x.PrefixListName}（${x.PrefixListId}）` : String(x.PrefixListId),
    desc: x.MaxEntries != null ? `最多 ${x.MaxEntries} 条` : undefined,
  }));
}

// ===== 百度云：直接改安全组规则（bce-auth-v1 签名）=====
// 百度云安全组规则**不能引用 IP 地址组**（实测：授权/更新/撤销三份接口文档 ipSet 命中为 0，
// 规则字段只有 sourceIp / sourceGroupId），所以用不了阿里前缀列表、腾讯地址模板那套「改一处处处生效」。
// 这里走「读现网规则 → 算差集 → 先授权新 IP、再撤销旧 IP」，顺序反了会出现白名单空窗。

/** 百度云地域（安全组属 BCC 产品线，Host 形如 bcc.bj.baidubce.com） */
export const BAIDU_REGIONS: CloudOption[] = [
  { id: 'bj', name: '北京' },
  { id: 'gz', name: '广州' },
  { id: 'su', name: '苏州' },
  { id: 'hkg', name: '香港' },
];

export function baiduApiHost(region: string): string {
  return `bcc.${String(region || 'bj').trim()}.baidubce.com`;
}

export interface BaiduSgRule {
  remark?: string;
  direction?: string;
  ethertype?: string;
  portRange?: string;
  protocol?: string;
  sourceGroupId?: string;
  sourceIp?: string;
}

/** 裸 IP → CIDR：百度云读回的是 203.0.113.7/32，撤销时形态必须一致，否则 404 */
export function toBaiduCidr(ip: string): string {
  const v = String(ip || '').trim();
  if (!v) return '';
  return v.includes('/') ? v : `${v}/32`;
}

/**
 * 算「该加什么、该撤什么」。只处理 ingress + 同协议 + 同端口、且来源不是安全组的规则；
 * 业务端口、出站规则一律不碰。
 */
export function diffBaiduSgRules(
  existing: BaiduSgRule[],
  desiredIps: string[],
  protocol: string,
  portRange: string
): { toAdd: BaiduSgRule[]; toRevoke: BaiduSgRule[] } {
  const want = new Set(desiredIps.map(toBaiduCidr).filter(Boolean));
  const proto = String(protocol || 'tcp').toLowerCase();
  const range = String(portRange || '1-65535');
  const sameScope = (r: BaiduSgRule) =>
    String(r.direction || '').toLowerCase() === 'ingress' &&
    String(r.protocol || '').toLowerCase() === proto &&
    String(r.portRange || '') === range &&
    !String(r.sourceGroupId || '').trim();
  const mine = existing.filter(sameScope);
  const have = new Set(mine.map((r) => String(r.sourceIp || '').trim()));
  const toRevoke = mine.filter((r) => !want.has(String(r.sourceIp || '').trim()));
  const toAdd: BaiduSgRule[] = [];
  for (const ip of want) {
    if (have.has(ip)) continue;
    toAdd.push({
      remark: 'flintkeep-whitelist',
      direction: 'ingress',
      ethertype: 'IPv4',
      portRange: range,
      protocol: proto,
      sourceIp: ip,
      sourceGroupId: '',
    });
  }
  return { toAdd, toRevoke };
}

/** BCE 签名的 HTTPS 调用（不用 fetch：设置 content-length 会被 undici 拦） */
async function baiduCall(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  region: string;
  method: string;
  path: string;
  body?: any;
}): Promise<any> {
  const url = new URL(`https://${baiduApiHost(opts.region)}${opts.path}`);
  const headers: Record<string, string> = { host: url.host, 'content-type': 'application/json;charset=utf-8' };
  applyBceSignature(
    { accessKeyId: opts.accessKeyId, secretAccessKey: opts.accessKeySecret },
    opts.method,
    url,
    headers
  );
  const payload = opts.body ? Buffer.from(JSON.stringify(opts.body)) : undefined;
  if (payload) headers['content-length'] = String(payload.length);
  const res = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = https.request(url, { method: opts.method, headers }, (r) => {
      let t = '';
      r.setEncoding('utf8');
      r.on('data', (d) => (t += d));
      r.on('end', () => resolve({ status: r.statusCode || 0, text: t }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
  if (res.status >= 400) {
    let reason = res.text.slice(0, 200);
    try {
      const j = JSON.parse(res.text);
      reason = j.message || j.code || reason;
    } catch {
      /* 非 JSON 错误体，保留原文 */
    }
    throw new Error(`${opts.method} ${opts.path.split('?')[0]} → HTTP ${res.status} ${reason}`);
  }
  if (!res.text) return null;
  try {
    return JSON.parse(res.text);
  } catch {
    return { raw: res.text };
  }
}

/** 拉某地域下的安全组（绑定表单的目标下拉用） */
export async function baiduListSecurityGroups(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  region: string;
}): Promise<CloudOption[]> {
  const j = await baiduCall({
    ...opts,
    method: 'GET',
    path: `/v2/securityGroup?region=${encodeURIComponent(opts.region)}&maxKeys=100`,
  });
  const list = Array.isArray(j?.securityGroups) ? j.securityGroups : [];
  return list.map((g: any) => ({
    id: String(g.id),
    name: String(g.name || g.id),
    desc: g.desc ? String(g.desc) : undefined,
  }));
}

/** 同步一个安全组：把该协议/端口的来源 IP 收敛到当前公网 IP（先加后删） */
export async function baiduUpdateSecurityGroup(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  region: string;
  securityGroupId: string;
  ips: string[];
  protocol?: string;
  portRange?: string;
}): Promise<{ ok: boolean; message: string }> {
  const protocol = String(opts.protocol || 'tcp').trim().toLowerCase() || 'tcp';
  const portRange = String(opts.portRange || '1-65535').trim() || '1-65535';
  const sgPath = `/v2/securityGroup/${encodeURIComponent(opts.securityGroupId)}`;
  const sg = await baiduCall({ ...opts, method: 'GET', path: sgPath });
  const existing: BaiduSgRule[] = Array.isArray(sg?.rules) ? sg.rules : [];
  const { toAdd, toRevoke } = diffBaiduSgRules(existing, opts.ips, protocol, portRange);

  let added = 0;
  for (const rule of toAdd) {
    await baiduCall({ ...opts, method: 'PUT', path: `${sgPath}?authorizeRule`, body: { rule } });
    added += 1;
  }

  let revoked = 0;
  try {
    for (const rule of toRevoke) {
      // 撤销要带读回的原始六元组，删字段会 404
      const body = {
        rule: {
          remark: rule.remark || '',
          direction: rule.direction || 'ingress',
          portRange: rule.portRange || portRange,
          protocol: rule.protocol || protocol,
          sourceIp: rule.sourceIp || '',
          sourceGroupId: rule.sourceGroupId || '',
        },
      };
      await baiduCall({ ...opts, method: 'PUT', path: `${sgPath}?revokeRule`, body });
      revoked += 1;
    }
  } catch (e) {
    // 已经加上新 IP、但旧规则没撤掉：安全组只会被放宽，必须说清楚而不是报成功
    return {
      ok: false,
      message: `已授权 ${added} 条，但撤销旧规则失败：${(e as Error).message}（白名单已放宽，请到控制台人工清理）`,
    };
  }

  if (!added && !revoked) {
    return { ok: true, message: `安全组已是当前 IP（${opts.ips.join(', ')}），无需变更` };
  }
  return { ok: true, message: `已授权 ${added} 条、撤销 ${revoked} 条（${protocol}/${portRange}）` };
}

// ===== 火山引擎（volcengine）=====
// 与百度同一套思路：安全组规则按「协议 + 端口 + 来源 CIDR」收敛。火山规则是五元组
// （SecurityGroupId + Protocol + PortStart/PortEnd + CidrIp + Policy），撤销按同样五元组匹配，
// 所以先授权当前 IP、读回确认后再撤销旧 IP。Authorize/Revoke 都是异步任务，
// 返回 200 只代表受理——必须读回确认，否则撤销旧规则会造成白名单空窗。

export const VOLC_REGIONS: CloudOption[] = [
  { id: 'cn-beijing', name: '华北·北京' },
  { id: 'cn-shanghai', name: '华东·上海' },
  { id: 'cn-guangzhou', name: '华南·广州' },
];

/** 火山 OpenAPI 统一入口（service 走签名 scope，不用子域名） */
export function volcApiHost(): string {
  return 'open.volcengineapi.com';
}

export interface VolcSgRule {
  SecurityGroupRuleId?: string;
  Direction?: string;
  Protocol?: string;
  PortStart?: number;
  PortEnd?: number;
  CidrIp?: string;
  SourceGroupId?: string;
  PrefixListId?: string;
  Policy?: string;
  Priority?: number;
  Description?: string;
}

/** 裸 IP → CIDR：火山读回的是 203.0.113.7/32，撤销时形态要一致 */
export function toVolcCidr(ip: string): string {
  const v = String(ip || '').trim();
  if (!v) return '';
  return v.includes('/') ? v : `${v}/32`;
}

/** 「22」「22-22」「1-65535」→ 端口区间；非法值按全端口处理并夹在 1..65535 */
export function parseVolcPortRange(range: string): { start: number; end: number } {
  const m = /^\s*(\d{1,5})(?:\s*-\s*(\d{1,5}))?\s*$/.exec(String(range || ''));
  if (!m) return { start: 1, end: 65535 };
  const clamp = (n: number) => Math.max(1, Math.min(65535, n));
  const a = clamp(Number(m[1]));
  const b = m[2] ? clamp(Number(m[2])) : a;
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

/**
 * 算「该加什么、该撤什么」。只处理 ingress + accept + 同协议 + 同端口、来源是 CIDR 的规则；
 * 引用安全组/前缀列表的规则、出站规则、业务端口一律不碰。
 */
export function diffVolcSgRules(
  existing: VolcSgRule[],
  desiredIps: string[],
  protocol: string,
  portRange: string
): { toAdd: VolcSgRule[]; toRevoke: VolcSgRule[] } {
  const { start, end } = parseVolcPortRange(portRange);
  const proto = String(protocol || 'tcp').toLowerCase() || 'tcp';
  const want = new Set(desiredIps.map(toVolcCidr).filter(Boolean));
  const sameScope = (r: VolcSgRule) =>
    String(r.Direction || 'ingress').toLowerCase() === 'ingress' &&
    String(r.Protocol || '').toLowerCase() === proto &&
    Number(r.PortStart) === start &&
    Number(r.PortEnd) === end &&
    String(r.Policy || 'accept').toLowerCase() === 'accept' &&
    !String(r.SourceGroupId || '').trim() &&
    !String(r.PrefixListId || '').trim();
  const mine = existing.filter(sameScope);
  const have = new Set(mine.map((r) => String(r.CidrIp || '').trim()));
  const toRevoke = mine.filter((r) => !want.has(String(r.CidrIp || '').trim()));
  const toAdd: VolcSgRule[] = [];
  for (const cidr of want) {
    if (have.has(cidr)) continue;
    toAdd.push({
      CidrIp: cidr,
      Protocol: proto,
      PortStart: start,
      PortEnd: end,
      Policy: 'accept',
      Priority: 100,
      Description: 'flintkeep-whitelist',
    });
  }
  return { toAdd, toRevoke };
}

/** 火山 OpenAPI 调用：GET + query，签名一律用 vpc 服务（安全组属于私有网络） */
async function volcCall(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  region: string;
  action: string;
  query?: Record<string, string>;
}): Promise<any> {
  const url = new URL(`https://${volcApiHost()}/`);
  url.searchParams.set('Action', opts.action);
  url.searchParams.set('Version', '2020-04-01');
  url.searchParams.set('Region', opts.region);
  for (const [k, v] of Object.entries(opts.query || {})) url.searchParams.set(k, String(v));
  const headers = volcSigningHeaders({
    accessKeyId: opts.accessKeyId,
    secretAccessKey: opts.accessKeySecret,
    region: opts.region,
    service: 'vpc',
    method: 'GET',
    target: url,
  });
  const res = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = https.request(url, { method: 'GET', headers }, (r) => {
      let t = '';
      r.setEncoding('utf8');
      r.on('data', (d) => (t += d));
      r.on('end', () => resolve({ status: r.statusCode || 0, text: t }));
    });
    req.on('error', reject);
    req.end();
  });
  if (res.status >= 400) {
    let reason = res.text.slice(0, 200);
    try {
      const j = JSON.parse(res.text);
      const e = j?.ResponseMetadata?.Error;
      reason = e?.Message || e?.Code || reason;
    } catch {
      /* 非 JSON 错误体，保留原文 */
    }
    throw new Error(`${opts.action} → HTTP ${res.status} ${reason}`);
  }
  if (!res.text) return null;
  try {
    return JSON.parse(res.text);
  } catch {
    return { raw: res.text };
  }
}

async function volcIngressRules(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  region: string;
  securityGroupId: string;
}): Promise<VolcSgRule[]> {
  const j = await volcCall({
    accessKeyId: opts.accessKeyId,
    accessKeySecret: opts.accessKeySecret,
    region: opts.region,
    action: 'DescribeSecurityGroupAttributes',
    query: { SecurityGroupId: opts.securityGroupId },
  });
  const perms = Array.isArray(j?.Result?.Permissions) ? (j.Result.Permissions as VolcSgRule[]) : [];
  return perms.filter((p) => String(p.Direction || 'ingress').toLowerCase() === 'ingress');
}

/** 拉某地域下的安全组（绑定表单的目标下拉用） */
export async function volcListSecurityGroups(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  region: string;
}): Promise<CloudOption[]> {
  const j = await volcCall({
    accessKeyId: opts.accessKeyId,
    accessKeySecret: opts.accessKeySecret,
    region: opts.region,
    action: 'DescribeSecurityGroups',
    query: { MaxResults: '100' },
  });
  const list = Array.isArray(j?.Result?.SecurityGroups) ? j.Result.SecurityGroups : [];
  return list.map((g: any) => ({
    id: String(g.SecurityGroupId),
    name: String(g.SecurityGroupName || g.SecurityGroupId),
    desc: g.Description ? String(g.Description) : undefined,
  }));
}

/** 收敛一个安全组：先授权当前 IP → 读回确认 → 再撤销旧规则 */
export async function volcUpdateSecurityGroup(opts: {
  accessKeyId: string;
  accessKeySecret: string;
  region: string;
  securityGroupId: string;
  ips: string[];
  protocol?: string;
  portRange?: string;
}): Promise<{ ok: boolean; message: string }> {
  const protocol = String(opts.protocol || 'tcp').trim().toLowerCase() || 'tcp';
  const portRange = String(opts.portRange || '1-65535').trim() || '1-65535';
  const base = { accessKeyId: opts.accessKeyId, accessKeySecret: opts.accessKeySecret, region: opts.region };
  const want = new Set(opts.ips.map(toVolcCidr).filter(Boolean));

  const existing = await volcIngressRules({ ...base, securityGroupId: opts.securityGroupId });
  const { toAdd, toRevoke } = diffVolcSgRules(existing, opts.ips, protocol, portRange);

  let added = 0;
  for (const rule of toAdd) {
    await volcCall({
      ...base,
      action: 'AuthorizeSecurityGroupIngress',
      query: {
        SecurityGroupId: opts.securityGroupId,
        Protocol: String(rule.Protocol),
        PortStart: String(rule.PortStart),
        PortEnd: String(rule.PortEnd),
        CidrIp: String(rule.CidrIp),
        Policy: 'accept',
        Priority: String(rule.Priority),
        Description: String(rule.Description || 'flintkeep-whitelist'),
      },
    });
    added += 1;
  }

  if (added) {
    let seen = false;
    for (let i = 0; i < 5 && !seen; i++) {
      await new Promise((r) => setTimeout(r, 1200));
      const now = await volcIngressRules({ ...base, securityGroupId: opts.securityGroupId });
      seen = now.some((r) => want.has(String(r.CidrIp || '').trim()));
    }
    if (!seen) {
      return {
        ok: false,
        message: `已提交 ${added} 条授权，但读回未确认落地（异步任务可能仍在执行）；为避免白名单空窗，未撤销旧规则，请稍后核对`,
      };
    }
  }

  let revoked = 0;
  try {
    for (const rule of toRevoke) {
      await volcCall({
        ...base,
        action: 'RevokeSecurityGroupIngress',
        query: {
          SecurityGroupId: opts.securityGroupId,
          Protocol: String(rule.Protocol || protocol),
          PortStart: String(rule.PortStart),
          PortEnd: String(rule.PortEnd),
          CidrIp: String(rule.CidrIp || ''),
          Policy: 'accept',
          Priority: String(rule.Priority ?? 100),
        },
      });
      revoked += 1;
    }
  } catch (e) {
    return {
      ok: false,
      message: `已授权 ${added} 条，但撤销旧规则失败：${(e as Error).message}（白名单已放宽，请到控制台人工清理）`,
    };
  }

  if (!added && !revoked) {
    return { ok: true, message: `安全组已是当前 IP（${opts.ips.join(', ')}），无需变更` };
  }
  return { ok: true, message: `已授权 ${added} 条、撤销 ${revoked} 条（${protocol}/${portRange}）` };
}

/** 统一入口：按厂商拉「地域 + 白名单目标」下拉数据；region 为空则只拉地域 */
export async function listWhitelistOptions(opts: {
  provider: WhitelistProvider;
  accessKeyId: string;
  accessKeySecret: string;
  region?: string;
  /** 账号资产上填的地域，用作拉取地域列表时的兜底 */
  fallbackRegion?: string;
}): Promise<{ regions: CloudOption[]; targets: CloudOption[] }> {
  if (opts.provider === 'volcengine') {
    const targets = opts.region
      ? await volcListSecurityGroups({
          accessKeyId: opts.accessKeyId,
          accessKeySecret: opts.accessKeySecret,
          region: opts.region,
        })
      : [];
    return { regions: VOLC_REGIONS, targets };
  }
  if (opts.provider === 'tencent') {
    const regions = await tencentListRegions({
      secretId: opts.accessKeyId,
      secretKey: opts.accessKeySecret,
      region: opts.region || opts.fallbackRegion || TC_DEFAULT_REGION,
    });
    const targets = opts.region
      ? await tencentListAddressTemplates({
          secretId: opts.accessKeyId,
          secretKey: opts.accessKeySecret,
          region: opts.region,
        })
      : [];
    return { regions, targets };
  }
  if (opts.provider === 'baidu') {
    // 百度云地域是固定短码（bj/gz/su/hkg），不需要额外调接口
    const targets = opts.region
      ? await baiduListSecurityGroups({
          accessKeyId: opts.accessKeyId,
          accessKeySecret: opts.accessKeySecret,
          region: opts.region,
        })
      : [];
    return { regions: BAIDU_REGIONS, targets };
  }
  const regions = await aliyunListRegions({
    accessKeyId: opts.accessKeyId,
    accessKeySecret: opts.accessKeySecret,
  });
  const targets = opts.region
    ? await aliyunListPrefixLists({
        accessKeyId: opts.accessKeyId,
        accessKeySecret: opts.accessKeySecret,
        region: opts.region,
      })
    : [];
  return { regions, targets };
}

// ===== 执行一个绑定 =====

export interface RunResult {
  bindingId: string;
  provider: WhitelistProvider;
  ok: boolean;
  skipped?: boolean;
  ip?: string;
  ips?: string[];
  message: string;
}

/** 执行单个白名单绑定：探测 IP → 与上次比对（相同则跳过，避免打满 API）→ 调云 API → 审计 */
export async function runBinding(
  vault: Vault,
  store: WhitelistStore,
  binding: WhitelistBinding,
  opts: { detect?: DetectOptions; force?: boolean } = {}
): Promise<RunResult> {
  const finish = (r: RunResult) => {
    store.update(binding.id, {
      lastRunAt: new Date().toISOString(),
      lastResult: r.skipped ? 'skipped' : r.ok ? 'ok' : 'fail',
      lastMessage: r.message,
      lastIp: r.ip,
    });
    vault.logWhitelistRun({
      bindingId: binding.id,
      provider: binding.provider,
      assetId: binding.assetId,
      region: binding.region,
      target: binding.prefixListId || binding.addressTemplateId,
      ok: r.ok,
      skipped: !!r.skipped,
      ips: r.ips || [],
      message: r.message,
    });
    return r;
  };

  if (!binding.enabled) {
    return finish({ bindingId: binding.id, provider: binding.provider, ok: false, skipped: true, message: '该绑定已停用' });
  }

  // 凭据从保险库取（含审计）；不写 env、不落盘
  const asset = vault.get(binding.assetId);
  if (!asset) {
    return finish({ bindingId: binding.id, provider: binding.provider, ok: false, message: '云账号资产不存在' });
  }

  let ips: string[] = [];
  try {
    ips = await detectPublicIp(opts.detect);
  } catch (e) {
    return finish({ bindingId: binding.id, provider: binding.provider, ok: false, message: '探测公网 IP 失败: ' + (e as Error).message });
  }
  if (!ips.length) {
    return finish({ bindingId: binding.id, provider: binding.provider, ok: false, message: '未探测到公网 IP' });
  }

  // IP 未变化则不调 API（云 API 有 QPS 限制）
  if (!opts.force && binding.lastIp && binding.lastIp === ips[0]) {
    return finish({
      bindingId: binding.id,
      provider: binding.provider,
      ok: true,
      skipped: true,
      ip: ips[0],
      ips,
      message: `IP 未变化（${ips[0]}），跳过调用`,
    });
  }

  const ak = asset.accessKeyId || '';
  const sk = asset.secretAccessKey || '';
  if (!ak || !sk) {
    return finish({ bindingId: binding.id, provider: binding.provider, ok: false, message: '该云账号资产缺少 AccessKey' });
  }

  // 单个绑定的网络/API 异常不应中断整批执行，统一收敛为失败结果
  if (binding.provider === 'aliyun') {
    if (!binding.prefixListId) {
      return finish({ bindingId: binding.id, provider: binding.provider, ok: false, message: '缺少前缀列表 ID (prefixListId)' });
    }
    try {
      const r = await aliyunUpdatePrefixList({
        accessKeyId: ak,
        accessKeySecret: sk,
        region: binding.region,
        prefixListId: binding.prefixListId,
        ips,
      });
      return finish({ bindingId: binding.id, provider: binding.provider, ok: r.ok, ip: ips[0], ips, message: r.message });
    } catch (e) {
      return finish({ bindingId: binding.id, provider: binding.provider, ok: false, ips, message: '调用阿里云失败: ' + (e as Error).message });
    }
  }

  if (binding.provider === 'baidu') {
    if (!binding.securityGroupId) {
      return finish({ bindingId: binding.id, provider: binding.provider, ok: false, message: '缺少安全组 ID (securityGroupId)' });
    }
    if (!binding.region) {
      return finish({ bindingId: binding.id, provider: binding.provider, ok: false, message: '缺少地域（region），百度云调用必须指定地域' });
    }
    try {
      const r = await baiduUpdateSecurityGroup({
        accessKeyId: ak,
        accessKeySecret: sk,
        region: binding.region,
        securityGroupId: binding.securityGroupId,
        ips,
        protocol: binding.protocol,
        portRange: binding.portRange,
      });
      return finish({ bindingId: binding.id, provider: binding.provider, ok: r.ok, ip: ips[0], ips, message: r.message });
    } catch (e) {
      return finish({ bindingId: binding.id, provider: binding.provider, ok: false, ips, message: '调用百度云失败: ' + (e as Error).message });
    }
  }

  if (binding.provider === 'volcengine') {
    if (!binding.securityGroupId) {
      return finish({ bindingId: binding.id, provider: binding.provider, ok: false, message: '缺少安全组 ID (securityGroupId)' });
    }
    if (!binding.region) {
      return finish({ bindingId: binding.id, provider: binding.provider, ok: false, message: '缺少地域（region），火山引擎调用必须指定地域' });
    }
    try {
      const r = await volcUpdateSecurityGroup({
        accessKeyId: ak,
        accessKeySecret: sk,
        region: binding.region,
        securityGroupId: binding.securityGroupId,
        ips,
        protocol: binding.protocol,
        portRange: binding.portRange,
      });
      return finish({ bindingId: binding.id, provider: binding.provider, ok: r.ok, ip: ips[0], ips, message: r.message });
    } catch (e) {
      return finish({ bindingId: binding.id, provider: binding.provider, ok: false, ips, message: '调用火山引擎失败: ' + (e as Error).message });
    }
  }

  // tencent
  if (!binding.addressTemplateId) {
    return finish({ bindingId: binding.id, provider: binding.provider, ok: false, message: '缺少地址模板 ID (addressTemplateId)' });
  }
  // 腾讯云网关要求 X-TC-Region 非空，空地域会被拒（MissingParameter: Region）——
  // 与其抛一个看不懂的云错误，不如在这里直接说清楚缺什么
  if (!binding.region) {
    return finish({ bindingId: binding.id, provider: binding.provider, ok: false, message: '缺少地域（region），腾讯云调用必须指定地域' });
  }
  try {
    const r = await tencentUpdateTemplate({
      secretId: ak,
      secretKey: sk,
      region: binding.region,
      addressTemplateId: binding.addressTemplateId,
      ips,
    });
    return finish({ bindingId: binding.id, provider: binding.provider, ok: r.ok, ip: ips[0], ips, message: r.message });
  } catch (e) {
    return finish({ bindingId: binding.id, provider: binding.provider, ok: false, ips, message: '调用腾讯云失败: ' + (e as Error).message });
  }
}

/** 执行全部启用中的绑定 */
export async function runAll(
  vault: Vault,
  store: WhitelistStore,
  opts: { detect?: DetectOptions; force?: boolean; onlyId?: string } = {}
): Promise<RunResult[]> {
  const list = store.list().filter((b) => (opts.onlyId ? b.id === opts.onlyId : b.enabled));
  const out: RunResult[] = [];
  for (const b of list) {
    try {
      out.push(await runBinding(vault, store, b, opts));
    } catch (e) {
      // 兜底：任何未预期异常也只让该条失败，不影响其余绑定
      out.push({ bindingId: b.id, provider: b.provider, ok: false, message: '执行异常: ' + (e as Error).message });
    }
  }
  return out;
}
