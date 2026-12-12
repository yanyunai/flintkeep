import { describe, expect, it } from 'vitest';
import {
  aliyunEnc,
  aliyunSignature,
  applyAliyunSignature,
  applyAwsSignature,
  applyBceSignature,
  awsCanonicalRequest,
  bceAuthStringPrefix,
  bceCanonicalRequest,
  bceSignature,
  bceSigningKey,
  buildProxyInjection,
  signingKey,
} from '../src/core/proxy';

/**
 * 代理签名与注入：Agent 拿不到真实密钥，全靠这里的签名/注入正确。
 * 断言尽量落在「可独立复算」的性质上（同一输入同一结果、换密钥结果就变、规范串结构），
 * 不去硬编码一串连自己都不知道怎么来的 base64。
 */
describe('阿里云 RPC 签名', () => {
  it('百分号编码：空格、星号、感叹号都要转，波浪号保留', () => {
    expect(aliyunEnc('a b')).toBe('a%20b');
    expect(aliyunEnc('*')).toBe('%2A');
    expect(aliyunEnc('~')).toBe('~');
    expect(aliyunEnc('!')).toBe('%21');
    expect(aliyunEnc("'")).toBe('%27');
  });

  it('同一组参数结果稳定，与键顺序无关；换密钥/换方法结果就变', () => {
    const p1 = { Action: 'DescribeRegions', Timestamp: '2026-01-01T00:00:00Z', AccessKeyId: 'AK1' };
    const p2 = { AccessKeyId: 'AK1', Timestamp: '2026-01-01T00:00:00Z', Action: 'DescribeRegions' };
    const base = aliyunSignature(p1, 'SK1');
    expect(aliyunSignature(p2, 'SK1')).toBe(base);
    expect(aliyunSignature(p1, 'SK2') === base).toBe(false);
    expect(aliyunSignature(p1, 'SK1', 'POST') === base).toBe(false);
  });

  it('写回 URL 的 Signature 可由 URL 参数复算出来（签名与参数一致）', () => {
    const asset = { accessKeyId: 'AKx', secretAccessKey: 'SKx', cloudVersion: '2014-05-26' };
    const url = new URL('https://ecs.aliyuncs.com/?Action=DescribeRegions');
    applyAliyunSignature(asset, 'GET', url);

    expect(url.searchParams.get('AccessKeyId')).toBe('AKx');
    expect(url.searchParams.get('SignatureMethod')).toBe('HMAC-SHA1');
    expect(!!url.searchParams.get('SignatureNonce')).toBe(true);
    expect(!!url.searchParams.get('Timestamp')).toBe(true);

    const params: Record<string, string> = {};
    for (const [k, v] of url.searchParams.entries()) if (k !== 'Signature') params[k] = v;
    expect(aliyunSignature(params, 'SKx', 'GET')).toBe(url.searchParams.get('Signature'));
  });
});

describe('AWS SigV4', () => {
  it('派生签名密钥对日期/区域/服务敏感', () => {
    const k1 = signingKey('secret', '20260101', 'us-east-1', 's3');
    const k2 = signingKey('secret', '20260102', 'us-east-1', 's3');
    const k3 = signingKey('secret', '20260101', 'ap-east-1', 's3');
    expect(k1.length).toBe(32);
    expect(k1.equals(k2)).toBe(false);
    expect(k1.equals(k3)).toBe(false);
  });

  it('规范请求串按「方法/路径/查询/头/签名头/载荷哈希」拼装，载荷参与哈希', () => {
    const url = new URL('https://bucket.s3.amazonaws.com/a/b?b=2&a=1');
    const headers = { host: url.host, 'x-amz-date': '20260101T000000Z' };
    const cr = awsCanonicalRequest('GET', url, headers, '');
    const parts = cr.split('\n');
    expect(parts[0]).toBe('GET');
    expect(parts[1]).toBe('/a/b');
    expect(parts[2]).toBe('a=1&b=2'); // 查询必须排序
    expect(parts.includes('a=1&b=2')).toBe(true);

    const cr2 = awsCanonicalRequest('GET', url, headers, 'body');
    expect(cr2 === cr).toBe(false);
  });

  it('注入后 Authorization 带凭据范围与签名头清单', () => {
    const asset = { accessKeyId: 'AK', secretAccessKey: 'SK', region: 'ap-shanghai', cloudService: 's3' };
    const url = new URL('https://bucket.s3.ap-shanghai.amazonaws.com/key');
    const headers: Record<string, string> = {};
    applyAwsSignature(asset, 'GET', url, headers, '');
    expect(headers['x-amz-date'].length > 0).toBe(true);
    expect(headers.Authorization.includes('AWS4-HMAC-SHA256 Credential=AK/')).toBe(true);
    expect(headers.Authorization.includes('SignedHeaders=host;x-amz-content-sha256;x-amz-date')).toBe(true);
    expect(headers.Authorization.includes('ap-shanghai/s3/aws4_request')).toBe(true);
  });
});

describe('代理注入', () => {
  it('header 模式：默认加 Bearer，自定义头名则原样放密钥', () => {
    // primarySecret 按资产类型取密钥：这里用 api_key，别用没有 type 的对象
    const bearer = buildProxyInjection({ type: 'api_key', secret: 'S', proxyInject: { mode: 'header' } });
    expect(bearer.headers.Authorization).toBe('Bearer S');

    const custom = buildProxyInjection({ type: 'api_key', secret: 'S', proxyInject: { mode: 'header', headerName: 'X-Api-Key' } });
    expect(custom.headers['X-Api-Key']).toBe('S');
  });

  it('basic 模式：base64(user:secret)', () => {
    const r = buildProxyInjection({ type: 'api_key', secret: 'S', username: 'u', proxyInject: { mode: 'basic' } });
    expect(r.headers.Authorization).toBe('Basic ' + Buffer.from('u:S').toString('base64'));
  });

  it('baota 模式：request_time + request_token（md5(md5(token)+time)）', () => {
    const r = buildProxyInjection({ type: 'baota', baotaApiKey: 'BT', proxyInject: { mode: 'baota' } });
    const time = Number(r.query.request_time);
    expect(Number.isFinite(time)).toBe(true);
    expect(r.query.request_token.length).toBe(32);
  });

  it('没有 proxyInject 配置时不注入任何东西', () => {
    const r = buildProxyInjection({ type: 'api_key', secret: 'S' });
    expect(Object.keys(r.headers).length).toBe(0);
    expect(Object.keys(r.query).length).toBe(0);
  });
});

/**
 * 百度 BCE：直接用官方文档《生成认证字符串》里的完整示例做向量。
 * 来源 https://cloud.baidu.com/doc/Reference/s/njwvz1yfu「认证字符串示例」一节：
 * AK=aaaa…、SK=bbbb…、时间 2015-04-27T08:23:49Z、有效期 1800，
 * 期望 SigningKey 1d5ce5f4… 、Signature d74a0436… 都与文档逐字一致。
 * 有这组向量就不靠「自己算的自己信」了。
 */
describe('百度 BCE 签名', () => {
  const AK = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const SK = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const TS = '2015-04-27T08:23:49Z';

  it('CanonicalRequest 与官方示例逐字一致（含 query 排序、header 值 UriEncode）', () => {
    const url = new URL('https://bj.bcebos.com/v1/test/myfolder/readme.txt?partNumber=9&uploadId=a44cc9bab11cbd156984767aad637851');
    const headers: Record<string, string> = {
      host: 'bj.bcebos.com',
      'content-length': '8',
      'content-md5': 'NFzcPqhviddjRNnSOGo4rw==',
      'content-type': 'text/plain',
      'x-bce-date': TS,
    };
    const signed = ['content-length', 'content-md5', 'content-type', 'host', 'x-bce-date'];
    const cr = bceCanonicalRequest('PUT', url, headers, signed);
    const expected = [
      'PUT',
      '/v1/test/myfolder/readme.txt',
      'partNumber=9&uploadId=a44cc9bab11cbd156984767aad637851',
      'content-length:8',
      'content-md5:NFzcPqhviddjRNnSOGo4rw%3D%3D',
      'content-type:text%2Fplain',
      'host:bj.bcebos.com',
      'x-bce-date:2015-04-27T08%3A23%3A49Z',
    ].join('\n');
    expect(cr).toBe(expected);
  });

  it('SigningKey 与 Signature 命中官方向量', () => {
    const prefix = bceAuthStringPrefix(AK, TS, 1800);
    expect(prefix).toBe(`bce-auth-v1/${AK}/${TS}/1800`);
    const sk = bceSigningKey(SK, prefix);
    expect(sk).toBe('1d5ce5f464064cbee060330d973218821825ac6952368a482a592e6615aef479');

    const url = new URL('https://bj.bcebos.com/v1/test/myfolder/readme.txt?partNumber=9&uploadId=a44cc9bab11cbd156984767aad637851');
    const headers: Record<string, string> = {
      host: 'bj.bcebos.com',
      'content-length': '8',
      'content-md5': 'NFzcPqhviddjRNnSOGo4rw==',
      'content-type': 'text/plain',
      'x-bce-date': TS,
    };
    const cr = bceCanonicalRequest('PUT', url, headers, ['content-length', 'content-md5', 'content-type', 'host', 'x-bce-date']);
    expect(bceSignature(sk, cr)).toBe('d74a04362e6a848f5b39b15421cb449427f419c95a480fd6b8cf9fc783e2999e');
  });

  it('注入时只签 host;x-bce-date，Authorization 三段格式正确且可按同一规范复算', () => {
    const asset = { accessKeyId: AK, secretAccessKey: SK };
    const url = new URL('https://bcc.bj.baidubce.com/v2/instance?marker=x&maxKeys=10');
    const headers: Record<string, any> = {};
    applyBceSignature(asset, 'GET', url, headers, { timestamp: TS });
    expect(headers['x-bce-date']).toBe(TS);
    expect(headers.host).toBe('bcc.bj.baidubce.com');
    const parts = String(headers.Authorization).split('/');
    // bce-auth-v1 / ak / ts / 1800 / host;x-bce-date / signature
    expect(parts[0]).toBe('bce-auth-v1');
    expect(parts[1]).toBe(AK);
    expect(parts[2]).toBe(TS);
    expect(parts[3]).toBe('1800');
    expect(parts[4]).toBe('host;x-bce-date');
    expect(parts[5]).toMatch(/^[0-9a-f]{64}$/);

    const cr = bceCanonicalRequest('GET', url, headers as Record<string, string>, ['host', 'x-bce-date']);
    const sk = bceSigningKey(SK, bceAuthStringPrefix(AK, TS, 1800));
    expect(parts[5]).toBe(bceSignature(sk, cr));
  });

  it('换 SK 或换方法签名就变（不是常量）', () => {
    const url = new URL('https://bcc.bj.baidubce.com/v2/instance');
    const a: Record<string, any> = {};
    const b: Record<string, any> = {};
    const c: Record<string, any> = {};
    applyBceSignature({ accessKeyId: AK, secretAccessKey: SK }, 'GET', url, a, { timestamp: TS });
    applyBceSignature({ accessKeyId: AK, secretAccessKey: 'cccc' }, 'GET', url, b, { timestamp: TS });
    applyBceSignature({ accessKeyId: AK, secretAccessKey: SK }, 'POST', url, c, { timestamp: TS });
    expect(a.Authorization === b.Authorization).toBe(false);
    expect(a.Authorization === c.Authorization).toBe(false);
  });
});