const { api, clearSession, matchesSessionScope, readSessionScope } = require("../index/session");
const { abilityDetailPath, displayAbilityDetails } = require("../../lib/ability-display");

Page({
  data: { rows: null, busy: false, failed: false, needsConnection: false, expanded: "" },

  onLoad() {
    this.channel = this.getOpenerEventChannel();
    this.evidenceChanged = () => this.readAbilities();
    this.channel?.on("abilityEvidenceChanged", this.evidenceChanged);
  },
  onShow() {
    this.visible = true;
    return this.readAbilities();
  },
  onHide() {
    this.visible = false;
    this.read = null;
    clearTimeout(this.followUp);
    this.setData({ rows: null, busy: false, failed: false, needsConnection: false });
  },
  onUnload() {
    this.visible = false;
    this.read = null;
    clearTimeout(this.followUp);
    this.channel?.off("abilityEvidenceChanged", this.evidenceChanged);
  },
  async readAbilities() {
    if (!this.visible) return;
    clearTimeout(this.followUp);
    const scope = readSessionScope();
    if (!scope) {
      this.read = null;
      this.setData({ rows: null, busy: false, failed: false, needsConnection: true });
      return;
    }
    if (this.scope && !matchesSessionScope(this.scope)) {
      this.comparisonKey = null;
      this.setData({ rows: null, expanded: "" });
    }
    this.scope = scope;
    const pending = {};
    this.read = pending;
    this.setData({ busy: true, failed: false, needsConnection: false });
    try {
      const path = this.comparisonKey ? `${abilityDetailPath}?comparisonKey=${encodeURIComponent(this.comparisonKey)}` : abilityDetailPath;
      const { abilities } = await this.api(path, "GET");
      if (this.read === pending && matchesSessionScope(scope)) {
        this.setData({ rows: displayAbilityDetails(abilities) });
        if (abilities.some((item) => item.updating)) this.followUp = setTimeout(() => this.readAbilities(), 5000);
      }
    } catch (error) {
      if (this.read !== pending || !matchesSessionScope(scope)) return;
      if (error.code === "UNAUTHENTICATED") {
        clearSession();
        this.setData({ rows: null, needsConnection: true });
      } else this.setData({ failed: true });
    } finally {
      if (this.read === pending) {
        this.read = null;
        if (!matchesSessionScope(scope)) {
          this.setData({ rows: null, busy: false, failed: false, needsConnection: true });
        } else this.setData({ busy: false });
      }
    }
  },
  toggleAbility(event) {
    const code = event.currentTarget.dataset.code;
    this.setData({ expanded: this.data.expanded === code ? "" : code });
  },
  inspectComparison(event) {
    this.comparisonKey = event.currentTarget.dataset.key || null;
    return this.readAbilities();
  },
  returnHome() {
    wx.navigateBack({ fail: () => wx.reLaunch({ url: "/pages/index/index" }) });
  },
  api
});
