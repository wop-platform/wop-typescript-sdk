# ADR: 请求体编码保真——Date 落平台形态，不可编码值构造期报错

- 状态: Accepted（PR #79）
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
- `toJSON` 在每个属性位只调用一次并传入属性名；其返回的对象不再二次调用 `toJSON`；
- 装箱的 `Number` / `String` 走 `ToNumber` / `ToString`（`valueOf` / `toString` 改写生效），`Boolean` 取内部槽，装箱 `BigInt` / `Symbol` 报错；装箱值的自有可枚举属性忽略；
- 数组空洞与 `undefined` 元素落 `null`，对象内 `undefined` 属性省略；顶层 `undefined` / `null` / `""` 归无 body；
- 没有任何可枚举自有属性的对象（`{}`、空 `Map` / `Set`、零字节缓冲区、`Object.create(null)`）编码为 `{}`，空数组编码为 `[]`，均不报错。

二进制浮点不经过 SDK 改写，保持平台最短往返表示（可以带指数）。

### Date 走 +08:00 墙钟纯算术

`Date`（`toJSON` 仍是 `Date.prototype.toJSON` 的对象，含未改写 `toJSON` 的子类）输出 `yyyy-MM-dd HH:mm:ss`，亚秒非零时追加 `.SSS`（`Date` 精度即毫秒，没有更细部分）。换算用固定 +08:00 偏移：纪元毫秒加 8 小时后取 UTC 字段，不用 `Intl`，不依赖进程时区。

子类或实例改写 `toJSON` 的以 `toJSON` 为准。落到值位的 `Date`（`toJSON` 的返回值，或 `toJSON` 已不是函数的 `Date`）不再二次走 `toJSON`，取内部槽按同一形态输出；`JSON.stringify` 在这里展开成 `{}`。

JS `Date` 恒为时间点，没有纯日期与无时区类型：V3 无更细于毫秒的输入形态，V7 与「不带时区的值」在 TS 无输入形态。

跨 realm（`vm`、iframe）的内置对象不满足 `instanceof`：装箱值与 `Date` 退而按 `Object.prototype.toString` 的内置标签识别，同 realm 仍由 `instanceof` 判定。跨 realm 的内建 `toJSON` 引用不同源，改比原生函数的源码文本；改写了 `toJSON` 的函数源码不是原生文本，以改写为准。时间点经 `Date.prototype.getTime` 取内建槽，实例上改写的 `getTime` 不生效。伪造 `Symbol.toStringTag` 的对象：Boolean / BigInt / Symbol / Date 经内部槽品牌校验抛 `TypeError`，Number / String 按 `ToNumber` / `ToString` 取值，RegExp / Promise / Error / WeakMap / WeakSet 按伪造的标签报错。

无效 `Date`（`getTime()` 为 `NaN`）与 +08:00 换算后年份不在 0001–9999 抛 `TypeError`：契约形态表示不了这些值，不允许静默变形。

### 不可编码值是本地 `configuration` 类错误

`NaN` / `±Infinity`、`BigInt`（含装箱）、`function` 与 `symbol` 值（任意嵌套位置，含装箱 symbol 与 `toJSON` 返回值）、循环引用（祖先路径重现；共享引用合法）、内容只在内部状态的内置对象、无效或超界日期，以及 getter / `toJSON` 抛出的异常，都在构造请求时、签名与任何网络 IO 之前抛 `WopError(..., 'configuration')`。`src/jsonBody.ts` 抛 `TypeError` 或透传调用方异常，`normalizeBody` 既有 `catch` 统一包成 `WopError` 并保留 cause；顶层 `toJSON` 返回 `undefined` 仍走 `encoded === undefined` 分支。

文案给出改法：`BigInt` 与内置容器提示改用 string、转成普通对象 / 数组或先自行序列化，`function` / `symbol` 提示移除该值或改用 string。

### 内容只在内部状态的内置对象

`Map` / `Set`（非空）、`ArrayBuffer` / `SharedArrayBuffer` / `DataView`（字节数非零）、`WeakMap` / `WeakSet`（不可枚举，判不了空集）、`RegExp`、`Error` 及其子类（含 `DOMException`）、`Promise` 的内容不经自有可枚举属性暴露，`JSON.stringify` 把它们静默编成 `{}`。预遍历按 `Object.prototype.toString` 的内置标签识别并抛 `TypeError`，跨 realm 同样成立；空 `Map` / `Set` 与零字节缓冲区的 `{}` 是忠实表示，放行。`TypedArray` 与 `Buffer` 经自有可枚举属性输出，不在其列。

判定按类型枚举：`Intl.*`、`WeakRef`、generator 对象不在清单内，仍编码为 `{}`。

### JS 数值限制（O6.6）

JS `Number` 是 IEEE-754 双精度，超过 2^53−1 的整数在进入 SDK 前已失真，SDK 无法修复。需要精确大整数或固定小数位时，以 string 字段传入，或自行序列化后以 string 传 body（string 按原文直发，不经 JSON 编码）。

### 为何不用 `JSON.rawJSON`

`JSON.rawJSON` 是 Node 22+ 与新浏览器特性，包支持 Node ≥20 与浏览器。预遍历让平台 `JSON.stringify` 直接输出 `Number`，不需要 rawJSON。

## 证据

`tests/body-encoding.spec.ts` 的 117 个用例覆盖 V1–V6 与日期边界、跨 realm 的 `Date`、装箱值与内置容器、V11 JS 限制、V12/V14 配置类错误（同时断言 `rsaSign` 未调用、传输未发送）、V13 往返、空集与零字节缓冲区、与 `JSON.stringify` 的差分表、以及 `TZ=America/New_York` / `TZ=UTC` 两套进程时区下的同一组期望字节。全量 18 files / 485 tests；覆盖率 Stmts 99.88% / Branch 99.19% / Funcs 100% / Lines 99.88%，`src/jsonBody.ts` 与 `src/client.ts` 四项均 100%。变异测试 471 个变异体击杀 445（94.48%，门禁 90%），`src/jsonBody.ts` 的 44 个变异体 0 存活。

```bash
pnpm exec vitest run tests/body-encoding.spec.ts
pnpm typecheck
pnpm coverage
pnpm test
pnpm test:bdd
pnpm test:dist
pnpm test:mutation
```
