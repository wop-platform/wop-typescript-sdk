import { describe, it, expect } from 'vitest';
import { WopClient } from '../src/client';
import { buildConfig } from '../src/config/configValidator';
import { WopError } from '../src/error';
import type { Transport, TransportRequest, TransportResponse } from '../src/transport/types';
import vectors from './fixtures/crypto-vectors.json';

const MERCH_PRIV = vectors.keys.rsa3072!.privatePkcs8B64;
const PLAT_PUB = vectors.keys.rsa3072!.publicSpkiB64;

const PRIMARY = 'https://primary.example.com/gateway';
const BACKUP1 = 'https://backup1.example.com/gateway';
const BACKUP2 = 'https://backup2.example.com/gateway';

/** 记录每次投递的目标 URL，按脚本决定成功或抛指定错误。 */
function scriptedTransport(
  script: Array<'ok' | { fail: unknown }>,
): Transport & { urls: string[] } {
  const urls: string[] = [];
  let index = 0;
  return {
    urls,
    async send(request: TransportRequest): Promise<TransportResponse> {
      urls.push(request.url);
      const step = script[Math.min(index, script.length - 1)] ?? 'ok';
      index++;
      if (step === 'ok') {
        return { status: 200, headers: {}, body: '' };
      }
      throw step.fail;
    },
  };
}

/** 形如 Node/undici 的连接被拒错误：错误码在 cause 链上。 */
function connectionRefused(): WopError {
  const inner = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  return new WopError('请求发送失败：connect ECONNREFUSED', 'system', inner);
}

/** 读超时：归为 system 但不可重试。 */
function readTimeout(): WopError {
  const inner = Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' });
  return new WopError('请求发送失败：timeout', 'system', inner);
}

function clientWith(
  transport: Transport,
  maxRetryCount: number,
  serverRoot = PRIMARY,
  backupServerRoots: string[] = [BACKUP1, BACKUP2],
): WopClient {
  // 经 fromConfig 构造：注入的 transport 由 fromConfig 显式 setTransport 生效
  return WopClient.fromConfig({
    appKey: 'app_001',
    suite: 'WOP-RSA3072-SHA256',
    merchantPrivateKey: MERCH_PRIV,
    platformPublicKey: PLAT_PUB,
    serverRoot,
    backupServerRoots,
    expiredSeconds: 1800,
    httpClient: { connectTimeout: 10_000, readTimeout: 30_000, maxRetryCount },
    transport,
  });
}

/** 解析不出域名的带凭据畸形地址；拒绝文案全表见 tests/config.spec.ts 的 CREDENTIAL_MALFORMED */
const CREDENTIAL_MALFORMED_ROOTS = [
  'https://u:p@',
  '/user:pw@host',
  'https://u:p@/gateway',
  'https:/user:pw@host',
  'https:///user:pw@host',
  'https:/:pw@gateway',
  'https:/user:pw@host?x=1',
  'http:/user:pw@host',
  'foo://u:p@gw.example.com',
  'foo:///user:pw@host',
];

/** 标签本身含 user，掩掉标签后才查得到凭据 */
function expectNoCredentials(message: string): void {
  expect(message.replace(/不得含 [^:]+/, '')).not.toMatch(/user|pw|u:p|:p@/);
}

/** execute 必须以 configuration 类拒绝，消息不含凭据，且零投递 */
async function executeRejection(
  client: WopClient,
  transport: Transport & { urls: string[] },
  options: { serverRoot?: string } = {},
): Promise<WopError> {
  const error: WopError = await client
    .execute('POST', '/v1/order', '{"a":1}', options)
    .then(() => {
      throw new Error('应失败');
    })
    .catch((e: unknown) => e as WopError);

  expect(error).toBeInstanceOf(WopError);
  expect(error.category).toBe('configuration');
  expectNoCredentials(error.message);
  expect(transport.urls).toEqual([]);
  return error;
}

describe('Failover：候选集与切换（§7.3）', () => {
  it('主网关连接被拒 → 切到第一个备用', async () => {
    const transport = scriptedTransport([{ fail: connectionRefused() }, 'ok']);
    await clientWith(transport, 3).execute('POST', '/v1/order', '{"a":1}');

    expect(transport.urls).toEqual([`${PRIMARY}/v1/order`, `${BACKUP1}/v1/order`]);
  });

  it('两台都不可达 → 切到第三台', async () => {
    const transport = scriptedTransport([
      { fail: connectionRefused() },
      { fail: connectionRefused() },
      'ok',
    ]);
    await clientWith(transport, 3).execute('POST', '/v1/order', '{"a":1}');

    expect(transport.urls).toEqual([
      `${PRIMARY}/v1/order`,
      `${BACKUP1}/v1/order`,
      `${BACKUP2}/v1/order`,
    ]);
  });

  it('签名只做一次，三台收到同一份签名头（canonical URI 不含 host）', async () => {
    const seen: Array<Record<string, string>> = [];
    const transport: Transport = {
      async send(request: TransportRequest): Promise<TransportResponse> {
        seen.push(request.headers);
        if (seen.length < 3) throw connectionRefused();
        return { status: 200, headers: {}, body: '' };
      },
    };
    await clientWith(transport, 3).execute('POST', '/v1/order', '{"a":1}');

    expect(seen).toHaveLength(3);
    expect(seen[0]!['x-wop-sign']).toBe(seen[1]!['x-wop-sign']);
    expect(seen[1]!['x-wop-sign']).toBe(seen[2]!['x-wop-sign']);
  });

  it('重复的备用地址去重（候选集保序去重）', async () => {
    const transport = scriptedTransport([{ fail: connectionRefused() }, 'ok']);
    const client = WopClient.fromConfig({
      appKey: 'app_001',
      suite: 'WOP-RSA3072-SHA256',
      merchantPrivateKey: MERCH_PRIV,
      platformPublicKey: PLAT_PUB,
      serverRoot: PRIMARY,
      backupServerRoots: [PRIMARY, BACKUP1, BACKUP1],
      expiredSeconds: 1800,
      httpClient: { connectTimeout: 10_000, readTimeout: 30_000, maxRetryCount: 3 },
      transport,
    });
    await client.execute('POST', '/v1/order', '{"a":1}');

    expect(transport.urls).toEqual([`${PRIMARY}/v1/order`, `${BACKUP1}/v1/order`]);
  });
});

describe('Failover：不可重试的错误（K4）', () => {
  it('读超时不重试（body 已发出，非幂等重复提交风险）', async () => {
    const transport = scriptedTransport([{ fail: readTimeout() }, 'ok']);

    await expect(clientWith(transport, 3).execute('POST', '/v1/order', '{"a":1}')).rejects.toThrow(
      /请求发送失败/,
    );
    expect(transport.urls).toEqual([`${PRIMARY}/v1/order`]);
  });

  it('协议类错误不重试', async () => {
    let calls = 0;
    const t: Transport = {
      async send(): Promise<TransportResponse> {
        calls++;
        throw new WopError('网关返回 500', 'system');
      },
    };
    await expect(clientWith(t, 3).execute('POST', '/v1/order', '{"a":1}')).rejects.toThrow(/网关返回 500/);
    expect(calls).toBe(1);
  });

  it('无法判别阶段的错误（无错误码）不重试', async () => {
    const transport = scriptedTransport([{ fail: new WopError('未知失败', 'system') }, 'ok']);

    await expect(clientWith(transport, 3).execute('POST', '/v1/order', '{"a":1}')).rejects.toThrow(
      /未知失败/,
    );
    expect(transport.urls).toHaveLength(1);
  });
});

describe('Failover：尝试上限与耗尽消息（K22）', () => {
  it('maxRetryCount=1 → 只试两台，消息含重试上限', async () => {
    const transport = scriptedTransport([{ fail: connectionRefused() }]);

    const error: WopError = await clientWith(transport, 1)
      .execute('POST', '/v1/order', '{"a":1}')
      .then(() => {
        throw new Error('应失败');
      })
      .catch((e: unknown) => e as WopError);

    expect(transport.urls).toHaveLength(2);
    expect(error.message).toBe('网关地址不可用（已尝试 2 个，已达重试上限 1）');
    expect(error.category).toBe('system');
  });

  it('maxRetryCount=0 → 不切换，草稿只投主网关', async () => {
    const transport = scriptedTransport([{ fail: connectionRefused() }]);

    const error: WopError = await clientWith(transport, 0)
      .execute('POST', '/v1/order', '{"a":1}')
      .then(() => {
        throw new Error('应失败');
      })
      .catch((e: unknown) => e as WopError);

    expect(transport.urls).toHaveLength(1);
    // 仍有未尝试的候选（共 3 个只试了 1 个）→ 报上限档，而非「全部已尝试」
    expect(error.message).toBe('网关地址不可用（已尝试 1 个，已达重试上限 0）');
  });

  it('全部候选失败 → 消息报全部已尝试', async () => {
    const transport = scriptedTransport([{ fail: connectionRefused() }]);

    const error: WopError = await clientWith(transport, 99)
      .execute('POST', '/v1/order', '{"a":1}')
      .then(() => {
        throw new Error('应失败');
      })
      .catch((e: unknown) => e as WopError);

    expect(transport.urls).toHaveLength(3);
    expect(error.message).toBe('全部网关地址不可用（已尝试 3 个）');
  });

  it('耗尽错误保留最后一次异常为 cause', async () => {
    const inner = connectionRefused();
    const transport = scriptedTransport([{ fail: inner }]);

    const error: WopError = await clientWith(transport, 99)
      .execute('POST', '/v1/order', '{"a":1}')
      .then(() => {
        throw new Error('应失败');
      })
      .catch((e: unknown) => e as WopError);

    expect((error as Error & { cause?: unknown }).cause).toBe(inner);
  });
});

describe('Failover：无备用地址时行为不变', () => {
  it('未配 backupServerRoots → 只打主网关，失败即抛原始错误', async () => {
    const transport = scriptedTransport([{ fail: new WopError('主网关挂了', 'system') }]);
    const client = WopClient.fromConfig({
      appKey: 'app_001',
      suite: 'WOP-RSA3072-SHA256',
      merchantPrivateKey: MERCH_PRIV,
      platformPublicKey: PLAT_PUB,
      serverRoot: PRIMARY,
      backupServerRoots: [],
      expiredSeconds: 1800,
      httpClient: { connectTimeout: 10_000, readTimeout: 30_000, maxRetryCount: 3 },
      transport,
    });

    await expect(client.execute('POST', '/v1/order', '{"a":1}')).rejects.toThrow(/主网关挂了/);
    expect(transport.urls).toHaveLength(1);
  });

  it('未配备用 + 连接失败 → 抛原始连接错误，不包装成 K22 消息', async () => {
    const transport = scriptedTransport([{ fail: connectionRefused() }]);
    const client = WopClient.fromConfig({
      appKey: 'app_001',
      suite: 'WOP-RSA3072-SHA256',
      merchantPrivateKey: MERCH_PRIV,
      platformPublicKey: PLAT_PUB,
      serverRoot: PRIMARY,
      backupServerRoots: [],
      expiredSeconds: 1800,
      httpClient: { connectTimeout: 10_000, readTimeout: 30_000, maxRetryCount: 3 },
      transport,
    });

    const error: WopError = await client
      .execute('POST', '/v1/order', '{"a":1}')
      .then(() => {
        throw new Error('应失败');
      })
      .catch((e: unknown) => e as WopError);

    // 无备用 = 不发生 Failover，错误原样上抛（与 Java/Go/PHP/.NET 一致）
    expect(error.message).toContain('ECONNREFUSED');
    expect(error.message).not.toContain('网关地址不可用');
    expect(transport.urls).toHaveLength(1);
  });
});

describe('Failover：候选归一化与配置校验', () => {
  it('host 大小写与显式默认端口归一后去重（同一台网关只占一次预算）', async () => {
    const transport = scriptedTransport([{ fail: connectionRefused() }, 'ok']);
    const client = WopClient.fromConfig({
      appKey: 'app_001',
      suite: 'WOP-RSA3072-SHA256',
      merchantPrivateKey: MERCH_PRIV,
      platformPublicKey: PLAT_PUB,
      serverRoot: 'https://Gateway.Example.com:443/gw',
      // 同一条路径的另一种写法：小写 host + 省略默认端口
      backupServerRoots: ['https://gateway.example.com/gw', BACKUP1],
      expiredSeconds: 1800,
      httpClient: { connectTimeout: 10_000, readTimeout: 30_000, maxRetryCount: 3 },
      transport,
    });
    await client.execute('POST', '/v1/order', '{"a":1}');

    // 主网关的等价写法不得作为第二个候选重复出现
    expect(transport.urls).toEqual([
      'https://gateway.example.com/gw/v1/order',
      `${BACKUP1}/v1/order`,
    ]);
  });

  it('小数 maxRetryCount 被 §3.4 校验拒绝（否则会多试一台）', () => {
    expect(() =>
      buildConfig({
        appKey: 'app_001',
        suite: 'WOP-RSA3072-SHA256',
        merchantPrivateKey: MERCH_PRIV,
        platformPublicKey: PLAT_PUB,
        serverRoot: PRIMARY,
        backupServerRoots: [BACKUP1, BACKUP2],
        expiredSeconds: 1800,
        httpClient: { connectTimeout: 10_000, readTimeout: 30_000, maxRetryCount: 1.5 },
      }),
    ).toThrow(/maxRetryCount 须为整数/);
  });
});

describe('Failover：读响应体阶段的失败不可重试', () => {
  it('已打标 sent 的读体失败即使链上有 ECONNREFUSED 也不切网关', async () => {
    // 适配器明确知道响应头已到：请求已发出，重试会重复提交非幂等请求
    const bodyReadFailure = new WopError('响应体读取失败', 'system', connectionRefused());
    Object.assign(bodyReadFailure, { phase: 'sent' });
    const transport = scriptedTransport([{ fail: bodyReadFailure }, 'ok']);

    await expect(
      clientWith(transport, 3).execute('POST', '/v1/order', '{"a":1}'),
    ).rejects.toThrow(/响应体读取失败/);
    expect(transport.urls).toHaveLength(1);
  });
});

describe('Failover：构造路径校验（K11 与 JSON 同口径）', () => {
  const base = {
    appKey: 'app_001',
    suite: 'WOP-RSA3072-SHA256',
    merchantPrivateKey: MERCH_PRIV,
    platformPublicKey: PLAT_PUB,
    serverRoot: PRIMARY,
    expiredSeconds: 1800,
  };

  it('fromConfig 传负数 maxRetryCount → 构造期拒绝（不得静默产生 已尝试 0 个）', () => {
    expect(() =>
      WopClient.fromConfig({
        ...base,
        backupServerRoots: [BACKUP1],
        httpClient: { connectTimeout: 10_000, readTimeout: 30_000, maxRetryCount: -1 },
      }),
    ).toThrow(/maxRetryCount/);
  });

  it('fromConfig 传小数 maxRetryCount → 构造期拒绝', () => {
    expect(() =>
      WopClient.fromConfig({
        ...base,
        httpClient: { connectTimeout: 10_000, readTimeout: 30_000, maxRetryCount: 1.5 },
      }),
    ).toThrow(/maxRetryCount/);
  });

  it('fromConfig 传 NaN maxRetryCount → 构造期拒绝', () => {
    expect(() =>
      WopClient.fromConfig({
        ...base,
        httpClient: { connectTimeout: 10_000, readTimeout: 30_000, maxRetryCount: Number.NaN },
      }),
    ).toThrow(/maxRetryCount/);
  });

  it('fromConfig 传 http:// 备用地址 → 构造期拒绝（不得明文投递）', () => {
    expect(() =>
      WopClient.fromConfig({
        ...base,
        backupServerRoots: ['http://backup.example.com/gateway'],
      }),
    ).toThrow(/backupServerRoots\[0\]/);
  });

  it('fromConfig 传非 URL 备用地址 → 构造期拒绝', () => {
    expect(() =>
      WopClient.fromConfig({ ...base, backupServerRoots: ['not a url'] }),
    ).toThrow(/backupServerRoots\[0\]/);
  });

  it('程序化 serverRoot 为带凭据的畸形地址：构造不校验，首次 execute 拒绝且零投递', async () => {
    for (const raw of CREDENTIAL_MALFORMED_ROOTS) {
      const transport = scriptedTransport(['ok']);
      const error = await executeRejection(clientWith(transport, 3, raw), transport);
      expect(error.message.startsWith('serverRoot ')).toBe(true);
    }
  });

  it('备用网关 [0]/[1] 为带凭据的畸形地址：构造期即拒，消息不含凭据', () => {
    for (const raw of CREDENTIAL_MALFORMED_ROOTS) {
      for (const backupServerRoots of [[raw], [BACKUP1, raw]]) {
        const transport = scriptedTransport(['ok']);
        let err: unknown;
        try {
          clientWith(transport, 3, PRIMARY, backupServerRoots);
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(WopError);
        const message = (err as WopError).message;
        expect(message.startsWith(`backupServerRoots[${backupServerRoots.length - 1}] `)).toBe(true);
        expectNoCredentials(message);
        expect(transport.urls).toEqual([]);
      }
    }
  });
});

describe('Failover：去重后单候选与 send() 入口', () => {
  it('候选去重后仅剩主网关 → 走单次投递，异常原样上抛（无 K22 文案）', async () => {
    // 备用地址与主网关归一后相同：候选集 = [PRIMARY]，不发生 Failover
    const raw = connectionRefused();
    const transport = scriptedTransport([{ fail: raw }]);
    const client = WopClient.fromConfig({
      appKey: 'app_001',
      suite: 'WOP-RSA3072-SHA256',
      merchantPrivateKey: MERCH_PRIV,
      platformPublicKey: PLAT_PUB,
      serverRoot: PRIMARY,
      backupServerRoots: [`${PRIMARY}/`],
      expiredSeconds: 1800,
      httpClient: { connectTimeout: 10_000, readTimeout: 30_000, maxRetryCount: 3 },
      transport,
    });

    const error: unknown = await client
      .execute('POST', '/v1/order', '{"a":1}')
      .catch((e: unknown) => e);

    expect(transport.urls).toHaveLength(1);
    expect(error).toBe(raw);
  });

  it('send() 入口同样按候选集切换（pre-send 失败 → 备用网关）', async () => {
    const transport = scriptedTransport([{ fail: connectionRefused() }, 'ok']);

    const result = await clientWith(transport, 3).send('POST', '/v1/order', '{"a":1}');

    expect(transport.urls).toHaveLength(2);
    expect(result.ok).toBe(true);
  });

  it('自定义 transport 打标 connect 不得绕开超时禁重试（TS 不判别连接阶段）', async () => {
    const taggedTimeout = new WopError('请求发送失败：timeout', 'system', Object.assign(new Error('aborted'), { name: 'TimeoutError', phase: 'connect' }));
    const transport = scriptedTransport([{ fail: taggedTimeout }, 'ok']);

    await expect(
      clientWith(transport, 3).execute('POST', '/v1/order', '{"a":1}'),
    ).rejects.toThrow(/timeout/);
    expect(transport.urls).toHaveLength(1);
  });
});

describe('请求级 serverRoot 覆盖（§6/K3）', () => {
  const OVERRIDE = 'https://override.example.com/gateway';

  it('覆盖生效：transport 只收到归一化后的覆盖地址一次', async () => {
    const transport = scriptedTransport(['ok']);

    await clientWith(transport, 3).execute('POST', '/v1/order', '{"a":1}', {
      serverRoot: 'HTTPS://OVERRIDE.Example.com/gateway/',
    });

    expect(transport.urls).toEqual([`${OVERRIDE}/v1/order`]);
  });

  it('覆盖关闭 Failover：覆盖地址失败不切备用，异常原样上抛（无 K22 文案）', async () => {
    const transport = scriptedTransport([{ fail: connectionRefused() }]);

    const error: WopError = await clientWith(transport, 3)
      .execute('POST', '/v1/order', '{"a":1}', { serverRoot: OVERRIDE })
      .then(() => {
        throw new Error('应失败');
      })
      .catch((e: unknown) => e as WopError);

    expect(transport.urls).toEqual([`${OVERRIDE}/v1/order`]);
    expect(error.message).toBe('请求发送失败：connect ECONNREFUSED');
  });

  it('非法覆盖调用期拒绝（非 HTTPS / 含 query），transport 不被调用', async () => {
    const transport = scriptedTransport(['ok']);
    const client = clientWith(transport, 3);

    await expect(
      client.execute('POST', '/v1/order', '{"a":1}', { serverRoot: 'http://override.example.com' }),
    ).rejects.toThrow(/须为 HTTPS 绝对 URL/);
    await expect(
      client.execute('POST', '/v1/order', '{"a":1}', { serverRoot: `${OVERRIDE}?x=1` }),
    ).rejects.toThrow(/不得含 query 或 fragment/);
    await expect(
      client.execute('POST', '/v1/order', '{"a":1}', { serverRoot: 'http://u:p@override.example.com' }),
    ).rejects.toThrow('serverRoot 须为 HTTPS 绝对 URL: http://override.example.com/');
    expect(transport.urls).toEqual([]);
  });

  it('覆盖含 user-info 拒绝，空 user-info 放行', async () => {
    const transport = scriptedTransport(['ok']);
    const client = clientWith(transport, 3);

    await expect(
      client.execute('POST', '/v1/order', '{"a":1}', { serverRoot: 'https://u:p@override.example.com/gateway' }),
    ).rejects.toThrow('serverRoot 不得含 user-info: override.example.com');
    await expect(
      client.execute('POST', '/v1/order', '{"a":1}', { serverRoot: 'https://:@override.example.com/gateway' }),
    ).rejects.toThrow('serverRoot 不得含 user-info: override.example.com');
    expect(transport.urls).toEqual([]);

    await client.execute('POST', '/v1/order', '{"a":1}', { serverRoot: 'https://@override.example.com/gateway' });
    expect(transport.urls).toEqual([`${OVERRIDE}/v1/order`]);
  });

  it('覆盖含凭据的 user-info 拒绝消息不含凭据', async () => {
    const transport = scriptedTransport(['ok']);
    const client = clientWith(transport, 3);

    const error: WopError = await client
      .execute('POST', '/v1/order', '{"a":1}', {
        serverRoot: 'https://u:p@override.example.com:8443/gateway',
      })
      .then(() => {
        throw new Error('应失败');
      })
      .catch((e: unknown) => e as WopError);

    expect(error.message).toBe('serverRoot 不得含 user-info: override.example.com');
    expect(error.message).not.toContain('u:p');
    expect(transport.urls).toEqual([]);
  });

  it('覆盖为带凭据的畸形地址：拒绝、消息不含凭据、零投递', async () => {
    for (const raw of CREDENTIAL_MALFORMED_ROOTS) {
      const transport = scriptedTransport(['ok']);
      const error = await executeRejection(clientWith(transport, 3), transport, { serverRoot: raw });
      expect(error.message.startsWith('serverRoot ')).toBe(true);
    }
  });

  it('覆盖大小写混合 scheme 下 user-info 拒绝零投递，大写空 user-info 放行归一', async () => {
    const transport = scriptedTransport(['ok']);
    const client = clientWith(transport, 3);

    for (const raw of ['HTTPS://:@override.example.com/gateway', 'Https://:@override.example.com/gateway']) {
      await expect(
        client.execute('POST', '/v1/order', '{"a":1}', { serverRoot: raw }),
      ).rejects.toThrow('serverRoot 不得含 user-info: override.example.com');
    }
    expect(transport.urls).toEqual([]);

    await client.execute('POST', '/v1/order', '{"a":1}', {
      serverRoot: 'HTTPS://@override.example.com/gateway',
    });
    expect(transport.urls).toEqual([`${OVERRIDE}/v1/order`]);
  });

  it('自定义 transport 收到完整覆盖地址（config 未配 serverRoot 也可用）', async () => {
    const seen: string[] = [];
    const transport: Transport = {
      async send(request: TransportRequest): Promise<TransportResponse> {
        seen.push(request.url);
        return { status: 200, headers: {}, body: '' };
      },
    };
    const client = WopClient.fromConfig({
      appKey: 'app_001',
      suite: 'WOP-RSA3072-SHA256',
      merchantPrivateKey: MERCH_PRIV,
      platformPublicKey: PLAT_PUB,
      expiredSeconds: 1800,
      httpClient: { connectTimeout: 10_000, readTimeout: 30_000, maxRetryCount: 3 },
      transport,
    });

    const result = await client.send('POST', '/v1/order', '{"a":1}', { serverRoot: OVERRIDE });

    expect(seen).toEqual([`${OVERRIDE}/v1/order`]);
    expect(result.ok).toBe(true);
  });

  it('不覆盖零回归：候选仍来自全局配置并按序切备', async () => {
    const transport = scriptedTransport([{ fail: connectionRefused() }, 'ok']);

    await clientWith(transport, 3).execute('POST', '/v1/order', '{"a":1}', {});

    expect(transport.urls).toEqual([`${PRIMARY}/v1/order`, `${BACKUP1}/v1/order`]);
  });

  it('空/空白覆盖回退全局配置（§6.2 合并规则），仍按序切备', async () => {
    const transport = scriptedTransport([{ fail: connectionRefused() }, 'ok']);

    await clientWith(transport, 3).execute('POST', '/v1/order', '{"a":1}', { serverRoot: '  ' });

    expect(transport.urls).toEqual([`${PRIMARY}/v1/order`, `${BACKUP1}/v1/order`]);
  });

  it('覆盖与不覆盖的出向请求逐字节等价（签名只构建一次，仅 url 不同）', async () => {
    const seen: TransportRequest[] = [];
    const transport: Transport = {
      async send(request: TransportRequest): Promise<TransportResponse> {
        seen.push(request);
        return { status: 200, headers: {}, body: '' };
      },
    };
    const pin = {
      timestamp: 1_700_000_000_000,
      nonce: 'a'.repeat(32),
      requestId: 'req-serverroot-compare',
    };
    const client = clientWith(transport, 3);

    await client.execute('POST', '/v1/order', '{"a":1}', { ...pin, serverRoot: OVERRIDE });
    await client.execute('POST', '/v1/order', '{"a":1}', pin);

    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual({ ...seen[0]!, url: `${PRIMARY}/v1/order` });
  });
});
