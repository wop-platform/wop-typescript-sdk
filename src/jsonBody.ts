/**
 * 请求体 value 态的 JSON 编码（附录 O6）。
 *
 * 预遍历把 body 复制为只含 JSON 安全值的树，再交平台 `JSON.stringify`。遍历规则与
 * `JSON.stringify` 逐条对齐，只有两处分歧：`Date` 按 +08:00 墙钟输出 `yyyy-MM-dd HH:mm:ss`
 * （亚秒非零追加 `.SSS`）；NaN / Infinity、BigInt、循环引用、无效日期没有忠实的 JSON 表示，
 * 抛 `TypeError`（调用方包成 configuration 类）。
 */

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** 预遍历中被 `JSON.stringify` 省略的值（undefined / function / symbol）的占位 */
const OMITTED = Symbol();

/** +08:00 墙钟相对 UTC 的偏移：纪元毫秒加上它之后，UTC 字段即 +08:00 墙钟 */
const UTC8_OFFSET_MS = 28_800_000;

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/** 时间点取内建槽：实例上改写的 getTime 不生效，与 `JSON.stringify` 同 */
function formatDateTime(date: unknown): string {
  const wallClock = new Date(Date.prototype.getTime.call(date) + UTC8_OFFSET_MS);
  const year = wallClock.getUTCFullYear();
  if (!(year >= 0 && year <= 9999)) {
    throw new TypeError('Date 无效或年份超出 0000–9999，无法按 yyyy-MM-dd HH:mm:ss 编码');
  }
  const day = `${pad(year, 4)}-${pad(wallClock.getUTCMonth() + 1, 2)}-${pad(wallClock.getUTCDate(), 2)}`;
  const time = `${pad(wallClock.getUTCHours(), 2)}:${pad(wallClock.getUTCMinutes(), 2)}:${pad(wallClock.getUTCSeconds(), 2)}`;
  const millis = wallClock.getUTCMilliseconds();
  return millis === 0 ? `${day} ${time}` : `${day} ${time}.${pad(millis, 3)}`;
}

const objectTag = Object.prototype.toString;
const STOCK_TOJSON_SOURCE = Function.prototype.toString.call(Date.prototype.toJSON);

/** 跨 realm（vm、iframe）的内置对象不满足 instanceof，按内置标签识别 */
function tagged(value: unknown, tag: string): boolean {
  return objectTag.call(value) === `[object ${tag}]`;
}

/**
 * 内建 Date.toJSON 的判定：同 realm 比引用；跨 realm 引用不同源，比原生函数的源码文本。
 * 改写了 toJSON 的子类与实例，函数源码不是原生文本，以改写为准。
 */
function hasStockToJSON(value: unknown, toJSON: Function): boolean {
  const stock = toJSON === Date.prototype.toJSON || Function.prototype.toString.call(toJSON) === STOCK_TOJSON_SOURCE;
  return stock && (value instanceof Date || tagged(value, 'Date'));
}

/** 与 `JSON.stringify` 同：装箱 Number / String 的 valueOf、toString 改写生效，Boolean 只取内部槽 */
function unbox(value: unknown): unknown {
  if (value instanceof Number || tagged(value, 'Number')) return Number(value);
  if (value instanceof String || tagged(value, 'String')) return String(value);
  if (value instanceof Boolean || tagged(value, 'Boolean')) return Boolean.prototype.valueOf.call(value);
  if (value instanceof BigInt || tagged(value, 'BigInt')) return BigInt.prototype.valueOf.call(value);
  return value;
}

function visitProperty(value: unknown, key: string, ancestors: Set<object>): JsonValue | typeof OMITTED {
  const toJSON = (value as { toJSON?: unknown } | null | undefined)?.toJSON;
  if (typeof toJSON === 'function') {
    if (hasStockToJSON(value, toJSON)) return formatDateTime(value);
    value = toJSON.call(value, key);
  }
  return visitValue(value, ancestors);
}

/** 值位不再走 toJSON 钩子：`JSON.stringify` 每个属性位只调一次，钩子返回的 Date 按普通对象展开 */
function visitValue(value: unknown, ancestors: Set<object>): JsonValue | typeof OMITTED {
  value = unbox(value);
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      if (Number.isFinite(value)) return value;
      throw new TypeError('NaN / Infinity 没有忠实的 JSON 表示');
    case 'bigint':
      throw new TypeError('BigInt 没有忠实的 JSON 表示：请改用 string，或先自行序列化后以 string 传 body');
    case 'object':
      return visitContainer(value, ancestors);
    default:
      return OMITTED;
  }
}

/** ancestors 是当前路径上的祖先集：共享引用合法，只有祖先重现才是循环引用 */
function visitContainer(value: object, ancestors: Set<object>): JsonValue {
  if (ancestors.has(value)) throw new TypeError('循环引用');
  ancestors.add(value);
  const json = Array.isArray(value) ? visitArray(value, ancestors) : visitProperties(value, ancestors);
  ancestors.delete(value);
  return json;
}

function visitArray(value: readonly unknown[], ancestors: Set<object>): JsonValue[] {
  const out: JsonValue[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = visitProperty(value[i], String(i), ancestors);
    out.push(item === OMITTED ? null : item);
  }
  return out;
}

function visitProperties(value: object, ancestors: Set<object>): { [key: string]: JsonValue } {
  // null 原型：自有属性名为 __proto__ 时，赋值不得改写原型
  const out: { [key: string]: JsonValue } = Object.create(null);
  for (const key of Object.keys(value)) {
    const item = visitProperty(Reflect.get(value, key), key, ancestors);
    if (item !== OMITTED) out[key] = item;
  }
  return out;
}

/**
 * 把 value 态 body 编码为 wire 字符串；undefined = 顶层是 function / symbol。
 * 编码失败一律抛出（`TypeError` 或调用方 getter / toJSON 抛出的原异常），由 normalizeBody 归类。
 */
export function encodeJsonBody(body: object): string | undefined {
  const json = visitProperty(body, '', new Set());
  return json === OMITTED ? undefined : JSON.stringify(json);
}
