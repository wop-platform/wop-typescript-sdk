import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { WopClient } from '../src/client';
import { WopError } from '../src/error';
import { aesGcmDecrypt, oaepUnwrap } from '../src/crypto';
import { fromBase64, fromBase64Url, utf8Decode } from '../src/encode';
import type { Transport, TransportRequest } from '../src/transport/types';
import vectors from './fixtures/crypto-vectors.json';

const K = vectors.keys;
const MERCH_PRIV = K.rsa3072!.privatePkcs8B64;
const PLAT_PUB = K.rsa3072!.publicSpkiB64;
const PLAT_PRIV = K.rsa3072!.privatePkcs8B64;

function makeClient(): WopClient {
  return new WopClient({
    appKey: 'test-app-key',
    suite: 'WOP-RSA3072-SHA256',
    merchantPrivateKey: MERCH_PRIV,
    platformPublicKey: PLAT_PUB,
    serverRoot: 'https://gw.example.test',
  });
}

/** 独立 SHA-256（仅 node:crypto，不复用 SDK 摘要助手） */
function independentDigest(wire: string): string {
  return `sha-256 ${createHash('sha256').update(Buffer.from(wire, 'utf8')).digest('hex')}`;
}

class OrderDto {
  constructor(
    public orderId: string,
    public amount: number,
    public remark: string,
  ) {}
}

describe('请求体 DTO 归一化', () => {
  it('string 原样作为 wire body，不包裹 JSON 引号', async () => {
    const client = makeClient();
    const raw = '{"orderId":"20260829001","amount":100}';
    const draft = await client.buildRequest('POST', '/v1/order/create', raw, { timestamp: 1, nonce: 'n' });
    expect(draft.wireBody).toBe(raw);
    expect(draft.headers['x-wop-content-digest']).toBe(independentDigest(raw));
  });

  it('普通对象（嵌套 + 中文）编码为 JSON wire body，digest 覆盖编码字节', async () => {
    const client = makeClient();
    const dto = {
      orderId: 'ORD-1',
      amount: 100,
      nested: { items: [{ sku: 'S1', qty: 2 }], note: '中文备注' },
    };
    const draft = await client.buildRequest('POST', '/v1/order/create', dto, { timestamp: 1, nonce: 'n' });
    const expected = JSON.stringify(dto);
    expect(draft.wireBody).toBe(expected);
    expect(draft.headers['x-wop-content-digest']).toBe(independentDigest(expected));
    expect(JSON.parse(draft.wireBody)).toEqual(dto);
  });

  it('class 实例编码为 JSON wire body', async () => {
    const client = makeClient();
    const dto = new OrderDto('ORD-2', 88, '加急');
    const draft = await client.buildRequest('POST', '/v1/order/create', dto, { timestamp: 1, nonce: 'n' });
    const expected = JSON.stringify(dto);
    expect(draft.wireBody).toBe(expected);
    expect(draft.headers['x-wop-content-digest']).toBe(independentDigest(expected));
    expect(JSON.parse(draft.wireBody)).toEqual({ orderId: 'ORD-2', amount: 88, remark: '加急' });
  });

  it('数组编码为 JSON wire body', async () => {
    const client = makeClient();
    const dto = [
      { id: 1, name: '甲' },
      { id: 2, name: '乙' },
    ];
    const draft = await client.buildRequest('POST', '/v1/order/batch', dto, { timestamp: 1, nonce: 'n' });
    const expected = JSON.stringify(dto);
    expect(draft.wireBody).toBe(expected);
    expect(draft.headers['x-wop-content-digest']).toBe(independentDigest(expected));
    expect(JSON.parse(draft.wireBody)).toEqual(dto);
  });

  it('undefined、null 与 "" 不产生 digest 头', async () => {
    const client = makeClient();
    // null 走 JS 调用方路径（TS 静态类型下不可赋值，与其余五语言 null/nil/None 同义：无 body）
    for (const body of [undefined, '', null as unknown as undefined]) {
      const draft = await client.buildRequest('POST', '/p', body, { timestamp: 1, nonce: 'n' });
      expect(draft.wireBody).toBe('');
      expect(draft.headers).not.toHaveProperty('x-wop-content-digest');
    }
  });

  it('L2 + 无 body（undefined / "" / null）构造即拒，抛 configuration 类 WopError（O5）', async () => {
    const client = makeClient();
    for (const body of [undefined, '', null as unknown as undefined]) {
      await expect(client.buildRequest('POST', '/p', body, { level: 'L2' })).rejects.toMatchObject({
        name: 'WopError',
        category: 'configuration',
        message: 'L2 加密需要非空 body',
      });
    }
  });

  it('循环引用抛既有本地 WopError，且不触网', async () => {
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    const client = makeClient();

    await expect(client.buildRequest('POST', '/p', circular)).rejects.toMatchObject({
      name: 'WopError',
      category: 'configuration',
      message: expect.stringMatching(/序列化失败/),
    });

    let calls = 0;
    client.setTransport({
      async send() {
        calls++;
        return { status: 200, headers: {}, body: '' };
      },
    });
    await expect(client.execute('POST', '/p', circular)).rejects.toBeInstanceOf(WopError);
    expect(calls).toBe(0);
  });

  it('JSON 无法编码的值（BigInt、函数）抛既有本地 WopError，消息点名原因', async () => {
    const client = makeClient();
    for (const { body, reason } of [
      { body: { amount: 10n }, reason: /BigInt/ },
      { body: () => 1, reason: /function/ },
    ]) {
      await expect(client.buildRequest('POST', '/p', body)).rejects.toMatchObject({
        name: 'WopError',
        category: 'configuration',
        message: expect.stringMatching(reason),
      });
    }
  });

  it('L2 + DTO：解出的明文等于 JSON 字节', async () => {
    const client = makeClient();
    const dto = { orderId: 'L2-1', items: [{ sku: 'S1', qty: 2 }], note: '中文' };
    const dek = fromBase64Url(vectors.inputs.aesKeyB64u!);
    const iv = fromBase64Url(vectors.inputs.aesIvB64u!);
    const draft = await client.buildRequest('POST', '/v1/order/create', dto, {
      level: 'L2',
      timestamp: 1,
      nonce: 'n',
      dek,
      iv,
    });
    expect(draft.headers['x-wop-content-digest']).toBe(independentDigest(draft.wireBody));

    const dekB64u = draft.headers['x-wop-encrypt']!.slice('L2;dek='.length);
    const payload = utf8Decode(await oaepUnwrap(fromBase64(PLAT_PRIV), fromBase64Url(dekB64u)));
    const parts = payload.split('$');
    const ct = fromBase64Url((JSON.parse(draft.wireBody) as { encrypted: string }).encrypted);
    const plain = utf8Decode(await aesGcmDecrypt(fromBase64Url(parts[1]!), fromBase64Url(parts[2]!), ct));
    expect(plain).toBe(JSON.stringify(dto));
  });

  it('send 接受 DTO 并把编码后的 JSON 作为 wire body 发送', async () => {
    const client = makeClient();
    let captured: TransportRequest | undefined;
    const transport: Transport = {
      async send(req) {
        captured = req;
        return { status: 200, headers: {}, body: '' };
      },
    };
    client.setTransport(transport);
    const dto = { orderId: 'SEND-1' };
    const result = await client.send('POST', '/v1/order/create', dto, { timestamp: 1, nonce: 'n' });
    expect(result.ok).toBe(true);
    expect(captured!.body).toBe(JSON.stringify(dto));
    expect(captured!.headers['x-wop-content-digest']).toBe(independentDigest(JSON.stringify(dto)));
  });
});
