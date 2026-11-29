# @themelios/core

共享值类型、选区、正式和短材料引用、错误、可取消调用及单消费者流。按 UTF-8 字节选取一段文字：

```ts
import { decodeUtf8, selectUtf8 } from "@themelios/core";

const bytes = new TextEncoder().encode("A茶B");
console.log(decodeUtf8(selectUtf8(bytes, {kind: "text", start: 1, end: 4})));
```

`@themelios/core/time` 提供 `utcPoint`、`pointToUtcIso`、`comparePoints`、`matchRange` 和时域 Schema。UTC 的业务坐标为自 Unix epoch 起算的有符号微秒，以十进制字符串表示。运行时钟的 `Instant` 保持毫秒 ISO 字符串。`pointToUtcIso(utcPoint("1969-12-31T23:59:59.999999Z"))` 可读回原精度。
