const { sessionHandlers } = require("./session");
const { assistantHandlers } = require("./assistant");
const { coachingStyles } = require("./assistant-send-state");
const { practiceHandlers } = require("./practice");
const { habitHandlers } = require("./habits");
const { reflectionHandlers } = require("./reflections");
const { goalHandlers } = require("./goals");
const { dictationHandlers, speechHint } = require("./dictation");
const { homeAbilityHandlers, initialHomeAbilities } = require("./abilities");
const { displayAbilities } = require("../../lib/ability-display");

Page({
  data: {
    modules: [],
    dueReviews: [],
    status: "正在连接…",
    loading: false,
    authenticated: false,
    showAdvanced: false,
    darkTheme: false,
    ...initialHomeAbilities,
    homeAbilityPlaceholders: displayAbilities([]),

    chatMessages: [],
    chatStarters: [
      { label: "弄清问题", prompt: "帮我弄清一个问题：" },
      { label: "推进一件事", prompt: "帮我把这件事拆成一个可做的下一步：" },
      { label: "回顾结果", prompt: "帮我梳理这次行动、结果和下一步：" }
    ],
    chatInput: "",
    selectedGoalId: "",
    selectedGoalTitle: "",
    chatFocus: false,
    chatBusy: false,
    chatConsent: false,
    researchConsent: false,
    researchBusy: false,
    researchDecision: null,
    chatConsentUser: "",
    chatAvailability: "checking",
    chatStatus: "",
    chatStatusKind: "notice",
    consentOpen: false,
    researchDetailsOpen: false,
    recordGrowthEvidence: false,
    coachingStyles, coachingStyle: "", encouragementEnabled: true,
    personalGrowth: false, selectedPractice: null, practiceProposal: null, assistantPracticeBusy: false,
    goalPlanProposal: null, goalPlanBusy: false,
    workEvidenceOpen: false,
    workEvidenceBusy: false,
    workEvidenceStatus: "",
    workEvidenceSummary: [],
    workEvidenceItems: [],
    workEvidenceNext: null,
    chatBottomId: "",
    chatHasNewReply: false,
    chatPending: false,
    chatHistoryBusy: false,
      chatHistoryMore: false,
    chatStopping: false,
    voiceActive: false,
    voiceStopping: false,
    voiceStatus: speechHint,

    creating: false,
    title: "",
    action: "",
    cue: "",
    selectedHabitId: "",
    progress: null,
    habitAbilityPractice: null,
    habitPlanOpen: {},
    reflectionEventId: "",
    recentEvents: [],
    correcting: false,
    auditEventId: "",
    auditRows: [],
    auditNextOffset: null,
    auditLoading: false,

    practiceOpen: false,
    practiceBusy: false,
    practiceItem: null,
    practiceDomains: [],
    practiceSkill: "conditional",
    practiceSelected: "",
    practiceFeedback: null,
    practiceHintUsed: false,
    practiceNextReviewUtc: "",
    practiceRecommended: "",
    practiceStatus: "",

    feelingOptions: ["非常抗拒", "需要逼自己", "有一点纠结", "比较自然", "几乎不用思考"],
    feelIndex: -1,
    reflectionObservedToday: false,
    feedbackNote: "",
    aiConsent: false,
    recentReflections: [],

    goals: [],
    inactiveGoals: [],
    goalsBusy: false,
    goalsNextOffset: null,
    goalStatus: "",
    goalDetailOpen: {}
  },

  ...sessionHandlers,
  ...assistantHandlers,
  ...practiceHandlers,
  ...habitHandlers,
  ...reflectionHandlers,
  ...goalHandlers,
  ...dictationHandlers,
  ...homeAbilityHandlers,

  onLoad() {
    this.themeChanged = ({ theme }) => this.setData({ darkTheme: theme === "dark" });
    this.themeChanged({ theme: wx.getAppBaseInfo?.().theme ?? wx.getSystemInfoSync().theme });
    wx.onThemeChange?.(this.themeChanged);
    this.bootstrap();
  },
  onReady() {
    this.motionViewReady = true;
    this.readMotionSetting();
  },
  readMotionSetting() {
    // Native pageScrollTo runs outside WXSS. Read the same media query once
    // when the page becomes visible, never during a tap, scroll or chat update.
    this.allowMotion = false;
    wx.createSelectorQuery?.().select("#motion-setting").boundingClientRect(rect => {
      this.allowMotion = rect?.width === 1;
    }).exec();
  },
  onShow() {
    if (this.motionViewReady) this.readMotionSetting();
    this.homeAbilityPageVisible = true;
    this.abilityDetailChannel = null;
    if (this.data.authenticated) {
      this.resumeGrowthAnalysis();
      void this.readHomeAbilities();
      this.loadHabits();
      this.loadGoals();
      const decision = this.data.researchDecision;
      const active = decision?.outcomes?.some((outcome) =>
        outcome.status === "queued" && ["PENDING", "CLAIMED"].includes(outcome.jobStatus || "PENDING")
      );
      if (active && this.data.researchConsent && this.researchReceiptRequestId && !this.finishResearchWait && !this.researchPollTask) {
        const token = wx.getStorageSync("stepmark_mobile_access");
        if (token) void this.pollResearchDecision(this.researchReceiptRequestId, decision.decisionId, token);
      }
    }
  },
  onHide() {
    this.saveAssistantDraft();
    this.stopGrowthAnalysisPolling();
    this.homeAbilityPageVisible = false;
    this.stopHomeAbilityRead();
    this.stopDictation(true);
    this.stopResearchPolling();
  },
  onUnload() {
    this.homeAbilityPageVisible = false;
    this.homeAbilitySession = null;
    this.abilityDetailChannel = null;
    wx.offThemeChange?.(this.themeChanged);
    this.resetAssistantSession(false);
    this.goalLoad = null;
    this.habitLoad = null;
    this.habitDetail = null;
  },
  toggleAdvanced() {
    this.setData({ showAdvanced: !this.data.showAdvanced });
  },
  toggleConsent() {
    this.setData({ consentOpen: !this.data.consentOpen });
  },
  toggleResearchDetails() {
    this.setData({ researchDetailsOpen: !this.data.researchDetailsOpen });
  },
  toggleHabitPlan(event) {
    const key = event.currentTarget.dataset.key;
    this.setData({ habitPlanOpen: { ...this.data.habitPlanOpen, [key]: !this.data.habitPlanOpen[key] } });
  },
  chooseChatStarter(event) {
    if (this.data.chatInput || this.data.chatBusy || this.data.chatPending || this.data.voiceActive) return;
    this.setData({ chatInput: event.currentTarget.dataset.prompt, chatFocus: true });
    this.saveAssistantDraft();
  },
  onChatBlur() {
    this.setData({ chatFocus: false });
  },
  jumpToSection(event) {
    const section = event.currentTarget.dataset.section;
    if (!["goals", "practice", "habits"].includes(section)) return;
    const scroll = () => wx.pageScrollTo({ selector: "#section-" + section, duration: this.allowMotion ? 180 : 0 });
    if (section === "practice" && !this.data.showAdvanced) {
      this.setData({ showAdvanced: true }, scroll);
    } else scroll();
  }
});
