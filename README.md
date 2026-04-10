# TwistShield

面向浏览器与 Node 的实验性 JavaScript 保护工具链。

核心思路：

- 把可编译的函数转成自定义字节码
- 交给内置栈式 VM 执行
- 对不支持的语法做 fallback，保留原始 JS
- 最终输出可直接分发的浏览器脚本

> 当前版本保留 `twisted` 作为兼容别名，新的主名称为 `TwistShield`。

---

## 适用场景

- 前端脚本保护研究
- 函数级 JSVMP 实验
- 油猴脚本 / 浏览器脚本混合保护
- 编译器 / VM / 混淆链路学习

不适合承诺“绝对防逆向”的商业宣传场景。  
它的目标是**提高逆向成本**，不是提供不可还原的加密。

---

## 当前能力

### 1. 全量编译模式

适合语法较简单的 JS 子集：

```bash
npm run cli -- all example/fingerprint.js dist/browser/bundle.json dist/browser/runtime.js --obfuscate
```

输出：

- `bundle.json`
- `runtime.js`

### 2. Hybrid 混合保护模式

这是当前最实用的模式：

- 能编译的函数：转 VM 字节码保护
- 不能编译的函数：自动 fallback 为原始 JS
- 整体不因单个函数不支持而失败

```bash
npx twistshield hybrid "input.js" "dist/browser/output.hybrid.js" --obfuscate
```

输出：

- `output.hybrid.js`
- `output.hybrid.js.report.json`

报告中会列出：

- 成功保护的函数
- 跳过的函数
- 跳过原因

---

## 环境要求

- Node.js >= 18

---

## 安装

```bash
npm install
```

---

## 常用命令

### 类型检查

```bash
npm run typecheck
```

### 测试

```bash
npm test
```

### 编译 TS

```bash
npm run build
```

### 生成传统 runtime 产物

```bash
npm run build:all
```

### 生成 hybrid 产物

```bash
npm run build:hybrid
```

### CLI

```bash
twistshield build   <input.js> <bundle.json> [--obfuscate]
twistshield runtime <bundle.json> <runtime.js> [--obfuscate]
twistshield all     <input.js> <bundle.json> <runtime.js> [--obfuscate]
twistshield hybrid  <input.js> <output.js> [--obfuscate]
twistshield help
twistshield version
```

兼容别名：

```bash
twisted <command> ...
```

---

## Hybrid 模式说明

Hybrid 模式不是“整文件必须完全编过”的方案，而是：

1. 扫描函数候选
2. 尝试把函数体编译成 VM bundle
3. 成功则替换为运行时桥接调用
4. 失败则保留原始函数
5. 生成报告方便继续补覆盖率

这条路线更适合逐步演进成“可用的通用保护器”。

---

## 项目结构

```text
src/
  assembler/       # IR -> bytecode/meta
  builder/         # bundle/runtime/hybrid 构建
  compiler/        # JS -> IR
  obfuscator/      # IR 混淆 pass
  vm/              # 字节码解释器
  cli.ts           # CLI 入口
tests/
  *.test.ts        # 编译器 / VM / hybrid 测试
example/           # 示例输入
dist/              # 构建输出
```

---

## 最近新增

- 新增 `hybrid` 命令
- 支持函数级保护 + fallback
- 增加 hybrid 端到端测试
- 补充部分表达式支持：
  - 空 `return`
  - `this`
  - `&& / || / ??`
  - 三元表达式
  - 模板字符串
  - `typeof`
  - `%`
  - `!= / !==`
  - `instanceof`

---

## 已知限制

当前仍有不少语法尚未完整覆盖，例如：

- 一部分箭头函数嵌套场景
- `throw`
- `switch`
- `RegExpLiteral`
- 部分默认参数 / 解构 / rest 参数
- 某些自引用函数场景

因此更推荐：

- 先用 `hybrid`
- 再看 `report.json`
- 针对高价值函数逐步提覆盖率

---

## 开发建议

如果你想把它继续做成更通用的保护器，建议优先顺序：

1. Arrow/function lowering
2. `throw` / `switch`
3. 正则与对象方法覆盖
4. 覆盖率统计与保护报告增强
5. 更稳定的浏览器注入与打包流程

---

## License

GPL-3.0
