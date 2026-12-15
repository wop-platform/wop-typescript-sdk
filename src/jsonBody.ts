/**
 * 请求体 value 态的 JSON 编码（附录 O6）。
 *
 * 预遍历把 body 复制为只含 JSON 安全值的树，再交平台 `JSON.stringify`。遍历规则与
 * `JSON.stringify` 逐条对齐，分歧只有两类：`Date` 按 +08:00 墙钟输出 `yyyy-MM-dd HH:mm:ss`
 * （亚秒非零追加 `.SSS`）；没有忠实 JSON 表示的值（NaN / Infinity、BigInt、function、symbol、
 * 循环引用、超界日期、内容只在内部状态的内置对象）抛 `TypeError`，调用方包成 configuration 类。
 */

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** 预遍历中被 `JSON.stringify` 省略的值（undefined）的占位 */
const OMITTED = Symbol();

/** 内部槽探针未命中：值不是该内置类型 */
const NO_SLOT = Symbol();

/** +08:00 墙钟相对 UTC 的偏移：纪元毫秒加上它之后，UTC 字段即 +08:00 墙钟 */
const UTC8_OFFSET_MS = 28_800_000;

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/** 时间点取内部槽，有意不对齐实例改写的 valueOf / toISOString（`JSON.stringify` 会读它们） */
function formatDateTime(epochMillis: number): string {
  const wallClock = new Date(epochMillis + UTC8_OFFSET_MS);
  const year = wallClock.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) {
    throw new TypeError('Date 无效或年份不在 0001–9999，无法按 yyyy-MM-dd HH:mm:ss 编码');
  }
  const day = `${pad(year, 4)}-${pad(wallClock.getUTCMonth() + 1, 2)}-${pad(wallClock.getUTCDate(), 2)}`;
  const time = `${pad(wallClock.getUTCHours(), 2)}:${pad(wallClock.getUTCMinutes(), 2)}:${pad(wallClock.getUTCSeconds(), 2)}`;
  const millis = wallClock.getUTCMilliseconds();
  return millis === 0 ? `${day} ${time}` : `${day} ${time}.${pad(millis, 3)}`;
}

const DATE_GET_TIME = Date.prototype.getTime;
const NUMBER_VALUE_OF = Number.prototype.valueOf;
const STRING_VALUE_OF = String.prototype.valueOf;
const BOOLEAN_VALUE_OF = Boolean.prototype.valueOf;
const BIGINT_VALUE_OF = BigInt.prototype.valueOf;
const SYMBOL_VALUE_OF = Symbol.prototype.valueOf;

/** 内置原型上的 getter：调用即内部槽品牌校验，不是该内置类型时抛 TypeError */
function getterOf<T>(proto: object, key: PropertyKey): (this: unknown) => T {
  return Object.getOwnPropertyDescriptor(proto, key)!.get!;
}

const MAP_SIZE = getterOf<number>(Map.prototype, 'size');
const SET_SIZE = getterOf<number>(Set.prototype, 'size');
const ARRAY_BUFFER_BYTE_LENGTH = getterOf<number>(ArrayBuffer.prototype, 'byteLength');
const SHARED_ARRAY_BUFFER_BYTE_LENGTH =
  typeof SharedArrayBuffer === 'function' ? getterOf<number>(SharedArrayBuffer.prototype, 'byteLength') : undefined;
const DATA_VIEW_BYTE_LENGTH = getterOf<number>(DataView.prototype, 'byteLength');
const REGEXP_SOURCE = getterOf<string>(RegExp.prototype, 'source');

/** 内部槽探针：调用成功返回槽值，不是该内置类型时返回 NO_SLOT */
function slotOf<T>(probe: (this: unknown) => T, value: unknown): T | typeof NO_SLOT {
  try {
    return probe.call(value);
  } catch {
    return NO_SLOT;
  }
}

/** WeakMap / WeakSet 没有可读的槽值：`has` 通过品牌校验即成立（探针键不在集合内） */
const WEAK_PROBE = {};
function weakMapHas(this: unknown): boolean {
  return WeakMap.prototype.has.call(this, WEAK_PROBE);
}
function weakSetHas(this: unknown): boolean {
  return WeakSet.prototype.has.call(this, WEAK_PROBE);
}

const objectTag = Object.prototype.toString;
const STOCK_TOJSON_SOURCE = Function.prototype.toString.call(Date.prototype.toJSON);

/** 自有 @@toStringTag 会改写 `Object.prototype.toString` 的标签，此时只能靠内部槽判定 */
function shadowsTag(value: object): boolean {
  return Object.getOwnPropertyDescriptor(value, Symbol.toStringTag) !== undefined;
}

function tagOf(value: object): string {
  return objectTag.call(value).slice('[object '.length, -1);
}

/**
 * 内建 Date.toJSON 的判定：同 realm 比引用；跨 realm 引用不同源，比原生函数的源码文本。
 * 改写了 toJSON 的子类与实例，函数源码不是原生文本，以改写为准。
 */
function hasStockToJSON(value: unknown, toJSON: Function): boolean {
  const stock = toJSON === Date.prototype.toJSON || Function.prototype.toString.call(toJSON) === STOCK_TOJSON_SOURCE;
  return stock && slotOf(DATE_GET_TIME, value) !== NO_SLOT;
}

const BOXED_TAGS = new Set(['Number', 'String', 'Boolean', 'BigInt', 'Symbol']);

/** 与 `JSON.stringify` 同：装箱 Number / String 的 valueOf、toString 改写生效，Boolean 只取内部槽 */
function unbox(value: object, tag: string, shadowed: boolean): unknown {
  if (!shadowed && !BOXED_TAGS.has(tag)) return value;
  if (slotOf(NUMBER_VALUE_OF, value) !== NO_SLOT) return Number(value);
  if (slotOf(STRING_VALUE_OF, value) !== NO_SLOT) return String(value);
  const boolean = slotOf(BOOLEAN_VALUE_OF, value);
  if (boolean !== NO_SLOT) return boolean;
  const bigint = slotOf(BIGINT_VALUE_OF, value);
  if (bigint !== NO_SLOT) return bigint;
  const symbol = slotOf(SYMBOL_VALUE_OF, value);
  return symbol === NO_SLOT ? value : symbol;
}

function visitProperty(value: unknown, key: string, ancestors: Set<object>): JsonValue | typeof OMITTED {
  const toJSON = (value as { toJSON?: unknown } | null | undefined)?.toJSON;
  // 内建 Date.toJSON 输出 UTC ISO：不调用，留给 visitValue 取内部槽
  if (typeof toJSON === 'function' && !hasStockToJSON(value, toJSON)) value = toJSON.call(value, key);
  return visitValue(value, ancestors);
}

/**
 * 值位不再走 toJSON 钩子：`JSON.stringify` 每个属性位只调一次。落到值位的 Date
 * （钩子返回值，或 toJSON 不是函数的 Date）取内部槽输出，否则会静默展开成 `{}`
 */
function visitValue(value: unknown, ancestors: Set<object>): JsonValue | typeof OMITTED {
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
    case 'undefined':
      return OMITTED;
    case 'object': {
      const tag = tagOf(value);
      const shadowed = shadowsTag(value);
      const unboxed = unbox(value, tag, shadowed);
      if (unboxed !== value) return visitValue(unboxed, ancestors);
      if (shadowed || tag === 'Date') {
        const time = slotOf(DATE_GET_TIME, value);
        if (time !== NO_SLOT) return formatDateTime(time);
      }
      return visitContainer(value, tag, shadowed, ancestors);
    }
    default:
      throw new TypeError('函数或 symbol 没有忠实的 JSON 表示：请从 body 中移除该值，或改用 string');
  }
}

/** 有内部状态的内置标签；不在集合内且无 @@toStringTag 影子时不可能是有状态内置 */
const HIDDEN_TAGS = new Set([
  'Map',
  'Set',
  'ArrayBuffer',
  'SharedArrayBuffer',
  'DataView',
  'RegExp',
  'WeakMap',
  'WeakSet',
  'Error',
  'DOMException',
  'Promise',
]);

/**
 * 内容只在内部状态、不经自有可枚举属性暴露的内置对象：`JSON.stringify` 把它们静默编成 `{}`。
 * 空集（空 Map / Set、零字节缓冲区）的 `{}` 是忠实表示，放行。
 * 判定走内部槽探针：实例上改写的 size / byteLength 与自有 @@toStringTag 影子都不影响结果。
 * 标签不像内置且无影子时直接放行，不为普通对象与 TypedArray 付探针抛错的代价。
 */
function hiddenTypeOf(value: object, tag: string, shadowed: boolean): string | undefined {
  if (!shadowed && !HIDDEN_TAGS.has(tag)) return undefined;
  const mapSize = slotOf(MAP_SIZE, value);
  if (mapSize !== NO_SLOT) return mapSize > 0 ? 'Map' : undefined;
  const setSize = slotOf(SET_SIZE, value);
  if (setSize !== NO_SLOT) return setSize > 0 ? 'Set' : undefined;
  const arrayBufferBytes = slotOf(ARRAY_BUFFER_BYTE_LENGTH, value);
  if (arrayBufferBytes !== NO_SLOT) return arrayBufferBytes > 0 ? 'ArrayBuffer' : undefined;
  if (SHARED_ARRAY_BUFFER_BYTE_LENGTH !== undefined) {
    const sharedArrayBufferBytes = slotOf(SHARED_ARRAY_BUFFER_BYTE_LENGTH, value);
    if (sharedArrayBufferBytes !== NO_SLOT) return sharedArrayBufferBytes > 0 ? 'SharedArrayBuffer' : undefined;
  }
  const dataViewBytes = slotOf(DATA_VIEW_BYTE_LENGTH, value);
  if (dataViewBytes !== NO_SLOT) return dataViewBytes > 0 ? 'DataView' : undefined;
  if (slotOf(REGEXP_SOURCE, value) !== NO_SLOT) return 'RegExp';
  if (slotOf(weakMapHas, value) !== NO_SLOT) return 'WeakMap';
  if (slotOf(weakSetHas, value) !== NO_SLOT) return 'WeakSet';
  // Error / DOMException / Promise 没有可读的内部槽：无影子按标签，有影子按同 realm 的 instanceof
  if (!shadowed) {
    if (tag === 'Error' || tag === 'DOMException' || tag === 'Promise') return tag;
    // 已分离缓冲区上的 DataView：byteLength getter 抛错，探针落空后按标签兜底
    if (tag === 'DataView' && ArrayBuffer.isView(value)) return 'DataView';
    return undefined;
  }
  if (value instanceof Error) return 'Error';
  if (value instanceof Promise) return 'Promise';
  return undefined;
}

/** ancestors 是当前路径上的祖先集：共享引用合法，只有祖先重现才是循环引用 */
function visitContainer(value: object, tag: string, shadowed: boolean, ancestors: Set<object>): JsonValue {
  if (ancestors.has(value)) throw new TypeError('循环引用');
  if (!Array.isArray(value)) {
    const hidden = hiddenTypeOf(value, tag, shadowed);
    if (hidden !== undefined) {
      throw new TypeError(`${hidden} 没有忠实的 JSON 表示：请先转成普通对象或数组，或自行序列化后以 string 传 body`);
    }
  }
  ancestors.add(value);
  const json = Array.isArray(value) ? visitArray(value, ancestors) : visitProperties(value, ancestors);
  ancestors.delete(value);
  return json;
}

function visitArray(value: readonly unknown[], ancestors: Set<object>): JsonValue[] {
  const out: JsonValue[] = [];
  // 与 LengthOfArrayLike 同：进入遍历时读一次长度，getter / Proxy 后续改 length 不改变遍历次数
  const length = value.length;
  for (let i = 0; i < length; i++) {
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
 * 把 value 态 body 编码为 wire 字符串；undefined = 顶层 toJSON 返回 undefined。
 * 编码失败一律抛出（`TypeError` 或调用方 getter / toJSON 抛出的原异常），由 normalizeBody 归类。
 */
export function encodeJsonBody(body: object): string | undefined {
  const json = visitProperty(body, '', new Set());
  return json === OMITTED ? undefined : JSON.stringify(json);
}
