const abilitySummaryPath = "/api/v1/measurement-evidence?view=summary";

const abilities = [
  ["thinking", "思维"],
  ["expression", "语言表达"],
  ["observation", "观察"],
  ["prediction", "预测"]
];
const trendLabels = { improving: "改善", stable: "维持", declining: "下降" };
const difficultyLabels = { easy: "较易", moderate: "中等", hard: "较难" };

function displayAbilities(items) {
  const byCode = new Map(items.map((item) => [item.abilityCode, item]));
  return abilities.map(([abilityCode, title]) => {
    const item = byCode.get(abilityCode);
    const level = item?.level ?? null;
    const comparison = item?.comparison;
    return {
      abilityCode,
      title: item?.title ?? title,
      levelText: level === null ? "—" : String(level),
      statusText: !item ? "—" : level === null ? "待积累" : item.stale ? "历史表现" : trendLabels[item.trend] ?? "待观察",
      independentTaskCount: item?.independentTaskCount ?? null,
      evidenceCount: item?.evidenceCount ?? null,
      comparisonText: comparison
        ? [
          comparison.subdimension,
          (difficultyLabels[comparison.difficulty] ?? comparison.difficulty) + "难度",
          comparison.assistance === "independent" ? "独立完成" : "本人贡献已确认的工具辅助任务"
        ].join(" · ")
        : ""
    };
  });
}

module.exports = { abilitySummaryPath, displayAbilities };
