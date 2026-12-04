const { sessionHandlers } = require("./session");
const { assistantHandlers } = require("./assistant");
const { practiceHandlers } = require("./practice");
const { habitHandlers } = require("./habits");
const { reflectionHandlers } = require("./reflections");
const { goalHandlers } = require("./goals");
const { dictationHandlers, speechHint } = require("./dictation");

Page({
  data: {
    modules: [],
    dueReviews: [],
    status: "正在连接…",
    loading: false,
    authenticated: false,
    showAdvanced: false,

    chatMessages: [
      {
        id: "chat-welcome",
        role: "assistant",
        text: "说说你做了什么、怎么做的、结果怎么样。你也可以跟我聊习惯。"
      }
    ],
    chatInput: "",
    chatBusy: false,
    chatConsent: false,
    researchConsent: false,
    researchBusy: false,
    researchDecision: null,
    chatConsentUser: "",
    chatAvailability: "checking",
    chatStatus: "",
    recordGrowthEvidence: false,
    personalGrowth: false, selectedPractice: null, practiceProposal: null, assistantPracticeBusy: false,
    goalPlanProposal: null, goalPlanBusy: false,
    workEvidenceOpen: false,
    workEvidenceBusy: false,
    workEvidenceStatus: "",
    workEvidenceSummary: [],
    workEvidenceItems: [],
    workEvidenceNext: null,
    chatBottomId: "chat-welcome",
    chatPending: false,
    voiceActive: false,
    voiceStopping: false,
    voiceStatus: speechHint,

    creating: false,
    title: "",
    action: "",
    cue: "",
    selectedHabitId: "",
    progress: null,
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

  onLoad() {
    this.bootstrap();
  },
  onShow() {
    if (this.data.authenticated) {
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
    this.stopDictation(true);
    this.stopResearchPolling();
  },
  onUnload() {
    this.resetAssistantSession(false);
    this.goalLoad = null;
  },
  toggleAdvanced() {
    this.setData({ showAdvanced: !this.data.showAdvanced });
  },
  jumpToSection(event) {
    const section = event.currentTarget.dataset.section;
    if (["chat", "goals", "practice", "habits"].includes(section)) {
      wx.pageScrollTo({ selector: "#section-" + section, duration: 220 });
    }
  }
});
