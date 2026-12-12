import type { ForecastCheck } from "@stepmark/contracts";

export function ForecastReview({ check, habit = false }: { check: ForecastCheck; habit?: boolean }) {
  const name = habit ? "自然启动自评" : "同类任务表现";
  const rows = [
    ["沿用上次", check.lastMae],
    ["近三次中位数", check.medianMae],
    ["固定平滑最低误差", check.bestSmoothingMae],
    [habit ? "现有启动估计" : "现有公式同类回放", check.currentMae],
    ["自适应组合", check.combinedMae]
  ] as const;
  return <div className="forecast-review">
    <strong>用最近 {check.count} 个记录日核对预测</strong>
    <p>逐日回放，只用当天之前可见的{habit ? "本人自评" : "同类材料"}。平均绝对误差越小，预测越接近记录。</p>
    <dl>{rows.map(([label, error]) => <div key={label}><dt>{label}</dt><dd>{error.toFixed(2)} 分</dd></div>)}</dl>
    {check.supported && check.next != null
      ? <p>组合模型在前后两段均领先。下次{name}预测约 {check.next.toFixed(1)} / 100，仅供参考。</p>
      : <p>组合模型尚未稳定领先，暂不显示下次预测。</p>}
    <small>{habit ? "自评按启动量表换算至 0–100。预测不代表习惯养成概率。" :
      "预测不计入能力分，不能证明练习已迁移到新任务。"}</small>
  </div>;
}
