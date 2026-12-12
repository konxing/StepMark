const abilitySummaryPath = "/api/v1/measurement-evidence?view=summary";
const abilityDetailPath = "/api/v1/measurement-evidence";

const defaults = [
  { abilityCode: "thinking", title: "思维能力" },
  { abilityCode: "expression", title: "表达能力" },
  { abilityCode: "observation", title: "观察能力" },
  { abilityCode: "prediction", title: "预测能力" }
];
const defaultAbilityCodes = defaults.map((item) => item.abilityCode);
const statuses = { insufficient: "证据不足", forming: "初步估计", established: "已有多次表现支持" };
const changeLabels = {
  new_performance: "补充了新的表现依据",
  practice_prediction: "记录了与能力范围相关的练习",
  source_correction: "源材料更正后重新估计",
  model_revision: "模型版本更新后重新估计",
  scope_change: "切换了可比范围"
};

function formatScore(score, digits) {
  return score === null ? "未评估" : `${score.toFixed(digits)} / 100`;
}

function displayAbility(item) {
  const scaled = item.scale === "0_100" ? item : null;
  const track = scaled?.overallScore == null ? scaled?.displayedTrack : null;
  const score = scaled?.overallScore ?? track?.score ?? null;
  const state = item.stale ? "需要近期材料" : statuses[item.evidenceStatus] ?? "证据不足";
  const coverage = track ? `已覆盖 ${item.coverage.observed}/${item.coverage.required} 项` : "";
  return {
    abilityCode: item.abilityCode,
    title: item.title,
    scored: score !== null,
    scoreBasis: score !== null ? scaled?.scoreBasis ?? null : null,
    scoreText: formatScore(score, 1),
    trackLabel: track?.label ?? "",
    statusText: [item.updating && "正在更新证据", state, coverage].filter(Boolean).join(" · ")
  };
}

function displayAbilities(items, selectedCodes = defaultAbilityCodes) {
  const byCode = new Map([...defaults, ...items].map((item) => [item.abilityCode, item]));
  const selected = selectedCodes.map((code) => byCode.get(code)).filter(Boolean);
  return (selected.length ? selected : defaults).map(displayAbility);
}

function displayAbilityDetails(items) {
  return items.filter((item) => item.scale === "0_100").map((item) => {
    const view = displayAbility(item);
    const track = item.overallScore === null ? item.displayedTrack : null;
    const pendingPractice = item.overallScore === null ? track?.pendingPractice : item.pendingPractice;
    const delta = item.delta.comparable ? item.delta.value : null;
    const unavailableForecast = item.abilityCode === "prediction"
      ? item.coverage.missingLabels.filter((label) => label === "预测准确性" || label === "校准程度") : [];
    return {
      ...view,
      detailScoreText: formatScore(item.overallScore ?? track?.score ?? null, 2),
      coverageText: `已覆盖 ${item.coverage.observed}/${item.coverage.required} 项`,
      covered: item.coverage.labels.join("、"),
      uncovered: item.coverage.missingLabels.filter((label) => !unavailableForecast.includes(label)).join("、"),
      unavailableForecast: unavailableForecast.join("、"),
      comparison: item.scope?.label ?? "",
      taskCoverageNote: item.taskCoverageNote ?? "",
      counts: `${item.independentTaskCount} 次任务作答 · ${item.observedDayCount} 个表现日`,
      lastPerformanceAt: item.lastPerformanceAt?.slice(0, 10) ?? "",
      lastChange: changeLabels[item.lastChangeReason] ?? "",
      pendingPractice: pendingPractice != null ? pendingPractice.toFixed(2) : "",
      weeklyDimensions: item.weeklyDimensions?.length ? `${item.weeklyDimensions.join("、")} · ` : "",
      weeklyTaskForms: item.weeklyTaskForms?.join("、") || "同类任务",
      weeklyMaterialNote: delta != null ? item.weeklyMaterialNote ?? "" : "",
      delta: delta != null ? `${delta > 0 ? "+" : ""}${delta.toFixed(2)}` : "",
      modelVersion: item.model.version,
      rubricVersion: item.scope?.rubricVersion ?? "",
      validation: item.validation ? `${item.validation.targetCount} 个表现日 · ${item.validation.practicePairs} 组可比较的练习和后续表现 · ${item.validation.decision === "insufficient"
        ? "材料仍在积累" : item.validation.decision === "candidate" ? "留后比较形成了候选参数，尚未用于正式评分" : "未观察到明确改善"}` : "",
      tracks: item.tracks.map((entry) => ({
        ...entry,
        scoreText: formatScore(entry.score, 2),
        comparison: `${entry.scope.label} · ${entry.scope.rubricVersion}`,
        pendingPractice: entry.pendingPractice.toFixed(2),
        performanceBase: entry.performanceBase.toFixed(2)
      })),
      evidence: item.evidence.map((entry) => ({ ...entry, scopeLabel: item.tracks.find((track) =>
        track.comparisonKey === entry.comparisonKey)?.scope.label ?? "" })),
      habits: item.relatedHabits
    };
  });
}

module.exports = { abilitySummaryPath, abilityDetailPath, defaultAbilityCodes, displayAbilities, displayAbilityDetails };
