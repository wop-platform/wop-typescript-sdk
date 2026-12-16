# ADR: 请求体编码保真——Date 落平台形态，不可编码值构造期报错

- 状态: Accepted（PR #79；PR #80 第 4、5 轮修订）
- 基线: `199871e`
- 范围: `src/jsonBody.ts`（新增内部模块）、`src/client.ts` 的 `normalizeBody`、`tests/body-encoding.spec.ts`

## 背景与裁决

ADR 0001 让 value 态 body 直接交给平台 `JSON.stringify`。实测该编码路径有三处与平台契约（wop-specs 附录 O6）不符：

- `Date` 经内建 `toJSON` 落 UTC ISO（`2026-12-15T09:00:00.000Z`），平台契约是 +08:00 墙钟 `yyyy-MM-dd HH:mm:ss`；
- `NaN` / `Infinity` 静默变 `null`，值被丢弃而不报错；
- `BigInt` 与循环引用抛 `TypeError` 后被包成 `configuration`，但其他不可忠实表示的值（`NaN` / 无效日期、`function` / `symbol` 值、`Map` / `Set` / `RegExp` / `Error` 等内置对象）仍静默变形或丢弃。

**裁决**：只改「请求体对象 → JSON 字节」这一条编码路径。`normalizeBody` 在 `JSON.stringify` 之前先预遍历，把值树复制成只含 JSON 安全值的树（`src/jsonBody.ts`，不导出为公共 API），再交平台 `JSON.stringify`。产出 wire 字节之后的签名、摘要与 L2 链路不变；`string` 原文直发不变。

## 规则与取舍

### 预遍历与 `JSON.stringify` 逐条对齐

除 Date 与不可编码值外，预遍历产物 `JSON.stringify` 后与直接 `JSON.stringify(原值)` 逐字节相等，差分用例钉住：

- 自有可枚举字符串键，键顺序沿用 JS 属性顺序；数组非下标属性与 symbol 键忽略；
- 数组长度在进入遍历时按 `ToLength` 读一次：转成数字、截断、上限 2^32−1，getter 或 `Proxy` 陷阱之后改动 `length` 不改变遍历次数；`length` 返回 bigint 时报配置类错误，`JSON.stringify` 在同一处抛 `TypeError`；
- `toJSON` 在每个属性位只调用一次并传入属性名；其返回的对象不再二次调用 `toJSON`；重建的树（数组在内）是 null 原型，最后一次 `JSON.stringify` 碰不到 `Array.prototype` / `Object.prototype` 上的 `toJSON`；
- 只有对象读 `toJSON`，原始 number / string / boolean / symbol 不经原型上的 `toJSON`；原始 bigint 一律报错（O6.6），这是与 `JSON.stringify` 的有意差异，它对 bigint 原始值也读 `toJSON`；
- 装箱的 `Number` / `String` 走 `ToNumber` / `ToString`（`valueOf` / `toString` 改写生效），`Boolean` 取内部槽，装箱 `BigInt` / `Symbol` 报错；装箱值的自有可枚举属性忽略；
- 数组空洞与 `undefined` 元素落 `null`，对象内 `undefined` 属性省略；顶层 `undefined` / `null` / `""` 归无 body；
- 没有任何可枚举自有属性的对象（`{}`、空 `Map` / `Set`、零字节缓冲区、`Object.create(null)`）编码为 `{}`，空数组编码为 `[]`，均不报错。

两处失败方式与 `JSON.stringify` 不同，实测后记为边界、不改代码：`length` 经对象转出 bigint（`Proxy` 的 `length` 返回 `Object(2n)` 或 `{ valueOf: () => 2n }`）时按 2 处理，`JSON.stringify` 抛 `TypeError`；稀疏数组长度超过 V8 的 `push` 上限（实测 134217728）时 `out.push` 抛 `RangeError: Invalid array length`（可捕获，归 `configuration`），`JSON.stringify` 抛 `RangeError: Invalid string length`；堆装不下输出数组时（`--max-old-space-size=256`、长度 1e8）进程致命退出（exit 134），无法捕获。

二进制浮点不经过 SDK 改写，保持平台最短往返表示（可以带指数）。

### Date 走 +08:00 墙钟纯算术

`Date`（`toJSON` 仍是 `Date.prototype.toJSON` 的对象，含未改写 `toJSON` 的子类）输出 `yyyy-MM-dd HH:mm:ss`，亚秒非零时追加 `.SSS`（`Date` 精度即毫秒，没有更细部分）。换算用固定 +08:00 偏移：纪元毫秒加 8 小时后取 UTC 字段，不用 `Intl`，不依赖进程时区。

子类或实例改写 `toJSON` 的以 `toJSON` 为准。落到值位的 `Date`（`toJSON` 的返回值，或 `toJSON` 已不是函数的 `Date`）不再二次走 `toJSON`，取内部槽按同一形态输出；`JSON.stringify` 在这里展开成 `{}`。

JS `Date` 恒为时间点，没有纯日期与无时区类型：V3 无更细于毫秒的输入形态，V7 与「不带时区的值」在 TS 无输入形态。

跨 realm（`vm`、iframe）的内置对象不满足 `instanceof`：`Date`、装箱值与内置容器统一按内部槽探针识别（`Date.prototype.getTime`、装箱值的 `valueOf`、`Map` / `Set` 的 `size` getter、`ArrayBuffer` / `SharedArrayBuffer` / `DataView` 的 `byteLength` getter、`RegExp` 的 `source` getter、`WeakMap` / `WeakSet` 的 `has`），跨 realm 成立，且不受实例改写的公共属性、自有 `Symbol.toStringTag` 影子与原型上的标签 getter 影响。探针穿不透的值（`Proxy` 包装的内置容器、已分离缓冲区上的 `DataView`、只挂内置原型或原型链上冒用内置标签的对象）按标签报错：标签先从原型链读，`Proxy` 的 `get` 陷阱谎报不了；原型链上没有时读内部槽标签，自有 `Symbol.toStringTag` 影子存在时不读它。`Error` 与 `Promise` 没有可读的内部槽：原型链上挂着 `Error.prototype` / `Promise.prototype`（任意 realm）即按该类型报错，不看 `Symbol.toStringTag`，子类改写它也拦得住。沿原型链逐级读自有的 `constructor`，三个条件同时成立才认：源码文本是原生函数（排除同名的用户类），名字是 `Error` / `Promise`（不依赖源码文本的格式），它的 `prototype` 就是这一级（排除原型上伪造的 `constructor`）；前一个条件成立后才读 `prototype`，原生函数的 `prototype` 是不可写的数据属性。跨 realm 的内建 `toJSON` 引用不同源，改比原生函数的源码文本；改写了 `toJSON` 的函数源码不是原生文本，以改写为准；被 polyfill 过 `Date.prototype.toJSON` 的 realm 里，`Date` 按该 `toJSON` 的输出编码（即 ISO 串），这是已知的语言边界。时间点经 `Date.prototype.getTime` 取内部槽，有意不对齐实例改写的 `valueOf` / `toISOString`（`JSON.stringify` 会读它们）。

无效 `Date`（`getTime()` 为 `NaN`）与 +08:00 换算后年份不在 0001–9999 抛 `TypeError`：契约形态表示不了这些值，不允许静默变形。

### 不可编码值是本地 `configuration` 类错误

`NaN` / `±Infinity`、`BigInt`（含装箱）、`function` 与 `symbol` 值（任意嵌套位置，含装箱 symbol 与 `toJSON` 返回值）、循环引用（祖先路径重现；共享引用合法）、内容只在内部状态的内置对象、无效或超界日期，以及 getter / `toJSON` 抛出的异常，都在构造请求时、签名与任何网络 IO 之前抛 `WopError(..., 'configuration')`。`src/jsonBody.ts` 抛 `TypeError` 或透传调用方异常，`normalizeBody` 既有 `catch` 统一包成 `WopError` 并保留 cause，抛出的不是 `Error` 时文案取 `String(e)`；取文案的每一步（`instanceof`、`message`、`String()`）都可能走进调用方的钩子再抛，再抛时文案用固定的 `<不可读的异常>`，类别与 cause 不变；顶层 `toJSON` 返回 `undefined` 视为不可编码（与 `body=null` 归无 body 区分），走 `encoded === undefined` 分支抛 `configuration`，因调用方显式提供了 `toJSON` 却未给出 body。

文案给出改法：`BigInt` 与内置容器提示改用 string、转成普通对象 / 数组或先自行序列化，`function` / `symbol` 提示移除该值或改用 string。

### 内容只在内部状态的内置对象

`Map` / `Set`（非空）、`ArrayBuffer` / `SharedArrayBuffer` / `DataView`（字节数非零）、`WeakMap` / `WeakSet`（不可枚举，判不了空集）、`RegExp`、`Error` 及其子类（含 `DOMException`）、`Promise` 的内容不经自有可枚举属性暴露，`JSON.stringify` 把它们静默编成 `{}`。预遍历按内部槽探针识别并抛 `TypeError`，跨 realm 同样成立；实例上改写的 `size` / `byteLength` 与自有 `Symbol.toStringTag` 影子不改变判定。空 `Map` / `Set` 与零字节缓冲区的 `{}` 是忠实表示，放行。`TypedArray` 与 `Buffer` 经自有可枚举属性输出，不在其列。

数组与带自有可枚举属性的普通对象不走探针，纯为性能分流。普通对象的原型链上没有 `Symbol.toStringTag`，`Object.prototype.toString` 的标签为 `Object`，原型链上也没有 `Error.prototype` / `Promise.prototype`：它不可能是 `Date`、装箱值或带标签的内置容器。将被编成 `{}` 的值一律走探针。`Error` / `Promise` 的原型链判定两条路径共用：分流处不用 realm 局部的 `instanceof`，带自有属性的普通对象在分流处只遍历一次原型链，不按原型缓存结论。

判定按类型枚举：`Intl.*`、`WeakRef`、generator 对象不在清单内，仍编码为 `{}`。

内部槽读不到、标签实际读成 `Map` / `Set` / `ArrayBuffer` / `SharedArrayBuffer` / `DataView` / `RegExp` / `WeakMap` / `WeakSet` / `Error` / `DOMException` / `Promise` 之一的对象一律报配置类错误，空容器也不例外（`Proxy` 包装、只挂内置原型、原型链上冒用标签；`Proxy` 包装的 `RegExp` 标签读作 `Object`，不在此列，输出 `{}`，见下一段）；原型链挂在 `Error.prototype` / `Promise.prototype` 上的对象同样报配置类错误。原型链上伪造的 `constructor`（类实例的原型、`Object.create({ constructor: Error })`）不满足 `prototype` 这一条，按自有属性编码。

`get` 与 `getPrototypeOf` 陷阱一起谎报的 `Proxy` 识别不了（标签与原型链都被改写），输出 `{}`，这是语言边界；`Proxy` 包装的 `RegExp` 标签读作 `Object`，同样输出 `{}`。`has`、`get`（对 `Symbol.toStringTag`）、`ownKeys` 与 `getOwnPropertyDescriptor` 一起伪造的 `Proxy` 输出伪造的属性；只有一个陷阱谎报的 `Proxy` 仍报错。

源码文本两处（原生构造器、内建 `toJSON`）都取自 `Function.prototype.toString`，文本都在模块加载时量一次。运行环境在加载前把这个方法改写成对所有函数返回同一段文本时，源码文本这一条对每个函数都成立：名字与 `prototype` 两条仍然认得出真实的 `Error.prototype` / `Promise.prototype`，也仍然拦得住伪造的 `constructor`；与原生构造器同名的用户类（`class Error {}` 的实例）此时被误判为不可编码，`Date` 实例上改写的 `toJSON` 不生效、按内置形态输出。三种运行环境让原型链判定认不出没有内部槽也没有可读标签的 `Error.prototype` / `Promise.prototype` 后代，它们按自有属性编码：加载后改写 `Function.prototype.toString` 且改写后的实现返回的文本与原生源码不同（例如常量），改写原生构造器的 `name`，或在加载前用异名的 JS 类替换全局 `Error` / `Promise`。前一种里判定在调用时读当时的方法，原生构造器的源码文本在模块加载时取一次：改写后的实现返回与原生源码相同的文本时照常认出，对同名用户类也返回同一段文本时用户类被误判。有内部槽的 `Error` 实例与带标签的 `Promise` 仍报错。这些是运行环境的边界，实测后记下，不改代码。

带自有可枚举属性、原型链上没有标签的内置实例按自有属性编码，内部内容丢弃：原型被换成普通原型或 `null` 的 `Map` / `Set` / `ArrayBuffer` / `SharedArrayBuffer` / `DataView` / `WeakMap` / `WeakSet` / 装箱 `BigInt` / `Symbol`，内置原型上的标签被删，`has` 与 `get` 陷阱一起谎报的 `Proxy`。装箱 `BigInt` 此时同样不报错，是 O6.6 的例外。这些值不带自有可枚举属性时仍走探针报错。

### JS 数值限制（O6.6）

JS `Number` 是 IEEE-754 双精度，超过 2^53−1 的整数在进入 SDK 前已失真，SDK 无法修复。需要精确大整数或固定小数位时，以 string 字段传入，或自行序列化后以 string 传 body（string 按原文直发，不经 JSON 编码）。

### 为何不用 `JSON.rawJSON`

`JSON.rawJSON` 是 Node 22+ 与新浏览器特性，包支持 Node ≥20 与浏览器。预遍历让平台 `JSON.stringify` 直接输出 `Number`，不需要 rawJSON。

## 证据

`tests/body-encoding.spec.ts` 的 244 个用例覆盖 V1–V6 与日期边界、跨 realm 的 `Date`、装箱值与内置容器、V11 JS 限制、V12/V14 配置类错误（同时断言 `rsaSign` 未调用、传输未发送）、V13 往返、空集与零字节缓冲区、数组长度按 `ToLength` 转换、原始值不读 `toJSON`、原型上的 `toJSON` 每个属性位只调用一次、影子化的 `size` / `byteLength` / `@@toStringTag`、原型上改写 `Symbol.toStringTag` 的内置子类、`Proxy` 包装的内置容器（含空容器）、只挂内置原型或原型链上冒用内置标签的对象、原型链挂在 `Error.prototype` / `Promise.prototype` 上的对象（含带自有可枚举属性的、改写或删除标签的 `Promise` 子类、`TypeError.prototype` 后代、`constructor` 被删的 `Error` 子类原型上的对象）、原型链上伪造 `constructor` 的对象与类实例、与原生构造器同名的用户类实例、已分离的缓冲区、快路径边界的成员、取异常文案再抛时仍归配置类错误、无 `SharedArrayBuffer` 的运行环境、`Function.prototype.toString` 被改成常量的运行环境、与 `JSON.stringify` 的差分表、以及 `TZ=America/New_York` / `TZ=UTC` 两套进程时区下的同一组期望字节。全量 18 files / 612 tests；覆盖率 Stmts 99.89% / Branch 99.25% / Funcs 100% / Lines 99.88%，`src/jsonBody.ts` 与 `src/client.ts` 四项均 100%。变异测试 487 个变异体击杀 461（94.66%，门禁 90%），`src/jsonBody.ts` 60 个变异体 0 存活，其余 26 个幸存体都在没改过的行上。

```bash
pnpm exec vitest run tests/body-encoding.spec.ts
pnpm typecheck
pnpm coverage
pnpm test
pnpm run test:bdd
pnpm run test:dist
pnpm test:mutation
```
