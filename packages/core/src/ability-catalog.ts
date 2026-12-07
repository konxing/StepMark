import { coreAbilityCodes, type AbilityAnchor } from "./ability-evidence.ts";

export const abilityCodes = [
  ...coreAbilityCodes, "learning_memory", "metacognition", "goal_execution", "creativity",
  "emotion_regulation", "collaboration"
] as const;
export type AbilityCode = (typeof abilityCodes)[number];

export const abilityGrowthCatalogVersion = "1";
export const abilityGrowthRubricVersion = "natural-ability-v1";
export const abilityGrowthPolicyVersion = "1";
export const abilityGrowthAssistance = ["independent", "tool_assisted", "ai_assisted"] as const;
export const abilityGrowthDifficulties = ["easy", "moderate", "hard"] as const;
export type AbilityGrowthAssistance = (typeof abilityGrowthAssistance)[number];
export type AbilityGrowthDifficulty = (typeof abilityGrowthDifficulties)[number];

export const abilityGrowthAssistancePolicy =
  "评价可归属本人的表现。独立、工具辅助和 AI 协作分别记录。应指出本人完成的判断、修改、核对或取舍。缺少本人贡献或辅助条件不明时留空。";

export type AbilitySubdimension = {
  code: string;
  label: string;
  scope: string;
  applicableTasks: string;
  minimumMaterial: string;
  anchors: readonly AbilityAnchor[];
  exclusions: string;
  forecastRequirement?: { minimumOutcomes: number; minimumPerProbabilityBand?: number };
  assistancePolicy: string;
  rubricVersion: string;
};

type ReferenceScope = { code: string; label: string };
type AbilityDefinition = {
  title: string;
  constructCode: string;
  preferredReferenceScope: string;
  referenceScopes: readonly ReferenceScope[];
  subdimensions: readonly AbilitySubdimension[];
};

function dimension(
  code: string,
  label: string,
  scope: string,
  applicableTasks: string,
  minimumMaterial: string,
  anchors: readonly [string, string, string, string, string],
  exclusions: string,
  forecastRequirement?: AbilitySubdimension["forecastRequirement"]
): AbilitySubdimension {
  return {
    code, label, scope, applicableTasks, minimumMaterial, exclusions,
    anchors: anchors.map((behavior, index) => ({ level: index as AbilityAnchor["level"], behavior })),
    assistancePolicy: abilityGrowthAssistancePolicy, rubricVersion: abilityGrowthRubricVersion,
    ...(forecastRequirement ? { forecastRequirement } : {})
  };
}

function ability(
  code: AbilityCode, title: string,
  [preferred, ...otherScopes]: [ReferenceScope, ...ReferenceScope[]],
  subdimensions: readonly AbilitySubdimension[]
): AbilityDefinition {
  return {
    title, constructCode: `ability.${code}`, preferredReferenceScope: preferred.code,
    referenceScopes: [preferred, ...otherScopes], subdimensions
  };
}

export const abilityCatalog: Record<AbilityCode, AbilityDefinition> = {
  thinking: ability("thinking", "思维与问题解决", [{ code: "problem_solving", label: "实际问题分析与解决" }], [
    dimension("problem_decomposition", "问题分解", "识别问题结构、子问题和依赖关系", "分析、排障与方案设计",
      "原问题、关键约束及本人拆解的过程或产物",
      ["关键约束明确且拆解遗漏主要问题", "识别部分要素但遗漏关键依赖", "拆解覆盖主要问题并辨明依赖", "依据依赖安排检查与解决顺序", "验证拆解覆盖关键边界并据此重组方案"],
      "任务规模或列表长度不足以评价拆解质量。"),
    dimension("logical_reasoning", "逻辑推理", "前提与结论之间的推导", "论证、方案比较和排障",
      "可定位的前提、推导与本人形成的结论",
      ["关键结论与已知前提矛盾", "有相关前提但关键推理跳步", "主要结论可从所给前提推出", "检验边界并处理关键反例", "明确推理的成立条件并解决竞争推导中的关键冲突"],
      "知识丰富、说服力和口才不能替代推理。"),
    dimension("abstraction", "抽象概括", "从具体材料辨认共同结构并保留边界", "总结案例、抽取规则和建立模型",
      "多个原始案例或构件、本人概括和可核查的适用条件",
      ["概括与关键案例明确冲突", "概括抓住表面相似点并丢失关键结构", "抽取各材料共享的主要结构", "用边界案例修订概括条件", "概括解释关键差异并经独立反例检查"],
      "术语使用或概括篇幅不能单独支撑评价。"),
    dimension("hypothesis_testing", "假设验证", "提出可检验解释并据证据修正", "排障、排查与方案验证",
      "问题、本人假设、检查过程和可核对发现",
      ["已出现关键反例但明确拒绝核验", "尝试检查但检查无法区分解释", "提出可检验假设并用适当证据检查", "比较多个解释并实施有区分度的检查", "系统处理关键混杂并据结果修订或排除解释"],
      "单任务不能展示长期稳定或跨任务迁移。"),
    dimension("knowledge_transfer", "知识迁移", "把已知分析方法用于结构相关的新问题", "跨任务应用分析或解决方法",
      "可定位原应用、不同的目标任务及本人对方法的调整",
      ["目标约束明确但照搬导致关键不适配", "发现类似性但忽略重要结构差异", "将相关方法正确用于目标任务", "识别源与目标差异并针对性适配", "用证据检验调整及迁移成立的边界"],
      "单个熟悉任务不足以评价迁移。")
  ]),
  expression: ability("expression", "语言表达", [
    { code: "written_communication", label: "书面表达" }, { code: "spoken_communication", label: "口头表达" }
  ], [
    dimension("accuracy", "准确性", "表达是否保留原意和关键事实", "真实说明、文稿、沟通和修订",
      "可检查的本人表达与可核对的事实、目标或原材料。口头范围需口头产物或其记录",
      ["核心信息有明确事实错误或歧义", "主要意图可辨但若干关键细节失准", "关键信息完整准确且用语足够清晰", "主动查证易误解的细节并精确说明", "准确表达复杂条件和不确定性并有核查依据"],
      "作品真伪和超出材料的事实真值需要另行核实。"),
    dimension("structure", "结构性", "信息组织和阅读或听取顺序", "真实说明、文稿及按反馈修改的表达",
      "本人表达、目标和受众。口头范围需口头产物或其记录",
      ["组织顺序遗漏关键环节或导致错误理解", "有分段但重点或依赖顺序不清", "有清晰的重点、层级和必要顺序", "针对受众任务重排信息并可追溯修改依据", "复杂信息组织能支持理解、定位和核查预期关键内容"],
      "格式美观或字数不能代替结构质量。"),
    dimension("coherence", "逻辑性", "表达内部关系和论述连贯性", "陈述理由、解释流程或论证",
      "本人表达及其中的关系、过渡或结论。口头范围需口头产物或其记录",
      ["关键段落之间明确矛盾或关系无法建立", "结论可辨但关键衔接和理由缺失", "主要关系清楚且论述连贯", "阐明因果与条件并处理可能的歧义", "复杂关系表述一致且可由受众沿线核对"],
      "连贯的表达不能单独证明内容正确。"),
    dimension("concision", "简洁性", "保留必要内容并控制无效重复", "说明、编辑、汇报和面向具体目标的沟通",
      "本人版本和任务所需的关键信息。口头范围需口头产物或其记录",
      ["大量冗余或关键省略使任务难以完成", "存在可定位的冗余或局部信息缺口", "信息密度与任务相符且保留必要内容", "依据重点消除冗余并照顾边界条件", "复杂内容仍简明可用并经对照确认无必要信息损失"],
      "短小、速度快或篇幅固定不能单独评高。"),
    dimension("audience_adaptation", "受众适配", "根据受众背景和行动目的调整表达", "面向现实读者或听众的说明、沟通及修订",
      "受众的可识别需求、本人表达和实际调整依据。口头范围需口头产物或其记录",
      ["已知的核心受众需要被表达明显阻碍", "考虑了受众但主要术语或信息仍难理解", "内容与已知受众背景和目标匹配", "根据反馈或明确约束主动调整内容与方式", "针对受众关键难点作了充分调整并有匹配依据"],
      "仅有普通聊天文本不能推断口头清晰度或实际说服效果。")
  ]),
  observation: ability("observation", "观察与信息辨别", [{ code: "source_review", label: "原材料查验" }], [
    dimension("detail_detection", "细节识别", "准确识别原材料中对任务重要的细节", "原材料提取、检查和对照",
      "可读原材料、任务目标及本人识别出的细节",
      ["明确遗漏关键细节或转录反向信息", "识别部分要点但遗漏一项重要信息", "正确识别主要细节并保留条件", "检查容易混淆的关键信息并定位来源", "系统核查重要细节、边界和多处相互关系"],
      "材料未展示的细节不据此认定遗漏。"),
    dimension("anomaly_detection", "异常发现", "识别并定位偏离可核对预期的现象", "对比、诊断和异常定位",
      "原材料、对比标准或预期及本人对异常的定位",
      ["明确存在的明显关键异常被当成正常", "注意到部分异常但无法合理定位", "找到对任务重要的异常并指出位置", "核查预期并区分多种可能异常", "交叉核对异常及边界并排除关键误报"],
      "没有可查预期时不能将不常见风格直接评作异常。"),
    dimension("information_selection", "信息筛选", "根据目标判断信息相关性和来源质量", "材料比较、核验和整理",
      "任务目标、候选来源及本人保留或舍弃的依据",
      ["明显依赖无关或失实来源并遗漏核心材料", "部分筛选有效但关键来源取舍缺乏依据", "保留主要相关来源并说明基本取舍", "按相关性和可靠性核对、排序并处理冲突", "对影响决策的关键材料作证据链核查并定位剩余缺口"],
      "来源数量不单独反映筛选质量。"),
    dimension("fact_inference_separation", "事实与推测区分", "保持观察、推断和未知之间的界线", "事实核查、引用和证据综合",
      "可检查原材料、本人陈述及各项判断所引用的依据",
      ["明确将无支持的关键推断当作直接事实", "区分了部分事实但关键推断仍未说明", "正确区分主要观察、推断和未知", "交叉核验来源并限定推断强度", "核对竞争解释并精确指出哪些结论仍不能成立"],
      "语气肯定程度不能替代证据标记。")
  ]),
  prediction: ability("prediction", "判断与预测", [
    { code: "resolved_forecasts", label: "有事前记录与结算结果的预测" },
    { code: "reasoning_under_uncertainty", label: "现实任务中的不确定性判断" }
  ], [
    dimension("causal_reasoning", "因果判断", "判断可能的因果结构和替代解释", "有证据的前瞻判断、实际分析和复盘",
      "可核对的观察材料、本人因果判断和提出时已知的条件",
      ["主要因果主张与明确证据冲突", "识别相关性却遗漏明显的替代解释", "提出合理因果解释并说明关键不确定性", "用可比证据区分竞争解释及混杂", "系统检验关键替代路径并限定判断可适用条件"],
      "不能从相关性或一次预测成败推断因果能力。"),
    dimension("probability_estimation", "概率估计", "记录和论证事前概率、事件定义与条件", "有事前记录的自然预测",
      "发生结果前留下的本人概率、事件条件、截止时间及概率依据",
      ["事前记录有明确但不自洽的关键概率判断", "给出概率但事件条件或依据存在关键遗漏", "清楚界定事件与截止时间并提出有据概率", "考虑基准、证据方向和主要不确定性", "在可核查假设下量化主要因素的影响及敏感性"],
      "概率估计过程不能单独证明长期准确或校准。"),
    dimension("prediction_accuracy", "预测准确性", "按固定同类事件规则比较事前预测与真实结算",
      "有可核对来源的一组同类型自然预测",
      "至少 12 项可追溯事前概率、明确定义和真实结算。需要可比任务难度和固定参照表现",
      ["在可比结算组中持续显著弱于预先定义的参照", "多个关键预测误差偏大且总体弱于参照", "同组预测误差与适当参照接近", "在结算组大部分情境中稳定优于参照", "在预先定义的多种情境中均展现稳健结果并能说明异常"],
      "一次猜中、只出示命中事件或直接把 Brier 转成百分制都不可采用。",
      { minimumOutcomes: 12 }),
    dimension("calibration", "校准程度", "比较事前概率与同类已结算结果的实际频率",
      "有独立事前记录、不同概率档和真实结算的一组自然预测",
      "至少 24 个已结算事件，低中高三个概率档各至少 4 个，保留频率和样本数",
      ["有明确且多档同方向的严重失准", "关键概率档与结果频率存在重复偏离", "主要概率档的方向和频率与记录大致匹配", "多个概率档都接近期望频率并能识别偏差", "各必要档及预设检验情境均有充分依据显示相合"],
      "单个事件和仅给出一个概率点不能说明校准。",
      { minimumOutcomes: 24, minimumPerProbabilityBand: 4 }),
    dimension("judgment_revision", "判断修正", "根据新增证据更新原判断与判断策略", "新证据到来后的判断对照及自然复盘",
      "可比较的本人先前判断、后来获得的信息及修改过程",
      ["对明确冲突的新证据作出无据的解释或明确忽略", "承认新反馈却未解决主要判断冲突", "据新信息调整主要判断并说明理由", "识别误差来源并对判断策略实施针对性调整", "比较替代更新方式并以多个可检查反馈检验策略改变"],
      "缺乏事前记录时仅评价可观察的判断变化过程。")
  ]),
  learning_memory: ability("learning_memory", "学习与知识保持", [{ code: "applied_learning", label: "知识在实际任务中的使用" }], [
    dimension("comprehension", "理解获取", "在学习材料与任务之间正确解释知识", "学习产物、说明和实际应用",
      "学习材料与本人解释、示例或使用结果",
      ["明确误解核心概念并导致关键错误", "掌握部分内容但关键含义混淆", "正确解释主要概念及其用途", "能比较边界、反例与易混概念", "理解解释复杂情境并经实际核查"],
      "学习时长和复述长度不能单独评价理解。"),
    dimension("delayed_use", "延迟使用", "间隔后在实际任务中正确提取和使用知识", "已有学习后自然发生的应用",
      "可核对的学习日期、之后的不同使用日期和本人应用材料",
      ["任务需要曾学知识却在可检查产物中错误使用", "提取了部分内容但无法支撑主要应用", "间隔后正确使用主要知识", "正确使用并检查关键细节及条件", "在间隔后的复杂使用中准确重建关键关系并核对应用"],
      "没有间隔的复述不能推断保持，不能测工作记忆容量。"),
    dimension("transfer", "知识迁移", "在新任务中选择并适配学到的知识", "同一知识应用到不同实际任务",
      "原学习／应用证据、目标任务及本人对差异的处理",
      ["目标条件明确但错用知识导致关键问题", "发现关联却无法解释决定适用性的差异", "在新任务中选用合适内容并正确使用", "依据目标条件调整使用方式", "检验迁移的成立边界及实际结果"],
      "一项熟悉任务不能证明广泛迁移。")
  ]),
  metacognition: ability("metacognition", "自我监控与反思", [{ code: "task_reflection", label: "真实任务中的自我监控与复盘" }], [
    dimension("confidence_monitoring", "判断自身把握", "识别自己的知识和判断边界", "带有先前自评和真实核对的任务",
      "本人事前把握与理由、可检查结果及回顾",
      ["事前明确忽略已知重大缺口且结果体现该风险", "察觉部分不确定性但忽略主要限制", "或有把握地判断或明确指出关键未知并核对结果", "能区分不同判断的把握并给出具体依据", "根据可检查的证据和反馈精细更新对各项判断的把握"],
      "语气、乐观程度或单次猜中不能替代自我监控证据。"),
    dimension("error_detection", "发现自身错误", "辨认自己判断或行动中的实质错误", "真实自查、纠正和复盘",
      "本人原判断、可核查差异及其识别出的错误",
      ["可核查的关键错误被明确重复或错误归因", "察觉异常但将核心问题定位到无关处", "能指出本人关键错误和证据", "区分表面症状、原因和不确定性", "主动核对隐藏假设并准确界定多个错误的影响"],
      "承认一般性不足不能单独证明发现了具体错误。"),
    dimension("strategy_adjustment", "调整策略", "依据自己识别的问题改变策略", "真实复盘后的方法调整",
      "先前策略、可检查问题和本人后续调整的记录",
      ["明确复发的问题被无依据地按原办法处理", "尝试调整但调整与主要原因无关", "调整与已识别的主要问题相匹配", "比较候选调整并检查实施反馈", "用后续结果判断调整何时有效及如何继续修订"],
      "制定新计划不能替代具体调整及其依据。")
  ]),
  goal_execution: ability("goal_execution", "目标与执行", [{ code: "project_delivery", label: "真实目标与交付" }], [
    dimension("goal_decomposition", "分解目标", "把目标变成可检查的步骤、责任与条件", "实际规划和任务分解",
      "目标、约束和本人制定的具体计划",
      ["计划遗漏明确关键交付或必要依赖", "写出部分步骤但关键约束或责任不清", "有覆盖主要目标的可执行步骤", "根据重要依赖与资源设计检查点", "用可核查的条件检验分解并及时修订关键路径"],
      "计划长度和工具数量不能表明目标分解质量。"),
    dimension("delivery_quality", "交付质量", "交付与任务要求以及本人责任的匹配", "真实作品、交付与验收",
      "交付标准、本人负责的实际产物及可核对结果",
      ["可核查产物未达到明确主要交付标准", "完成部分责任但存在重大质量缺口", "本人交付满足主要标准", "主动核验关键条件并处理主要缺口", "交付覆盖复杂要求并保留充分验收与调整依据"],
      "无法控制的外部阻碍不直接评价为低交付能力。"),
    dimension("constraint_handling", "应对约束", "识别阻碍并据目标和资源调整执行", "真实进度调整、障碍处置和取舍",
      "目标、阻碍实际影响和本人采取的调整",
      ["已知关键阻碍却明确采取明显不适配行动", "处理了局部阻碍但回避主要影响", "按主要约束调整方案并解释取舍", "优先化并检查调整后风险和交付", "在冲突约束中核对替代路径并以结果修订"],
      "最终成败不能代替对本人约束应对过程的评价。")
  ]),
  creativity: ability("creativity", "创造与方案设计", [{ code: "solution_design", label: "有任务约束的方案设计" }], [
    dimension("novelty", "新颖性", "相对明确任务及现有备选识别实质创新", "真实创意、设计和方案迭代",
      "任务约束、本人方案及可检查的参照备选或已有做法",
      ["要求明确的变化但本人方案仅原样重复参照", "改变外表或细节但核心思路基本重复", "方案含任务相关的实质差异", "用新组合或机制解决关键限制", "有充分对照显示核心设计有辨识度且贴合任务"],
      "材料范围外的全球首创、专利性或天赋不能推断。"),
    dimension("diversity", "多样性", "提出多个实质不同的可行解释或方案方向", "实际探索、方案发散和设计比较",
      "同一任务、本人多项候选及其不同机制或路径",
      ["已有可行空间但候选明确是同一路径重复", "候选仅在次要细节不同", "给出多个有实质差异的相关选项", "探索不同机制与约束取舍并解释覆盖", "用证据覆盖关键方案空间并识别互补组合"],
      "仅由候选数量不能评价多样性。"),
    dimension("effectiveness", "有效性", "方案解决目标问题并满足关键约束", "真实方案、试作和结果比较",
      "目标、主要约束、本人方案和可检查的验证或结果",
      ["验证显示方案明确违反关键要求", "能解决部分问题但未满足重要约束", "方案达成主要目标及必要条件", "依据测试修订并处理关键取舍", "用实际结果验证关键条件和适用边界"],
      "新颖的描述不能替代效果证据。")
  ]),
  emotion_regulation: ability("emotion_regulation", "情境中的情绪调节", [{ code: "situational_regulation", label: "本人提供的具体情境" }], [
    dimension("situation_awareness", "识别情境与感受", "在明确情境中辨识触发、感受和行动倾向", "用户主动提供的具体真实情境",
      "本人描述的触发情境、感受线索与辨识过程",
      ["可检查叙述显示明确把关键触发或感受判断反向", "辨认部分线索但混淆关键情况和感受", "能区分主要情境、感受与反应", "识别多种触发与早期线索并指出不确定性", "用后续线索核对并细化不同反应的条件"],
      "情绪措辞、正负情感和诊断不能作为该项依据。"),
    dimension("strategy_selection", "选择策略", "按本人目标、资源和当前情境选择应对方式", "有明确约束和目标的真实情境",
      "本人主动提供的情境、应对目标和实际选择依据",
      ["明确的本人选择与当前目标或关键约束冲突", "尝试应对但未考虑主要情境限制", "选择与任务、目标和资源相符的应对方式", "比较替代方式并适应情境变化", "根据实际反馈核对策略适用条件及可能副作用"],
      "只说情绪积极、平静或消极不能推断应对质量。"),
    dimension("behavior_regulation", "后续行为调节", "在真实情境中采取并调整后续行为", "有后续行动与实际影响的主动分享",
      "用户主动提供的情境、本人行为及后续过程或结果",
      ["明确的后续行为持续妨碍本人原先目标且忽略反馈", "有调整尝试但未处理主要触发后果", "能采取符合本人目标的后续行动", "根据反馈调节行为并管理关键影响", "用连续可查反馈检验调节效果及其边界"],
      "单次说话风格、情感倾向及医学状态不可推断。")
  ]),
  collaboration: ability("collaboration", "协作", [{ code: "shared_work", label: "实际分工与协作" }], [
    dimension("goal_alignment", "对齐目标", "明确共享目标、分工和相互期望", "实际协作计划和沟通",
      "团队目标、可检查沟通过程以及本人参与",
      ["本人明确的沟通造成对关键目标或分工的误解", "沟通覆盖部分目标但关键责任不清", "清楚对齐主要目标、责任和约束", "检查彼此理解并处理关键冲突", "根据团队反馈持续修正并核对复杂依赖"],
      "团队最终结果不能单独证明个人对齐表现。"),
    dimension("contribution", "本人贡献", "交付个人承担的协作责任并支持共同任务", "实际分工、产物与交接",
      "本人责任、可识别交付或反馈以及团队所需接口",
      ["有明确责任且本人可查交付未满足关键约定", "完成部分工作但关键交接或质量不足", "个人交付满足主要责任并支持共享任务", "依据协作接口调整交付并解决关键缺口", "可核查贡献满足复杂接口并持续帮助团队核对依赖"],
      "不能以团队总成绩、角色名称或表现热情代替归属。"),
    dimension("coordination_repair", "协调与修复", "识别协作阻碍及处理分歧和交接", "真实的跨人协调、分歧或协作修复",
      "原协作情境、主要问题、本人处理过程及可查反馈",
      ["本人处理明确放大关键误解且未核对", "尝试协调但未触及主要分歧或阻碍", "澄清主要问题并形成可行协调步骤", "结合各方情况修复关键流程并核对反馈", "使用多方可核对证据验证修复并调整后续约定"],
      "单方笼统评价不能证明他人意图或集体协调质量。")
  ])
};

export const abilityGrowthConstructs = abilityCodes.map((code) => {
  const { constructCode, title, subdimensions } = abilityCatalog[code];
  return {
    code: constructCode, version: abilityGrowthCatalogVersion, title,
    description: subdimensions.map(({ label }) => label).join("、"),
    evidenceKinds: ["rubric", "objective", "ai_assisted"] as const, readyForPopulationNorms: false
  };
});

export function isAbilityCode(value: string): value is AbilityCode {
  return (abilityCodes as readonly string[]).includes(value);
}

export function getAbilitySubdimension(abilityCode: AbilityCode, value: string): AbilitySubdimension | undefined {
  return abilityCatalog[abilityCode].subdimensions.find(({ code, label }) => code === value || label === value);
}

export function getAbilityByConstruct(code: string): { abilityCode: AbilityCode; subdimension?: string } | undefined {
  const abilityCode = abilityCodes.find((ability) => abilityCatalog[ability].constructCode === code);
  if (abilityCode) return { abilityCode };
  switch (code) {
    case "reasoning.logic": return { abilityCode: "thinking", subdimension: "logical_reasoning" };
    case "expression.structure": return { abilityCode: "expression", subdimension: "structure" };
    case "prediction.calibration": return { abilityCode: "prediction", subdimension: "calibration" };
  }
}
