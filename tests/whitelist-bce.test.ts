import { describe, expect, it } from 'vitest';
import { baiduApiHost, diffBaiduSgRules, toBaiduCidr } from '../src/core/whitelist';

/**
 * 百度云白名单：安全组规则不能引用 IP 地址组，只能自己算差集。
 * 这里把「加什么/撤什么」的判定单独测——它决定会不会把业务规则误删。
 */
describe('百度云白名单：CIDR 规范化', () => {
  it('裸 IP 自动补 /32（百度读回就是这个形态，撤销必须一致）', () => {
    expect(toBaiduCidr('203.0.113.7')).toBe('203.0.113.7/32');
    expect(toBaiduCidr(' 203.0.113.7 ')).toBe('203.0.113.7/32');
  });

  it('已经是 CIDR 的保持原样；空值返回空串', () => {
    expect(toBaiduCidr('203.0.113.0/24')).toBe('203.0.113.0/24');
    expect(toBaiduCidr('')).toBe('');
    expect(toBaiduCidr('   ')).toBe('');
  });

  it('Host 按地域拼：bcc.{region}.baidubce.com', () => {
    expect(baiduApiHost('bj')).toBe('bcc.bj.baidubce.com');
    expect(baiduApiHost('gz')).toBe('bcc.gz.baidubce.com');
    expect(baiduApiHost('')).toBe('bcc.bj.baidubce.com');
  });
});

describe('百度云白名单：规则差集', () => {
  const rule = (sourceIp: string, portRange = '22', protocol = 'tcp') => ({
    direction: 'ingress',
    protocol,
    portRange,
    sourceIp,
    sourceGroupId: '',
  });

  it('目标 IP 已在规则里：既不授权也不撤销（幂等）', () => {
    const r = diffBaiduSgRules([rule('203.0.113.7/32')], ['203.0.113.7'], 'tcp', '22');
    expect(r.toAdd.length).toBe(0);
    expect(r.toRevoke.length).toBe(0);
  });

  it('IP 变了：加新的一条、撤旧的那条', () => {
    const r = diffBaiduSgRules([rule('198.51.100.1/32')], ['203.0.113.7'], 'tcp', '22');
    expect(r.toAdd.length).toBe(1);
    expect(r.toAdd[0].sourceIp).toBe('203.0.113.7/32');
    expect(r.toAdd[0].direction).toBe('ingress');
    expect(r.toAdd[0].portRange).toBe('22');
    expect(r.toRevoke.length).toBe(1);
    expect(r.toRevoke[0].sourceIp).toBe('198.51.100.1/32');
  });

  it('不同端口 / 不同协议 / 出站规则 / 安全组来源规则 一律不碰', () => {
    const existing = [
      rule('198.51.100.1/32', '22'), // 同端口旧 IP → 要撤
      rule('198.51.100.1/32', '80'), // 业务端口，不碰
      rule('198.51.100.1/32', '22', 'udp'), // 不同协议，不碰
      { direction: 'egress', protocol: 'tcp', portRange: '22', sourceIp: '', destIp: '0.0.0.0/0', sourceGroupId: '' },
      { direction: 'ingress', protocol: 'tcp', portRange: '22', sourceIp: '', sourceGroupId: 'g-abc' }, // 安全组来源，不碰
    ];
    const r = diffBaiduSgRules(existing as any, ['203.0.113.7'], 'tcp', '22');
    expect(r.toAdd.length).toBe(1);
    expect(r.toRevoke.length).toBe(1);
    expect(r.toRevoke[0].sourceIp).toBe('198.51.100.1/32');
  });

  it('目标多个 IP 时全部补齐；重复目标只加一次', () => {
    const r = diffBaiduSgRules([], ['203.0.113.7', '203.0.113.7', '198.51.100.9'], 'tcp', '22');
    expect(r.toAdd.length).toBe(2);
    expect(r.toAdd.map((x) => x.sourceIp).sort()).toEqual(['198.51.100.9/32', '203.0.113.7/32']);
  });

  it('新授权规则带固定备注，便于在控制台认出来源', () => {
    const r = diffBaiduSgRules([], ['203.0.113.7'], 'tcp', '22');
    expect(r.toAdd[0].remark).toBe('flintkeep-whitelist');
  });
});