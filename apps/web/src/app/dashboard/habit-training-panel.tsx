"use client";
import { useCallback, useEffect, useState } from "react";

type Form = {
  status: string;
  correct: number | null;
  total: number;
  integrity: string;
  availableAt: string | null;
};
type AbilityTarget = {
  abilityCode: string;
  title: string;
  referenceScopes: { code: string; label: string }[];
  subdimensions: { code: string; label: string }[];
};
type AbilityLink = {
  abilityCode: string;
  subdimension: string;
  reason: string;
  referenceScope: string;
  plan?: { minimumAction: string; frequency: string; feedback: string; adjustment: string } | null;
};
type AbilityPractice = {
  id: string;
  occurredOn: string;
  quality: "concrete" | "feedback" | "reviewed_revision";
  action: string;
  feedback: string | null;
};
type Training = (
  | { target: null; legacyHistory?: boolean }
  | {
      target: "reasoning.logic";
      baseline: Form | null;
      retest: Form | null;
      recordedTrainingBetweenTests: number | null;
      rawDifferencePoints: number | null;
    }
) & {
  abilityTargets?: AbilityTarget[];
  abilityLinks?: AbilityLink[];
  recentPractices?: AbilityPractice[];
};

const emptyLink: AbilityLink = {
  abilityCode: "",
  subdimension: "",
  referenceScope: "",
  reason: ""
};
const practiceLabels = {
  concrete: "具体练习",
  feedback: "记录了反馈",
  reviewed_revision: "根据反馈修订"
};

function describeForm(form: Form | null, fallback: string) {
  if (!form || form.status === "unavailable") return "测评暂不可用";
  if (form.correct !== null)
    return (
      `${form.correct} / ${form.total} 道` +
      (form.integrity === "verified" ? "" : " · 历史记录待核验")
    );
  if (form.status === "locked" && form.availableAt) {
    return new Date(form.availableAt).toLocaleDateString("zh-CN") + "开放";
  }
  if (form.status === "in_progress") return "答题中";
  return fallback;
}

export default function HabitTrainingPanel({
  habitId,
  revision,
  onChanged
}: {
  habitId: string;
  revision: number;
  onChanged: () => void;
}) {
  const endpoint = `/api/v1/habits/${encodeURIComponent(habitId)}/training`;
  const [training, setTraining] = useState<Training | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [draft, setDraft] = useState<AbilityLink[] | null>(null);
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const response = await fetch(endpoint, { cache: "no-store", ...(signal ? { signal } : {}) });
      if (!response.ok) throw new Error("TRAINING_LOAD_FAILED");
      const data = (await response.json()) as Training;
      if (!signal?.aborted) setTraining(data);
    },
    [endpoint]
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch(() => {
      if (!controller.signal.aborted) setMessage("训练关联暂时无法读取。");
    });
    return () => controller.abort();
  }, [load, revision]);

  async function save(change: { target: Training["target"] } | { abilityLinks: AbilityLink[] }) {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(endpoint, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change)
      });
      if (!response.ok) throw new Error("TRAINING_SAVE_FAILED");
      setDraft(null);
      onChanged();
      window.dispatchEvent(new Event("stepmark-work-evidence-changed"));
      await load();
    } catch {
      setMessage("无法确认训练关联，请刷新后重试。");
    } finally {
      setBusy(false);
    }
  }

  function updateLink(index: number, change: Partial<AbilityLink>) {
    setDraft(
      (rows) =>
        rows?.map((row, rowIndex) => (rowIndex === index ? { ...row, ...change } : row)) ?? null
    );
  }

  const targets = training?.abilityTargets;
  const links = training?.abilityLinks ?? [];
  const [first, second] = draft ?? [];
  const duplicateTarget =
    !!first?.subdimension && !!second &&
    first.abilityCode === second.abilityCode && first.subdimension === second.subdimension;
  const canSave =
    !duplicateTarget &&
    draft?.every(
      ({ abilityCode, subdimension, referenceScope, reason }) =>
        abilityCode && subdimension && referenceScope && reason.trim()
    );

  return (
    <section className="habit-training" aria-label="习惯练习与能力">
      <h3>这个习惯练习什么</h3>
      {targets && (
        <>
          {links.length ? (
            <ul>
              {links.map((link) => {
                const target = targets.find((item) => item.abilityCode === link.abilityCode);
                return (
                  <li key={`${link.abilityCode}/${link.subdimension}/${link.referenceScope}`}>
                    <strong>
                      {target?.title ?? link.abilityCode} ·{" "}
                      {target?.subdimensions.find((item) => item.code === link.subdimension)
                        ?.label ?? link.subdimension}
                    </strong>
                    <p>{link.reason}</p>
                    {link.plan && <details className="habit-plan-detail">
                      <summary>行动方案</summary>
                      <dl>
                        <div><dt>最小行动</dt><dd>{link.plan.minimumAction}</dd></div>
                        <div><dt>执行频率</dt><dd>{link.plan.frequency}</dd></div>
                        <div><dt>反馈方式</dt><dd>{link.plan.feedback}</dd></div>
                        <div><dt>调整条件</dt><dd>{link.plan.adjustment}</dd></div>
                      </dl>
                    </details>}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p>暂未关联能力方向。</p>
          )}
          {draft ? (
            <div className="habit-ability-edit">
              {draft.map((link, index) => {
                const target = targets.find((item) => item.abilityCode === link.abilityCode);
                return (
                  <fieldset key={index} disabled={busy}>
                    <legend>关联 {index + 1}</legend>
                    <label>
                      能力方向
                      <select
                        value={link.abilityCode}
                        onChange={(event) =>
                          updateLink(index, {
                            abilityCode: event.target.value,
                            subdimension: "",
                            referenceScope: ""
                          })
                        }
                      >
                        <option value="">请选择</option>
                        {targets.map((item) => (
                          <option key={item.abilityCode} value={item.abilityCode}>
                            {item.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      具体表现
                      <select
                        value={link.subdimension}
                        disabled={!target}
                        onChange={(event) =>
                          updateLink(index, { subdimension: event.target.value })
                        }
                      >
                        <option value="">请选择</option>
                        {target?.subdimensions.map((item) => (
                          <option key={item.code} value={item.code}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      练习范围
                      <select
                        value={link.referenceScope}
                        disabled={!target}
                        onChange={(event) =>
                          updateLink(index, { referenceScope: event.target.value })
                        }
                      >
                        <option value="">请选择</option>
                        {target?.referenceScopes.map((item) => (
                          <option key={item.code} value={item.code}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      为什么这项行动能练习上述表现
                      <input
                        value={link.reason}
                        maxLength={200}
                        onChange={(event) => updateLink(index, { reason: event.target.value })}
                      />
                    </label>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => setDraft(draft.filter((_, rowIndex) => rowIndex !== index))}
                    >
                      移除此关联
                    </button>
                  </fieldset>
                );
              })}
              {duplicateTarget && <p role="status">两个关联需要指向不同的具体表现。</p>}
              <div className="habit-actions">
                {draft.length < 2 && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => setDraft([...draft, emptyLink])}
                  >
                    添加关联
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy || !canSave}
                  onClick={() => void save({ abilityLinks: draft })}
                >
                  保存关联
                </button>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => setDraft(null)}
                >
                  取消
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() =>
                setDraft(
                  links.length
                    ? links.map(({ abilityCode, subdimension, referenceScope, reason }) => ({
                        abilityCode,
                        subdimension,
                        referenceScope,
                        reason
                      }))
                    : [emptyLink]
                )
              }
            >
              编辑能力关联
            </button>
          )}
          {training.recentPractices?.length ? (
            <div className="habit-practice-records">
              <h4>最近实际练习</h4>
              {training.recentPractices.map((entry) => (
                <div className="habit-row" key={entry.id}>
                  <small>
                    {entry.occurredOn} · {practiceLabels[entry.quality]}
                  </small>
                  <p>{entry.action}</p>
                  {entry.feedback && <p>反馈 {entry.feedback}</p>}
                </div>
              ))}
              <p className="progress-caveat">
                已记录相关练习。能力估计需要有足够的自然表现作为依据。
              </p>
            </div>
          ) : null}
        </>
      )}
      {training && (
        <details>
          <summary>历史训练与短卷记录</summary>
          {training?.target ? (
            <>
              <div className="habit-measures">
                <p>
                  <small>逻辑推理初测</small>
                  <strong>{describeForm(training.baseline, "待初测")}</strong>
                </p>
                <p>
                  <small>逻辑推理复测</small>
                  <strong>{describeForm(training.retest, "待复测")}</strong>
                </p>
              </div>
              {training.recordedTrainingBetweenTests !== null && (
                <p>
                  初测和关联生效后，已记录 {training.recordedTrainingBetweenTests}{" "}
                  次复测前的习惯练习。
                </p>
              )}
              {training.rawDifferencePoints !== null && (
                <p>
                  答题正确率相差 {training.rawDifferencePoints > 0 ? "+" : ""}
                  {training.rawDifferencePoints} 个百分点。当前为两份短卷上的表现对照。
                </p>
              )}
              {training.retest?.status === "completed" && training.rawDifferencePoints === null && (
                <p>训练对照需要可核验的初测与复测，以及两次测验之间的关联习惯记录。</p>
              )}
              <div className="habit-actions">
                <a className="text-button" href="/assess">
                  查看历史测评
                </a>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => void save({ target: null })}
                >
                  取消训练关联
                </button>
              </div>
            </>
          ) : training ? (
            <>
              <a className="text-button" href="/practice">
                进入独立练习
              </a>
              {training.legacyHistory && (
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => void save({ target: "reasoning.logic" })}
                >
                  关联已有历史测验
                </button>
              )}
            </>
          ) : null}
        </details>
      )}
      {!training &&
        (message ? (
          <>
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setMessage("");
                void load().catch(() => setMessage("训练关联暂时无法读取。"));
              }}
            >
              重试
            </button>
          </>
        ) : (
          <p role="status">正在读取训练关联…</p>
        ))}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
