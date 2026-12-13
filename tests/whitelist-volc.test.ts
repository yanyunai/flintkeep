import { describe, it, expect } from 'vitest';
import { diffVolcSgRules, parseVolcPortRange, toVolcCidr, type VolcSgRule } from '../src/core/whitelist';

const rule = (p: Partial<VolcSgRule>): VolcSgRule => ({
  Direction: 'ingress',
  Protocol: 'tcp',
  PortStart: 22,
  PortEnd: 22,
  Policy: 'accept',
  Priority: 100,
  ...p,
});

describe('toVolcCidr', () => {
  it('裸 IP 补 /32', () => {
    expect(toVolcCidr('203.0.113.7')).toBe('203.0.113.7/32');
  });
  it('已是 CIDR 原样返回', () => {
    expect(toVolcCidr('203.0.113.0/24')).toBe('203.0.113.0/24');
  });
  it('空值返回空串', () => {
    expect(toVolcCidr('')).toBe('');
  });
});

describe('parseVolcPortRange', () => {
  it('单端口', () => {
    expect(parseVolcPortRange('22')).toEqual({ start: 22, end: 22 });
  });
  it('区间', () => {
    expect(parseVolcPortRange('8000-8080')).toEqual({ start: 8000, end: 8080 });
  });
  it('倒序归一', () => {
    expect(parseVolcPortRange('8080-8000')).toEqual({ start: 8000, end: 8080 });
  });
  it('非法值回落全端口', () => {
    expect(parseVolcPortRange('abc')).toEqual({ start: 1, end: 65535 });
  });
  it('越界夹到 1..65535', () => {
    expect(parseVolcPortRange('0-99999')).toEqual({ start: 1, end: 65535 });
  });
});

describe('diffVolcSgRules', () => {
  const ip = '203.0.113.7';

  it('没有规则时授权当前 IP', () => {
    const r = diffVolcSgRules([], [ip], 'tcp', '22');
    expect(r.toAdd).toHaveLength(1);
    expect(r.toAdd[0].CidrIp).toBe('203.0.113.7/32');
    expect(r.toAdd[0].PortStart).toBe(22);
    expect(r.toRevoke).toHaveLength(0);
  });

  it('已是当前 IP 时不重复授权', () => {
    const r = diffVolcSgRules([rule({ CidrIp: '203.0.113.7/32' })], [ip], 'tcp', '22');
    expect(r.toAdd).toHaveLength(0);
    expect(r.toRevoke).toHaveLength(0);
  });

  it('0.0.0.0/0 被收敛成当前 IP：先加新、再撤旧', () => {
    const r = diffVolcSgRules([rule({ CidrIp: '0.0.0.0/0' })], [ip], 'tcp', '22');
    expect(r.toAdd).toHaveLength(1);
    expect(r.toRevoke).toHaveLength(1);
    expect(r.toRevoke[0].CidrIp).toBe('0.0.0.0/0');
  });

  it('不同协议不动', () => {
    const r = diffVolcSgRules([rule({ Protocol: 'udp', CidrIp: '0.0.0.0/0' })], [ip], 'tcp', '22');
    expect(r.toAdd).toHaveLength(1);
    expect(r.toRevoke).toHaveLength(0);
  });

  it('不同端口不动', () => {
    const r = diffVolcSgRules([rule({ PortStart: 80, PortEnd: 80, CidrIp: '0.0.0.0/0' })], [ip], 'tcp', '22');
    expect(r.toRevoke).toHaveLength(0);
  });

  it('引用安全组 / 前缀列表的规则不动', () => {
    const byGroup = rule({ CidrIp: '', SourceGroupId: 'sg-3va4alizbbsao1w7k93xprrni' });
    const byList = rule({ CidrIp: '', PrefixListId: 'pl-123' });
    const r = diffVolcSgRules([byGroup, byList], [ip], 'tcp', '22');
    expect(r.toRevoke).toHaveLength(0);
    expect(r.toAdd).toHaveLength(1);
  });

  it('drop 策略的规则不当作白名单来撤', () => {
    const r = diffVolcSgRules([rule({ Policy: 'drop', CidrIp: '198.51.100.9/32' })], [ip], 'tcp', '22');
    expect(r.toRevoke).toHaveLength(0);
  });

  it('多目标 IP 时只加缺的那条', () => {
    const r = diffVolcSgRules(
      [rule({ CidrIp: '203.0.113.7/32' })],
      ['203.0.113.7', '203.0.113.8'],
      'tcp',
      '22'
    );
    expect(r.toAdd).toHaveLength(1);
    expect(r.toAdd[0].CidrIp).toBe('203.0.113.8/32');
    expect(r.toRevoke).toHaveLength(0);
  });

  it('新增规则带描述和 100 优先级（不抢现有规则）', () => {
    const r = diffVolcSgRules([], [ip], 'tcp', '22');
    expect(r.toAdd[0].Description).toBe('flintkeep-whitelist');
    expect(r.toAdd[0].Priority).toBe(100);
    expect(r.toAdd[0].Policy).toBe('accept');
  });
});