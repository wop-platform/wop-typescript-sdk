import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { WopClient } from '../src/client';
import { WopError } from '../src/error';
import { aesGcmDecrypt, oaepUnwrap, rsaSign } from '../src/crypto';
import { fromBase64, fromBase64Url, utf8Decode } from '../src/encode';
import { toLength } from '../src/jsonBody';
import type * as WopCrypto from '../src/crypto';
import vectors from './fixtures/crypto-vectors.json';

/**
 * 请求体编码保真（wop-specs 附录 O6，跨语言向量 V1–V14）。
 *
 * - 断言对象是 wire 字节，期望值写死在用例里，不用被测代码算期望
 * - TS 的向量适用性：V1–V6、V12、V13、V14 适用；V3 无输入形态（Date 的精度即毫秒）；
 *   V7、V8–V10 在 JS 无对应类型，只能以 string 传（见「string 原文」用例）；V11 见 JS 数值限制用例
 * - 差分用例的期望取自平台 `JSON.stringify`：预遍历与它逐条对齐，Date 与不可编码值不在差分面内
 */

vi.mock('../src/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof WopCrypto>();
  return { ...actual, rsaSign: vi.fn(actual.rsaSign) };
});
vi.spyOn(console, 'info').mockImplementation(() => {});

const K = vectors.keys;
const MERCH_PRIV = K.rsa3072!.privatePkcs8B64;
const PLAT_PUB = K.rsa3072!.publicSpkiB64;
const PLAT_PRIV = K.rsa3072!.privatePkcs8B64;

const OPTIONS = { timestamp: 1, nonce: 'n' };

function makeClient(): WopClient {
  return new WopClient({
    appKey: 'test-app-key',
    suite: 'WOP-RSA3072-SHA256',
    merchantPrivateKey: MERCH_PRIV,
    platformPublicKey: PLAT_PUB,
    serverRoot: 'https://gw.example.test',
  });
}

/** 测试内独立的 SHA-256，只用 `node:crypto`，不调用 SDK 的 `computeDigestHeader` */
function independentDigest(wire: string): string {
  return `sha-256 ${createHash('sha256').update(Buffer.from(wire, 'utf8')).digest('hex')}`;
}

/** 走 buildRequest 取 wire 字符串；body 为 unknown 是为模拟绕过静态类型的 JS 调用方 */
async function wireOf(body: unknown, options = {}): Promise<string> {
  const draft = await makeClient().buildRequest('POST', '/p', body as string | object, { ...OPTIONS, ...options });
  return draft.wireBody;
}

/** 在实例上定义自有属性：模拟被改写的 size / byteLength 与被影子化的 @@toStringTag */
function withOwn<T extends object>(value: T, key: PropertyKey, shadow: unknown): T {
  return Object.defineProperty(value, key, { value: shadow });
}

/** 经 transfer 分离的缓冲区：ArrayBuffer 的 byteLength 归 0，其上 DataView 的 byteLength getter 抛错 */
function detachedPair(): { ab: ArrayBuffer; dv: DataView } {
  const ab = new ArrayBuffer(8);
  const second = new ArrayBuffer(8);
  const dv = new DataView(second);
  structuredClone(ab, { transfer: [ab] });
  structuredClone(second, { transfer: [second] });
  return { ab, dv };
}

/** 原型上带 @@toStringTag getter 的子类：改写了内置标签，但不是实例的自有属性 */
class TaggedMap extends Map<number, number> {
  override get [Symbol.toStringTag](): string {
    return 'TaggedMap';
  }
}
class TaggedNumber extends Number {
  get [Symbol.toStringTag](): string {
    return 'TaggedNumber';
  }
}
class TaggedDate extends Date {
  get [Symbol.toStringTag](): string {
    return 'TaggedDate';
  }
}
class TaggedError extends Error {
  get [Symbol.toStringTag](): string {
    return 'TaggedError';
  }
}
class TaggedPromise extends Promise<number> {
  override get [Symbol.toStringTag](): string {
    return 'TaggedPromise';
  }
}
/** 原型上的 @@toStringTag 不是字符串：读不到标签，Object.prototype.toString 也只给出 Object */
class TaglessPromise extends Promise<number> {}
Object.defineProperty(TaglessPromise.prototype, Symbol.toStringTag, { value: 0 });

const ORIGINAL_TZ = process.env.TZ;
function restoreTz(): void {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
}

const DATE_VECTORS = [
  { id: 'V1', at: new Date('2026-12-15T17:00:00+08:00'), expected: '{"at":"2026-12-15 17:00:00"}' },
  { id: 'V2', at: new Date('2026-12-15T17:00:00.123+08:00'), expected: '{"at":"2026-12-15 17:00:00.123"}' },
  { id: 'V4', at: new Date('2026-12-15T09:00:00Z'), expected: '{"at":"2026-12-15 17:00:00"}' },
  { id: 'V5', at: new Date('2026-12-15T04:00:00-05:00'), expected: '{"at":"2026-12-15 17:00:00"}' },
  { id: 'V6', at: new Date('2026-12-15T20:00:00Z'), expected: '{"at":"2026-12-16 04:00:00"}' },
  { id: '毫秒补零', at: new Date('2026-12-15T09:00:00.100Z'), expected: '{"at":"2026-12-15 17:00:00.100"}' },
  { id: '年份补零', at: new Date('0999-01-02T03:04:05.006Z'), expected: '{"at":"0999-01-02 11:04:05.006"}' },
  { id: '年份下界 0001', at: new Date('0001-01-01T00:00:00+08:00'), expected: '{"at":"0001-01-01 00:00:00"}' },
  { id: '年份上界 9999', at: new Date('9999-12-31T15:59:59.999Z'), expected: '{"at":"9999-12-31 23:59:59.999"}' },
  { id: '纪元', at: new Date(0), expected: '{"at":"1970-01-01 08:00:00"}' },
  { id: '纪元前 1 毫秒', at: new Date(-1), expected: '{"at":"1970-01-01 07:59:59.999"}' },
  { id: '跨 realm 的 Date', at: runInNewContext('new Date("2026-12-15T09:00:00.123Z")'), expected: '{"at":"2026-12-15 17:00:00.123"}' },
];

describe.each<[string, number]>([
  ['America/New_York', 300],
  ['UTC', 0],
])('进程时区 TZ=%s', (tz, utcOffsetMinutes) => {
  beforeEach(() => {
    process.env.TZ = tz;
    vi.mocked(rsaSign).mockClear();
  });
  afterEach(restoreTz);

  it('前置：运行时切换进程时区生效', () => {
    expect(new Date(0).getTimezoneOffset()).toBe(utcOffsetMinutes);
  });

  it.each(DATE_VECTORS)('$id → $expected', async ({ at, expected }) => {
    const draft = await makeClient().buildRequest('POST', '/p', { at }, OPTIONS);
    expect(draft.wireBody).toBe(expected);
    expect(draft.headers['x-wop-content-digest']).toBe(independentDigest(expected));
    expect(vi.mocked(rsaSign).mock.calls.length).toBe(1);
  });
});

describe('Date 的其他落点', () => {
  class Stamp extends Date {}
  class CustomStamp extends Date {
    override toJSON(): string {
      return 'custom';
    }
  }

  it('顶层 Date 作为整个 body', async () => {
    expect(await wireOf(new Date('2026-12-15T09:00:00Z'))).toBe('"2026-12-15 17:00:00"');
  });

  it('数组内的 Date', async () => {
    expect(await wireOf({ list: [new Date('2026-12-15T09:00:00.123Z')] })).toBe('{"list":["2026-12-15 17:00:00.123"]}');
  });

  it('未改写 toJSON 的 Date 子类走平台形态', async () => {
    expect(await wireOf({ at: new Stamp('2026-12-15T09:00:00Z') })).toBe('{"at":"2026-12-15 17:00:00"}');
  });

  it('改写了 toJSON 的 Date 以 toJSON 为准', async () => {
    expect(await wireOf({ at: new CustomStamp('2026-12-15T09:00:00Z') })).toBe('{"at":"custom"}');
  });

  it('跨 realm 的 Date 子类改写了 toJSON，以 toJSON 为准', async () => {
    const at = runInNewContext('class D extends Date { toJSON() { return "other-realm" } }; new D(0)');
    expect(await wireOf({ at })).toBe('{"at":"other-realm"}');
  });

  it('实例上改写的 getTime 不生效，时间点取内建槽', async () => {
    const at = Object.assign(new Date('2026-12-15T09:00:00Z'), { getTime: () => 0 });
    expect(await wireOf({ at })).toBe('{"at":"2026-12-15 17:00:00"}');
  });

  it('影子化 @@toStringTag 的 Date 仍按内部槽走平台形态', async () => {
    const at = withOwn(new Date('2026-12-15T09:00:00Z'), Symbol.toStringTag, 'Object');
    expect(await wireOf({ at })).toBe('{"at":"2026-12-15 17:00:00"}');
  });

  it('原型上改写 @@toStringTag 的 Date 子类仍按内部槽走平台形态', async () => {
    expect(await wireOf({ at: new TaggedDate('2026-12-15T09:00:00Z') })).toBe('{"at":"2026-12-15 17:00:00"}');
  });

  it('toJSON 返回的 Date 不再调钩子，按内部槽走平台形态', async () => {
    expect(await wireOf({ at: { toJSON: () => new Date('2026-12-15T09:00:00.123Z') } })).toBe('{"at":"2026-12-15 17:00:00.123"}');
    expect(await wireOf({ at: { toJSON: () => new CustomStamp(0) } })).toBe('{"at":"1970-01-01 08:00:00"}');
    expect(await wireOf(runInNewContext('({ at: { toJSON: () => new Date(0) } })'))).toBe('{"at":"1970-01-01 08:00:00"}');
  });

  it('toJSON 不是函数的 Date 同样按内部槽输出', async () => {
    const detached = Object.assign(new Date(0), { toJSON: undefined });
    expect(await wireOf({ at: detached })).toBe('{"at":"1970-01-01 08:00:00"}');
  });

  it('L2 + Date：解出的明文即平台形态', async () => {
    const dek = fromBase64Url(vectors.inputs.aesKeyB64u!);
    const iv = fromBase64Url(vectors.inputs.aesIvB64u!);
    const draft = await makeClient().buildRequest(
      'POST',
      '/p',
      { at: new Date('2026-12-15T09:00:00.123Z') },
      { ...OPTIONS, level: 'L2', dek, iv },
    );

    const dekB64u = draft.headers['x-wop-encrypt']!.slice('L2;dek='.length);
    const payload = utf8Decode(await oaepUnwrap(fromBase64(PLAT_PRIV), fromBase64Url(dekB64u)));
    const parts = payload.split('$');
    const ct = fromBase64Url((JSON.parse(draft.wireBody) as { encrypted: string }).encrypted);
    const plain = utf8Decode(await aesGcmDecrypt(fromBase64Url(parts[1]!), fromBase64Url(parts[2]!), ct));
    expect(plain).toBe('{"at":"2026-12-15 17:00:00.123"}');
  });
});

describe('数值', () => {
  it('V13 二进制浮点 0.1 往返读回相等', async () => {
    const parsed = JSON.parse(await wireOf({ amount: 0.1 })) as { amount: number };
    expect(parsed.amount).toBe(0.1);
  });

  it('V11 超过 2^53−1 的整数在进入 SDK 前已失真（JS Number 限制），安全整数逐位保真', async () => {
    expect(await wireOf({ id: 1234567890123456789 })).toBe('{"id":1234567890123456800}');
    expect(await wireOf({ id: 9007199254740991 })).toBe('{"id":9007199254740991}');
    expect(await wireOf({ id: '1234567890123456789' })).toBe('{"id":"1234567890123456789"}');
  });

  it('V7–V10 纯日期与十进制在 JS 无对应类型：以 string 原文直发，字节不变', async () => {
    const raw = '{"day":"2026-12-15","amount":1.10,"tiny":0.0000001,"big":1000000000000000000000}';
    const draft = await makeClient().buildRequest('POST', '/p', raw, OPTIONS);
    expect(draft.wireBody).toBe(raw);
    expect(draft.headers['x-wop-content-digest']).toBe(independentDigest(raw));
  });
});

describe('与平台 JSON.stringify 逐字节相等（差分）', () => {
  class WithToJson {
    id = 7;
    toJSON(): { id: number } {
      return { id: this.id };
    }
  }
  class SelfToJson {
    x = 1;
    toJSON(): object {
      return this;
    }
  }
  const shared = { n: 1 };
  /** 类实例（自有 a = 1）：它原型上的 constructor 被改成 forged */
  const forgedClassInstance = (forged: typeof Error | typeof Promise): object => {
    class A {
      a = 1;
    }
    Reflect.set(A.prototype, 'constructor', forged);
    return new A();
  };
  /** 三层继承的类实例（自有 a = 1、b = 2）：中间层原型上的 constructor 被改成 forged */
  const forgedMiddleInstance = (forged: typeof Error | typeof Promise): object => {
    class Base {
      a = 1;
    }
    class Mid extends Base {
      b = 2;
    }
    class Leaf extends Mid {}
    Reflect.set(Mid.prototype, 'constructor', forged);
    return new Leaf();
  };
  const cases: Array<[string, unknown]> = [
    ['嵌套', { a: 1, b: [{ c: 'x' }, { d: [1, [2, [3]]] }], e: { f: { g: null } } }],
    ['稀疏数组', [, 1, , 2]],
    ['全空洞数组', new Array(3)],
    ['undefined 成员', { u: undefined, a: [undefined, 1] }],
    ['class 实例的原型方法不入列', new (class Order {
      id = 1;
      total(): number {
        return 1;
      }
    })()],
    ['symbol 键', { [Symbol('k')]: 1, a: 1 }],
    ['toJSON 对象', new WithToJson()],
    ['toJSON 的返回值', [{ toJSON: () => 'raw' }, { toJSON: () => undefined }, [{ toJSON: () => undefined }]]],
    ['顶层 toJSON 收到空属性名', { toJSON: (key: string) => key }],
    ['toJSON 收到属性名与下标', { a: { toJSON: (key: string) => key }, b: [{ toJSON: (key: string) => key }] }],
    ['toJSON 返回 this', new SelfToJson()],
    ['非函数的 toJSON 按普通属性序列化', { toJSON: 5 }],
    ['装箱的 Number / String / Boolean', [Object(5), Object('a"b'), Object(false)]],
    ['装箱值的自有可枚举属性被忽略', Object.assign(Object(5), { extra: 7 })],
    ['装箱值的 valueOf / toString 改写', [
      Object.assign(Object(5), { valueOf: () => 9 }),
      Object.assign(Object(5), { valueOf: null, toString: () => 3 }),
      Object.assign(Object('a'), { toString: () => 'b' }),
      Object.assign(Object(false), { valueOf: () => true }),
    ]],
    ['跨 realm 的装箱值', runInNewContext('[new Number(5), new String("x"), new Boolean(false)]')],
    ['unicode 与控制字符', { s: '\u{1F600}\b\f\n\r\t\u0000\u001f\u007f\u2028\u2029é', lone: '\ud800', q: '"\\/' }],
    ['整数键顺序', { b: 1, 2: 'two', 1: 'one', a: 2, 10: 'ten' }],
    ['null 原型对象', Object.assign(Object.create(null), { x: 1 })],
    ['自有 __proto__ 属性', JSON.parse('{"__proto__":{"polluted":1},"y":2}')],
    ['继承的可枚举属性不序列化', Object.assign(Object.create({ inherited: 1 }), { y: 2 })],
    ['getter', { get x() { return 1; }, y: 2 }],
    ['共享引用', { a: shared, b: shared, c: [shared, shared] }],
    ['数组非下标自有属性被忽略', Object.assign([1], { extra: 2 })],
    ['零字节的 ArrayBuffer / SharedArrayBuffer / DataView', { b: new ArrayBuffer(0), sb: new SharedArrayBuffer(0), d: new DataView(new ArrayBuffer(0)) }],
    ['TypedArray 与 Buffer 按自有可枚举属性输出', { u: new Uint8Array([1, 2]), b: Buffer.from([3, 4]) }],
    ['空对象、空数组与空 Map / Set', { o: {}, a: [], m: new Map(), s: new Set(), n: Object.create(null) }],
    ['自定义 Symbol.toStringTag 的普通对象', { [Symbol.toStringTag]: 'Map' }],
    ['自定义 Symbol.toStringTag 为 Error 的普通对象', Object.defineProperty({}, Symbol.toStringTag, { value: 'Error' })],
    ['影子化 @@toStringTag 的装箱 Number / String / Boolean', [
      withOwn(Object(5), Symbol.toStringTag, 'Object'),
      withOwn(Object('x'), Symbol.toStringTag, 'Object'),
      withOwn(Object(false), Symbol.toStringTag, 'Object'),
    ]],
    ['Map.prototype / RegExp.prototype 自身', { m: Map.prototype, r: RegExp.prototype }],
    ['已分离的 ArrayBuffer 按零字节放行', detachedPair().ab],
    ['原型上改写 @@toStringTag 的空 Map 子类', new TaggedMap()],
    ['原型上改写 @@toStringTag 的装箱 Number 子类', new TaggedNumber(5)],
    ['空 Map / Set 改写 size', { m: withOwn(new Map(), 'size', 5), s: withOwn(new Set(), 'size', 5) }],
    ['零字节缓冲区改写 byteLength', {
      b: withOwn(new ArrayBuffer(0), 'byteLength', 5),
      d: withOwn(new DataView(new ArrayBuffer(0)), 'byteLength', 5),
    }],
    ['空 Map / Set 与零字节缓冲区影子化 @@toStringTag', {
      m: withOwn(new Map(), Symbol.toStringTag, 'Object'),
      s: withOwn(new Set(), Symbol.toStringTag, 'Object'),
      b: withOwn(new ArrayBuffer(0), Symbol.toStringTag, 'Object'),
    }],
    ['Proxy 数组的 length 返回 2.9', { v: new Proxy([1, 2], { get(target, key, receiver) { return key === 'length' ? 2.9 : Reflect.get(target, key, receiver); } }) }],
    ['get 与 getPrototypeOf 陷阱都谎报的 Proxy', { m: new Proxy(new Map([['k', 'v']]), { get: () => 0, getPrototypeOf: () => null }) }],
    // 内容全在自有可枚举属性里的值不走探针：原型链上没有标签的内置实例按自有属性编码，内部内容丢弃
    ['原型被换成普通原型、带自有属性的非空 Map', { m: Object.assign(Object.setPrototypeOf(new Map([['k', 'v']]), {}), { note: 1 }) }],
    ['原型被换成普通原型、带自有属性的其他内置实例', [new Set(['k']), new ArrayBuffer(8), new SharedArrayBuffer(8), new DataView(new ArrayBuffer(8)), new WeakMap([[{}, 1]]), new WeakSet([{}]), Object(Symbol('s'))].map((builtin) => Object.assign(Object.setPrototypeOf(builtin, {}), { note: 1 }))],
    ['has 与 get 陷阱一起谎报、带自有属性的 Proxy 包装非空 Map', {
      m: new Proxy(Object.assign(new Map([['k', 'v']]), { note: 1 }), {
        has: () => false,
        get: (target, key, receiver) => (key === Symbol.toStringTag ? 0 : Reflect.get(target, key, receiver)),
      }),
    }],
    ['原型被换成普通原型的 Promise', { p: Object.setPrototypeOf(Promise.resolve(1), {}) }],
    ['Proxy 包装的 RegExp', { r: new Proxy(/x/g, {}) }],
    ['自有 constructor 属性指向原生 Error 构造器的对象', { x: Object.defineProperty({ p: 1 }, 'constructor', { value: Error, enumerable: false }) }],
    // 原型链上伪造的 constructor：源码文本像原生构造器不算数，这一级不是它的原型，按自有属性编码
    ['类实例原型的 constructor 被改成原生 Error', forgedClassInstance(Error)],
    ['类实例原型的 constructor 被改成原生 Promise', forgedClassInstance(Promise)],
    ['三层继承、中间层 constructor 被改成原生 Error 的类实例', forgedMiddleInstance(Error)],
    ['原型上的 constructor 指向原生 Error、带自有属性的对象', Object.assign(Object.create({ constructor: Error }), { x: 1 })],
    ['原型上的 constructor 指向原生 Promise、带自有属性的对象', Object.assign(Object.create({ constructor: Promise }), { x: 1 })],
    ['原型上的 constructor 指向原生 Error、无属性的对象', Object.create({ constructor: Error })],
    // 与内置构造器同名的用户类：名字与 prototype 都对得上，只有源码文本不是原生函数
    ['与原生构造器同名的用户类 Error 的实例', new (class Error {
      a = 1;
    })()],
    ['与原生构造器同名的用户类 Promise 的实例', new (class Promise {
      a = 1;
    })()],
    ['顶层空对象', {}],
    ['顶层空数组', []],
    ['二进制浮点', { a: 0.1, b: 1e21, c: 1e-7, d: -0, e: Number.MAX_SAFE_INTEGER, f: 5e-324, g: 1.7976931348623157e308 }],
    ['JS 调用方传原始值 true', true],
    ['JS 调用方传原始值 3', 3],
  ];

  it.each(cases)('%s', async (_, value) => {
    expect(await wireOf(value)).toBe(JSON.stringify(value));
  });

  it('数组长度进入遍历时读一次，与 JSON.stringify 逐字节相等', async () => {
    const growing = (): unknown[] => {
      const a: unknown[] = [0];
      Object.defineProperty(a, 0, {
        get() {
          a.length = 100;
          return 1;
        },
        enumerable: true,
        configurable: true,
      });
      return a;
    };
    expect(await wireOf({ v: growing() })).toBe(JSON.stringify({ v: growing() }));
    expect(await wireOf({ v: growing() })).toBe('{"v":[1]}');

    let reads = 0;
    const trapped = (): unknown =>
      new Proxy([1, 2], {
        get(target, key, receiver) {
          if (key === 'length') return ++reads === 1 ? 1 : 2;
          return Reflect.get(target, key, receiver);
        },
      });
    reads = 0;
    const ours = await wireOf({ v: trapped() });
    reads = 0;
    expect(ours).toBe(JSON.stringify({ v: trapped() }));
    expect(ours).toBe('{"v":[1]}');
  });
});

describe('不可编码的值', () => {
  const objectCycle: Record<string, unknown> = { name: 'loop' };
  objectCycle.self = objectCycle;
  const arrayCycle: unknown[] = [1];
  arrayCycle.push(arrayCycle);
  const cycleRoot: Record<string, unknown> = {};
  cycleRoot.via = { toJSON: () => cycleRoot };

  const FAILED = '请求体 JSON 序列化失败：';
  const NON_FINITE = `${FAILED}NaN / Infinity 没有忠实的 JSON 表示`;
  const BIGINT = `${FAILED}BigInt 没有忠实的 JSON 表示：请改用 string，或先自行序列化后以 string 传 body`;
  const CYCLE = `${FAILED}循环引用`;
  const DATE_RANGE = `${FAILED}Date 无效或年份不在 0001–9999，无法按 yyyy-MM-dd HH:mm:ss 编码`;
  const OPAQUE = `${FAILED}函数或 symbol 没有忠实的 JSON 表示：请从 body 中移除该值，或改用 string`;
  const HIDDEN = (type: string): string =>
    `${FAILED}${type} 没有忠实的 JSON 表示：请先转成普通对象或数组，或自行序列化后以 string 传 body`;
  const UNPRINTABLE = '请求体不可序列化为 JSON（顶层 toJSON 返回 undefined）';
  class PayError extends Error {}
  /** 原型上的 constructor 被删：实例与挂在它原型上的对象都只能沿原型链找到 Error.prototype */
  class DeletedConstructorError extends Error {}
  Reflect.deleteProperty(DeletedConstructorError.prototype, 'constructor');

  const cases: Array<[string, unknown, string]> = [
    ['V12 NaN', { amount: NaN }, NON_FINITE],
    ['V12 +Infinity', { amount: Infinity }, NON_FINITE],
    ['V12 -Infinity', { amount: -Infinity }, NON_FINITE],
    ['数组内的 NaN', [1, [NaN]], NON_FINITE],
    ['装箱的 NaN', Object(NaN), NON_FINITE],
    ['toJSON 返回的 NaN', { toJSON: () => NaN }, NON_FINITE],
    ['JS 调用方传顶层 NaN', NaN, NON_FINITE],
    ['V14 bigint', { amount: 10n }, BIGINT],
    ['数组内的 bigint', [1, 10n], BIGINT],
    ['装箱的 bigint', Object(10n), BIGINT],
    ['跨 realm 的装箱 bigint', runInNewContext('Object(10n)'), BIGINT],
    ['toJSON 返回的 bigint', { toJSON: () => 10n }, BIGINT],
    ['循环引用的对象', objectCycle, CYCLE],
    ['循环引用的数组', arrayCycle, CYCLE],
    ['经 toJSON 回到祖先', cycleRoot, CYCLE],
    ['无效 Date', new Date(NaN), DATE_RANGE],
    ['年份 0', new Date('0000-12-15T00:00:00Z'), DATE_RANGE],
    ['年份下界之前 1 毫秒', new Date('0000-12-31T15:59:59.999Z'), DATE_RANGE],
    ['年份 10000', new Date('+010000-01-01T00:00:00Z'), DATE_RANGE],
    ['Date 加 +08:00 偏移后溢出上界', new Date(8.64e15), DATE_RANGE],
    ['Date 下界之外', new Date(-8.64e15), DATE_RANGE],
    ['字段值为函数', { f: () => 1 }, OPAQUE],
    ['字段值为 symbol', { s: Symbol('s') }, OPAQUE],
    ['数组元素是函数', [1, [() => 1]], OPAQUE],
    ['数组元素是 symbol', [Symbol('s')], OPAQUE],
    ['toJSON 返回函数', { a: { toJSON: () => () => 1 } }, OPAQUE],
    ['toJSON 返回 symbol', { a: { toJSON: () => Symbol('s') } }, OPAQUE],
    ['装箱的 symbol', { y: Object(Symbol('s')) }, OPAQUE],
    ['跨 realm 的装箱 symbol', runInNewContext('({ y: Object(Symbol("s")) })'), OPAQUE],
    ['顶层 function', () => 1, OPAQUE],
    ['JS 调用方传顶层 symbol', Symbol('s'), OPAQUE],
    ['顶层 toJSON 返回 undefined', { toJSON: () => undefined }, UNPRINTABLE],
    ['非空 Map', { m: new Map([[1, 2]]) }, HIDDEN('Map')],
    ['非空 Set', { s: new Set([1]) }, HIDDEN('Set')],
    ['WeakMap', { w: new WeakMap() }, HIDDEN('WeakMap')],
    ['WeakSet', { w: new WeakSet() }, HIDDEN('WeakSet')],
    ['RegExp', { r: /x/g }, HIDDEN('RegExp')],
    ['Error', { e: new Error('x') }, HIDDEN('Error')],
    ['Error 子类', { e: new PayError('x') }, HIDDEN('Error')],
    ['Error 子类 DOMException', { e: new DOMException('x', 'Error') }, HIDDEN('DOMException')],
    ['Promise', { p: Promise.resolve(1) }, HIDDEN('Promise')],
    ['ArrayBuffer', { b: new ArrayBuffer(8) }, HIDDEN('ArrayBuffer')],
    ['SharedArrayBuffer', { b: new SharedArrayBuffer(8) }, HIDDEN('SharedArrayBuffer')],
    ['DataView', { d: new DataView(new ArrayBuffer(8)) }, HIDDEN('DataView')],
    ['跨 realm 的 Map', runInNewContext('({ m: new Map([[1, 2]]) })'), HIDDEN('Map')],
    ['跨 realm 的 Error', runInNewContext('({ e: new Error("x") })'), HIDDEN('Error')],
    ['影子化 size 的非空 Map', { m: withOwn(new Map([[1, 2]]), 'size', 0) }, HIDDEN('Map')],
    ['影子化 size 的非空 Set', { s: withOwn(new Set([1]), 'size', 0) }, HIDDEN('Set')],
    ['影子化 byteLength 的 ArrayBuffer', { b: withOwn(new ArrayBuffer(8), 'byteLength', 0) }, HIDDEN('ArrayBuffer')],
    ['影子化 byteLength 的 SharedArrayBuffer', { b: withOwn(new SharedArrayBuffer(8), 'byteLength', 0) }, HIDDEN('SharedArrayBuffer')],
    ['影子化 byteLength 的 DataView', { d: withOwn(new DataView(new ArrayBuffer(8)), 'byteLength', 0) }, HIDDEN('DataView')],
    ['影子化 @@toStringTag 的非空 Map', { m: withOwn(new Map([[1, 2]]), Symbol.toStringTag, 'Object') }, HIDDEN('Map')],
    ['影子化 @@toStringTag 的非空 Set', { s: withOwn(new Set([1]), Symbol.toStringTag, 'Object') }, HIDDEN('Set')],
    ['影子化 @@toStringTag 的 ArrayBuffer', { b: withOwn(new ArrayBuffer(8), Symbol.toStringTag, 'Object') }, HIDDEN('ArrayBuffer')],
    ['影子化 @@toStringTag 的 SharedArrayBuffer', { b: withOwn(new SharedArrayBuffer(8), Symbol.toStringTag, 'Object') }, HIDDEN('SharedArrayBuffer')],
    ['影子化 @@toStringTag 的 DataView', { d: withOwn(new DataView(new ArrayBuffer(8)), Symbol.toStringTag, 'Object') }, HIDDEN('DataView')],
    ['影子化 @@toStringTag 的 RegExp', { r: withOwn(/x/g, Symbol.toStringTag, 'Object') }, HIDDEN('RegExp')],
    ['影子化 @@toStringTag 的 Error', { e: withOwn(new Error('x'), Symbol.toStringTag, 'Object') }, HIDDEN('Error')],
    ['影子化 @@toStringTag 的 WeakMap', { w: withOwn(new WeakMap(), Symbol.toStringTag, 'Object') }, HIDDEN('WeakMap')],
    ['影子化 @@toStringTag 的 WeakSet', { w: withOwn(new WeakSet(), Symbol.toStringTag, 'Object') }, HIDDEN('WeakSet')],
    ['影子化 @@toStringTag 的 Promise', { p: withOwn(Promise.resolve(1), Symbol.toStringTag, 'Object') }, HIDDEN('Promise')],
    ['已分离缓冲区上的 DataView', { d: detachedPair().dv }, HIDDEN('DataView')],
    // Proxy 穿不透内部槽探针：按它对外呈现的内置标签报错
    ['Proxy 包装的非空 Map', { m: new Proxy(new Map([[1, 2]]), {}) }, HIDDEN('Map')],
    ['Proxy 包装的空 Map', { m: new Proxy(new Map(), {}) }, HIDDEN('Map')],
    ['Proxy 包装的 Set', { s: new Proxy(new Set([1]), {}) }, HIDDEN('Set')],
    ['Proxy 包装的 WeakMap', { w: new Proxy(new WeakMap(), {}) }, HIDDEN('WeakMap')],
    ['Proxy 包装的 ArrayBuffer', { b: new Proxy(new ArrayBuffer(8), {}) }, HIDDEN('ArrayBuffer')],
    ['Proxy 包装的 SharedArrayBuffer', { b: new Proxy(new SharedArrayBuffer(8), {}) }, HIDDEN('SharedArrayBuffer')],
    ['Proxy 包装的 Promise', { p: new Proxy(Promise.resolve(1), {}) }, HIDDEN('Promise')],
    ['Proxy 包装的空 Set', { s: new Proxy(new Set(), {}) }, HIDDEN('Set')],
    ['Proxy 包装的空 ArrayBuffer', { b: new Proxy(new ArrayBuffer(0), {}) }, HIDDEN('ArrayBuffer')],
    ['Proxy 包装的 DataView', { d: new Proxy(new DataView(new ArrayBuffer(8)), {}) }, HIDDEN('DataView')],
    ['Proxy 包装的 WeakSet', { w: new Proxy(new WeakSet(), {}) }, HIDDEN('WeakSet')],
    // 只挂内置原型、没有内部槽的对象：探针抛错，同样按标签报错
    ['只挂 Map.prototype 的对象', Object.create(Map.prototype), HIDDEN('Map')],
    ['只挂 Set.prototype 的对象', Object.create(Set.prototype), HIDDEN('Set')],
    ['只挂 ArrayBuffer.prototype 的对象', Object.create(ArrayBuffer.prototype), HIDDEN('ArrayBuffer')],
    ['只挂 SharedArrayBuffer.prototype 的对象', Object.create(SharedArrayBuffer.prototype), HIDDEN('SharedArrayBuffer')],
    ['只挂 DataView.prototype 的对象', Object.create(DataView.prototype), HIDDEN('DataView')],
    ['只挂 WeakMap.prototype 的对象', Object.create(WeakMap.prototype), HIDDEN('WeakMap')],
    ['只挂 WeakSet.prototype 的对象', Object.create(WeakSet.prototype), HIDDEN('WeakSet')],
    ['原型链上的 @@toStringTag 冒用 Map', Object.create({ [Symbol.toStringTag]: 'Map' }), HIDDEN('Map')],
    ['原型链上的 @@toStringTag 冒用 Error', Object.create({ [Symbol.toStringTag]: 'Error' }), HIDDEN('Error')],
    ['原型链上的 @@toStringTag 冒用 Promise', Object.create({ [Symbol.toStringTag]: 'Promise' }), HIDDEN('Promise')],
    // 其余内置类型各有走标签的用例（Proxy 包装、换了原型）；RegExp 实例由 source 槽探针拦住，Proxy 包装的 RegExp 标签读作 Object（差分表），冒用标签是唯一靠标签命中这一项的形态
    ['原型链上的 @@toStringTag 冒用 RegExp', Object.create({ [Symbol.toStringTag]: 'RegExp' }), HIDDEN('RegExp')],
    ['原型链挂在 Error.prototype 上的对象', Object.create(Error.prototype), HIDDEN('Error')],
    ['原型链改挂 Error.prototype 的普通对象', Object.setPrototypeOf({}, Error.prototype), HIDDEN('Error')],
    // constructor 与这一级原型对得上才算：内置原型的真实后代仍然报错
    ['跨 realm、原型链挂在 Error.prototype 上、带自有属性的对象', runInNewContext('Object.assign(Object.create(Error.prototype), { code: 5 })'), HIDDEN('Error')],
    ['原型链挂在 TypeError.prototype 上、带自有属性的对象', Object.assign(Object.create(TypeError.prototype), { code: 5 }), HIDDEN('Error')],
    ['constructor 被删、原型链挂在 Error.prototype 上、带自有属性的对象', Object.assign(Object.create(DeletedConstructorError.prototype), { code: 5 }), HIDDEN('Error')],
    ['原型链挂在 Promise.prototype 上的对象', Object.create(Promise.prototype), HIDDEN('Promise')],
    ['跨 realm、原型链挂在 Promise.prototype 上、带自有属性的对象', runInNewContext('Object.assign(Object.create(Promise.prototype), { x: 1 })'), HIDDEN('Promise')],
    // Promise 与 Error 同样按原型链认，不依赖 @@toStringTag
    ['原型上改写 @@toStringTag 的 Promise 子类', { p: TaggedPromise.resolve(1) }, HIDDEN('Promise')],
    ['原型上 @@toStringTag 不是字符串的 Promise 子类', { p: TaglessPromise.resolve(1) }, HIDDEN('Promise')],
    ['跨 realm、原型上改写 @@toStringTag 的 Promise 子类', runInNewContext('({ p: new (class extends Promise { get [Symbol.toStringTag]() { return "P"; } })(() => {}) })'), HIDDEN('Promise')],
    ['原型链上没有标签的 Promise', { p: runInNewContext('Reflect.deleteProperty(Promise.prototype, Symbol.toStringTag); Promise.resolve(1)') }, HIDDEN('Promise')],
    ['原型链挂在 Promise 子类原型上、带自有属性的对象', Object.assign(Object.create(TaggedPromise.prototype), { x: 1 }), HIDDEN('Promise')],
    // 标签只从原型链读：自有 @@toStringTag 影子与 Proxy 的 get 陷阱不再挡住回退标签
    ['影子化 @@toStringTag 的已分离缓冲区上的 DataView', { d: withOwn(detachedPair().dv, Symbol.toStringTag, 'Object') }, HIDDEN('DataView')],
    ['Proxy 包装的非空 Map，目标影子化 @@toStringTag', { m: new Proxy(withOwn(new Map([[1, 2]]), Symbol.toStringTag, 'Object'), {}) }, HIDDEN('Map')],
    ['get 陷阱谎报的 Proxy 包装非空 Map', { m: new Proxy(new Map([[1, 2]]), { get: () => 0 }) }, HIDDEN('Map')],
    // 将被编成 {} 的值仍走探针：原型链上没有标签，按内部槽报错
    ['原型被换成普通原型的非空 Map', { m: Object.setPrototypeOf(new Map([['k', 'v']]), {}) }, HIDDEN('Map')],
    ['原型被换成普通原型的非空 Set', { s: Object.setPrototypeOf(new Set(['k']), {}) }, HIDDEN('Set')],
    ['原型被换成普通原型的 ArrayBuffer', { b: Object.setPrototypeOf(new ArrayBuffer(8), {}) }, HIDDEN('ArrayBuffer')],
    ['原型被换成普通原型的 SharedArrayBuffer', { b: Object.setPrototypeOf(new SharedArrayBuffer(8), {}) }, HIDDEN('SharedArrayBuffer')],
    ['原型被换成普通原型的 DataView', { d: Object.setPrototypeOf(new DataView(new ArrayBuffer(8)), {}) }, HIDDEN('DataView')],
    ['原型被换成普通原型的 WeakMap', { w: Object.setPrototypeOf(new WeakMap([[{}, 1]]), {}) }, HIDDEN('WeakMap')],
    ['原型被换成普通原型的 WeakSet', { w: Object.setPrototypeOf(new WeakSet([{}]), {}) }, HIDDEN('WeakSet')],
    ['原型被换成普通原型的装箱 bigint', { b: Object.setPrototypeOf(Object(10n), {}) }, BIGINT],
    ['原型链改挂 Error.prototype、带自有属性的普通对象', { e: Object.setPrototypeOf({ code: 5 }, Error.prototype) }, HIDDEN('Error')],
    ['跨 realm、原型链挂在 Error.prototype 上的对象', { e: runInNewContext('Object.setPrototypeOf({}, Error.prototype)') }, HIDDEN('Error')],
    ['跨 realm、原型链挂在 Error.prototype 上、带自有属性的对象', { e: runInNewContext('Object.setPrototypeOf({ code: 5 }, Error.prototype)') }, HIDDEN('Error')],
    ['跨 realm 的 Error', { e: runInNewContext('new TypeError("x")') }, HIDDEN('Error')],
    ['跨 realm 的 Error 子类', { e: runInNewContext('new (class extends RangeError {})("x")') }, HIDDEN('Error')],
    ['跨 realm 的 Error + 影子化 @@toStringTag', { e: withOwn(runInNewContext('new Error("x")'), Symbol.toStringTag, 'Object') }, HIDDEN('Error')],
    ['跨 realm 的 Promise + 影子化 @@toStringTag', { p: withOwn(runInNewContext('Promise.resolve(1)'), Symbol.toStringTag, 'Object') }, HIDDEN('Promise')],
    ['Proxy 包装的 Error', { e: new Proxy(new Error('x'), {}) }, HIDDEN('Error')],
    ['原型链被换掉的 Error', { e: Object.setPrototypeOf(new Error('x'), Object.prototype) }, HIDDEN('Error')],
    ['原型上改写 @@toStringTag 的 Map 子类', { m: new TaggedMap([[1, 2]]) }, HIDDEN('Map')],
    ['原型上改写 @@toStringTag 的 Error 子类', { e: new TaggedError('x') }, HIDDEN('Error')],
  ];

  it.each(cases)('%s → 配置类错误，且不签名、不联网', async (_, body, message) => {
    const client = makeClient();
    let sent = 0;
    client.setTransport({
      async send() {
        sent += 1;
        return { status: 200, headers: {}, body: '' };
      },
    });
    vi.mocked(rsaSign).mockClear();
    const asBody = body as string | object;
    const configurationError = { name: 'WopError', category: 'configuration', message };

    await expect(client.buildRequest('POST', '/p', asBody)).rejects.toMatchObject(configurationError);
    await expect(client.execute('POST', '/p', asBody)).rejects.toMatchObject(configurationError);
    await expect(client.send('POST', '/p', asBody)).rejects.toMatchObject(configurationError);
    expect(vi.mocked(rsaSign).mock.calls.length).toBe(0);
    expect(sent).toBe(0);
  });

  it('原型被换成普通原型、带自有属性的装箱 bigint 按自有属性编码', async () => {
    const boxed = Object.assign(Object.setPrototypeOf(Object(10n), {}), { note: 1 });
    expect(await wireOf({ b: boxed })).toBe('{"b":{"note":1}}');
  });

  it('内置原型上的 @@toStringTag 被删：带自有属性的非空 Map 按自有属性编码，不带的仍报错', async () => {
    const tag = Object.getOwnPropertyDescriptor(Map.prototype, Symbol.toStringTag)!;
    Reflect.deleteProperty(Map.prototype, Symbol.toStringTag);
    try {
      const withProp = Object.assign(new Map([['k', 'v']]), { note: 1 });
      expect(await wireOf({ m: withProp })).toBe(JSON.stringify({ m: withProp }));
      await expect(makeClient().buildRequest('POST', '/p', { m: new Map([['k', 'v']]) })).rejects.toMatchObject({
        category: 'configuration',
        message: expect.stringContaining('Map 没有忠实的 JSON 表示'),
      });
    } finally {
      Object.defineProperty(Map.prototype, Symbol.toStringTag, tag);
    }
  });

  it('getter 抛出的异常归为配置类错误，cause 保留原异常', async () => {
    const boom = new RangeError('boom');
    await expect(makeClient().buildRequest('POST', '/p', { get x(): number { throw boom; } })).rejects.toMatchObject({
      name: 'WopError',
      category: 'configuration',
      message: `${FAILED}boom`,
      cause: boom,
    });
  });

  it('toJSON 抛出的异常归为配置类错误', async () => {
    const boom = new RangeError('tj');
    await expect(makeClient().buildRequest('POST', '/p', { toJSON(): number { throw boom; } })).rejects.toMatchObject({
      name: 'WopError',
      category: 'configuration',
      message: `${FAILED}tj`,
      cause: boom,
    });
  });
});

describe('数组长度按 ToLength 转换', () => {
  const proxyOf = (length: () => unknown): unknown =>
    new Proxy([1, 2], {
      get(target, key, receiver) {
        return key === 'length' ? length() : Reflect.get(target, key, receiver);
      },
    });

  it('length 返回对象时 valueOf 只调用一次，与 JSON.stringify 逐字节相等', async () => {
    let calls = 0;
    const body = (): { v: unknown } => ({ v: proxyOf(() => ({ valueOf: () => ++calls })) });
    calls = 0;
    const expected = JSON.stringify(body());
    expect(calls).toBe(1);
    calls = 0;
    expect(await wireOf(body())).toBe(expected);
    expect(calls).toBe(1);
    expect(expected).toBe('{"v":[1]}');
  });

  it('上界 2^32−1、负数与 NaN 归 0、小数截断', () => {
    expect(toLength(2 ** 32)).toBe(2 ** 32 - 1);
    expect(toLength(Infinity)).toBe(2 ** 32 - 1);
    expect(toLength(2 ** 32 - 1)).toBe(2 ** 32 - 1);
    expect(toLength(-1)).toBe(0);
    expect(toLength(-Infinity)).toBe(0);
    expect(toLength(NaN)).toBe(0);
    expect(toLength(undefined)).toBe(0);
    expect(toLength(2.9)).toBe(2);
    expect(toLength('2.9')).toBe(2);
    expect(toLength(true)).toBe(1);
    expect(() => toLength(2n)).toThrow(TypeError);
    expect(() => toLength(Symbol('s'))).toThrow(TypeError);
  });

  it('length 返回 bigint 时归为配置类错误，cause 是 TypeError（与 JSON.stringify 同）', async () => {
    expect(() => JSON.stringify({ v: proxyOf(() => 2n) })).toThrow(TypeError);
    const client = makeClient();
    let sent = 0;
    client.setTransport({
      async send() {
        sent += 1;
        return { status: 200, headers: {}, body: '' };
      },
    });
    const body = { v: proxyOf(() => 2n) };
    const error: WopError = await client.buildRequest('POST', '/p', body).then(
      () => {
        throw new Error('应当拒绝');
      },
      (e: WopError) => e,
    );
    expect(error).toMatchObject({ name: 'WopError', category: 'configuration' });
    expect(error.cause).toBeInstanceOf(TypeError);
    await expect(client.execute('POST', '/p', body)).rejects.toMatchObject({ name: 'WopError', category: 'configuration' });
    expect(sent).toBe(0);
  });
});

describe('原始值不读 toJSON', () => {
  const FAILED = '请求体 JSON 序列化失败：';

  /** 临时给内置原型加 toJSON，用完即删，不外溢到其他用例 */
  const withPrototypeToJSON = async <T>(proto: object, toJSON: unknown, run: () => Promise<T>): Promise<T> => {
    expect(Object.prototype.hasOwnProperty.call(proto, 'toJSON')).toBe(false);
    Object.defineProperty(proto, 'toJSON', { value: toJSON, writable: true, configurable: true });
    try {
      return await run();
    } finally {
      delete (proto as { toJSON?: unknown }).toJSON;
    }
  };

  it.each([
    ['Number.prototype', Number.prototype, { x: 5 }],
    ['String.prototype', String.prototype, { x: 's' }],
    ['Boolean.prototype', Boolean.prototype, { x: true }],
  ])('%s 的 toJSON 改写不影响原始值，与 JSON.stringify 逐字节相等', async (_, proto, body) => {
    await withPrototypeToJSON(proto, () => 1, async () => {
      expect(await wireOf(body)).toBe(JSON.stringify(body));
    });
  });

  it('Symbol.prototype 的 toJSON 改写不能绕过 symbol 报错', async () => {
    const body = { x: Symbol('s') };
    await withPrototypeToJSON(Symbol.prototype, () => 's', async () => {
      expect(JSON.stringify(body)).toBe('{}');
      await expect(wireOf(body)).rejects.toMatchObject({
        name: 'WopError',
        category: 'configuration',
        message: `${FAILED}函数或 symbol 没有忠实的 JSON 表示：请从 body 中移除该值，或改用 string`,
      });
    });
  });

  it('BigInt.prototype 的 toJSON 改写后原始 bigint 仍按 O6.6 报错，装箱值以 toJSON 为准', async () => {
    const primitive = { amount: 10n };
    const boxed = { amount: Object(10n) };
    await withPrototypeToJSON(
      BigInt.prototype,
      function (this: bigint) {
        return this.toString();
      },
      async () => {
        expect(JSON.stringify(primitive)).toBe('{"amount":"10"}');
        await expect(wireOf(primitive)).rejects.toMatchObject({
          name: 'WopError',
          category: 'configuration',
          message: `${FAILED}BigInt 没有忠实的 JSON 表示：请改用 string，或先自行序列化后以 string 传 body`,
        });
        expect(await wireOf(boxed)).toBe('{"amount":"10"}');
      },
    );
  });
});

describe('原型上的 toJSON 每个属性位只调用一次', () => {
  /** 临时给内置原型装 toJSON，用完即删，不外溢到其他用例；run 结束后连带返回它被调用的次数 */
  const countPrototypeToJSON = async <T>(
    proto: object,
    toJSON: (receiver: unknown, key: string) => unknown,
    run: () => Promise<T>,
  ): Promise<{ result: T; calls: number }> => {
    expect(Object.prototype.hasOwnProperty.call(proto, 'toJSON')).toBe(false);
    let calls = 0;
    // 必须是普通函数：JSON.stringify 以属性值为 this、属性名为参数调用它
    Object.defineProperty(proto, 'toJSON', {
      value: function (this: unknown, key: string) {
        calls += 1;
        return toJSON(this, key);
      },
      writable: true,
      configurable: true,
    });
    try {
      return { result: await run(), calls };
    } finally {
      Reflect.deleteProperty(proto, 'toJSON');
    }
  };
  const doubleNumbers = (receiver: unknown): unknown[] => (receiver as unknown[]).map((x) => (typeof x === 'number' ? x * 2 : x));

  it.each([
    ['{a:[1]}', { a: [1] }, '{"a":[2]}'],
    ['顶层 [1]', [1], '[2]'],
    ['嵌套 {a:[{b:[1]}]}', { a: [{ b: [1] }] }, '{"a":[{"b":[2]}]}'],
  ])('Array.prototype.toJSON 把数字翻倍：%s，输出与 JSON.stringify 逐字节相等', async (_, body, expected) => {
    const { result } = await countPrototypeToJSON(Array.prototype, doubleNumbers, async () => ({ sdk: await wireOf(body), json: JSON.stringify(body) }));
    expect(result.json).toBe(expected);
    expect(result.sdk).toBe(result.json);
  });

  it('Array.prototype.toJSON 的调用次数与 JSON.stringify 相同', async () => {
    const body = { a: [1], b: [2], c: [[3]] };
    const identity = (array: unknown): unknown => array;
    const { calls: expected } = await countPrototypeToJSON(Array.prototype, identity, async () => JSON.stringify(body));
    expect(expected).toBe(4);
    const { calls, result } = await countPrototypeToJSON(Array.prototype, identity, () => wireOf(body));
    expect(result).toBe(JSON.stringify(body));
    expect(calls).toBe(expected);
  });

  it('Object.prototype.toJSON：重建的数组不被二次调用', async () => {
    // 数组自己的 toJSON 不是函数：JSON.stringify 不调它，数组原样进输出
    const inner = withOwn([1], 'toJSON', undefined);
    const body = { any: 1 };
    const counted = await countPrototypeToJSON(Object.prototype, () => ({ a: inner }), async () => ({
      sdk: await wireOf(body),
      json: JSON.stringify(body),
    }));
    expect(counted.result.json).toBe('{"a":[1]}');
    expect(counted.result.sdk).toBe(counted.result.json);
    expect(counted.calls).toBe(2);
  });
});

describe('序列化抛出的不是 Error 时仍归为配置类错误', () => {
  const FAILED = '请求体 JSON 序列化失败：';

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['字符串', 'plain'],
    [
      'message getter 会抛错的对象',
      {
        get message(): string {
          throw new RangeError('boom');
        },
      },
    ],
  ])('getter 抛出 %s', async (_, thrown) => {
    const body = { get x(): never { throw thrown; } };
    await expect(wireOf(body)).rejects.toMatchObject({ name: 'WopError', category: 'configuration', message: `${FAILED}${String(thrown)}` });
  });

  it('toJSON 抛出 undefined', async () => {
    await expect(wireOf({ toJSON: (): never => { throw undefined; } })).rejects.toMatchObject({
      name: 'WopError',
      category: 'configuration',
      message: `${FAILED}undefined`,
    });
  });

  // 取文案（instanceof、message、String()）自己会再抛：仍然归为配置类错误，带上原异常
  it.each([
    ['不能转字符串的 null 原型对象', (): unknown => Object.create(null)],
    [
      'message getter 会抛错的 Error 实例',
      (): unknown => {
        const error = new Error('boom');
        Object.defineProperty(error, 'message', { get(): string { throw new RangeError('boom'); } });
        return error;
      },
    ],
    ['toString 会抛错的普通对象', (): unknown => ({ toString(): string { throw 1; } })],
  ])('取文案时再抛：%s', async (_, thrownOf) => {
    const thrown = thrownOf();
    const rejection = await wireOf({ get x(): never { throw thrown; } }).then(
      () => undefined,
      (error: unknown) => error as WopError,
    );
    expect(rejection).toMatchObject({ name: 'WopError', category: 'configuration', message: `${FAILED}<不可读的异常>` });
    expect(rejection?.cause).toBe(thrown);
  });
});

describe('运行环境', () => {
  it('无 SharedArrayBuffer 的环境下模块可加载，带影子标签的普通对象仍走 {}', async () => {
    vi.stubGlobal('SharedArrayBuffer', undefined);
    vi.resetModules();
    try {
      const { encodeJsonBody } = await import('../src/jsonBody');
      expect(encodeJsonBody({ a: 1 })).toBe('{"a":1}');
      expect(encodeJsonBody(withOwn({ a: 1 }, Symbol.toStringTag, 'Object'))).toBe('{"a":1}');
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('Function.prototype.toString 被改成常量：带原型的对象照常编码，挂在 Error.prototype 上的对象仍报错', async () => {
    const toString = vi.spyOn(Function.prototype, 'toString').mockReturnValue('function () { [native code] }');
    vi.resetModules();
    try {
      const { encodeJsonBody } = await import('../src/jsonBody');
      const instance = new (class {
        a = 1;
      })();
      expect(encodeJsonBody({ a: 1 })).toBe('{"a":1}');
      expect(encodeJsonBody(instance)).toBe('{"a":1}');
      expect(() => encodeJsonBody(runInNewContext('Object.assign(Object.create(Error.prototype), { code: 5 })'))).toThrow(/^Error 没有忠实的 JSON 表示/);
    } finally {
      toString.mockRestore();
      vi.resetModules();
    }
  });
});
