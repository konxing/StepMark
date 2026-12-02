# 独立 Python 参考对比

日期：2026-12-02。脚本：`packages/core/scripts/ai-native-research-phase3-reference.py`。结果：`docs/validation/ai-native-v3/phase3/reference_comparison.json`。

## 原则

- 参考脚本不调用 release 引擎、不 import Rust 绑定，也不把 Rust 输出当作计算真值。
- 输入从请求夹具读取；比较对象是已记录的 release 响应。
- 浮点比较使用显式容差；哈希使用完全相等。
- 参考脚本只覆盖它能独立重算的量；不把未覆盖部分写成“通过”。

## 结果

`python -B packages/core/scripts/ai-native-research-phase3-reference.py --write`：

```
70/70 independent reference checks passed
```

| 模型 | 覆盖内容 | 容差 | 结果 |
|---|---|---:|---|
| B03 | 留一主题先验均值/SD、alpha/beta/rho 的 MAP z、Laplace SD、MAP rate、锁定哈希、迁移速率、预测 5 类概率、baseline 概率、评分 log loss/baseline loss | 1e-6–1e-10 | 通过 |
| B05 | 总体标准化、岭有序回归系数与目标函数、锁定哈希、固定 θ、context eta、预测 5 类概率、评分 log loss、基线未修改 | 1e-5–1e-12 | 通过 |
| B07 | 锁定哈希、快/慢状态重放、回忆概率、二元预测、训练 dual NLL、评分 log loss、迁移 unknown | 1e-10–1e-12 | 通过 |
| B09 | policyHash、decisionId、候选选择、规则先验、历史收缩期望/净效用、实际效用、拒绝计数、无因果声明 | 1e-12 | 通过 |

## 关键数值（节选）

- B03 alpha `mapZ=0.4420012450`，Laplace SD `1.0352787616`；参考 `0.4420011973` / `1.0352787498`。
- B03 迁移 holdout improvement `+0.045806`，bootstrap 区间 `[0.009846, 0.087102]`，正区间支持迁移。
- B05 系数 sleep `0.8790653925`、fatigue `-0.5309332968`；参考 `0.8790654740`、`-0.5309332002`。
- B05 context eta `-1.3436391719`，预测概率与参考逐位一致（1e-12）。
- B07 快状态 `0.8833007184`、慢状态 `0.9915387577`，训练 dual NLL `6.2385166025`，参考完全一致。
- 三个 score 夹具均使用 8 个独立目标：B03 log loss `1.0909143484`、B05 `1.6205167617`、B07 `0.5900404578`；参考逐目标复算一致。
- B09 policyHash `bd92bc6b…`、decisionId `b54ec373…`，参考完全一致；realized utility `30.0`。

## 已知限制

1. **B03 目标主题选择**：参考验证了给定先验下的 MAP/Laplace 和锁定率；外层“迁移 vs incumbent”的选择通过夹具状态与独立 holdout 数值断言覆盖，但完整 bootstrap 复现未在参考脚本中重写。
2. **B05 holdout 选择**：参考重算了系数、目标函数和预测；holdout 时间切分/区间未独立重写，选择状态由夹具断言覆盖。
3. **B07 参数恢复**：参考验证状态重放和似然，不声称 5 参数从单人 10 个测试中可恢复；合成实验给出负结果。
4. **B09 目录**：参考把固定候选目录作为契约常量重写；它验证选择/哈希/效用，不替代政策评审。
5. **数字类型**：`expected/*.response.json` 经 Node `JSON.stringify` 落盘，整数值浮点会变成整数（如 `0.0`→`0`）。因此锁定哈希比较使用请求夹具中的 lock（保留原始数值表示），不是 expected 响应中的副本。这是夹具序列化层的已知限制，不是引擎哈希错误。

## 复现

```bash
python -B packages/core/scripts/ai-native-research-phase3-reference.py --write
```

在含空格/中文的副本路径中也已运行通过（见 `PATH_TESTS.md`）。