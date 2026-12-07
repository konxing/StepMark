const { api, clearSession, matchesSessionScope, readSessionScope } = require("../index/session");
const { abilitySummaryPath, displayAbilities } = require("../../lib/ability-display");

Page({
  data: { rows: null, busy: false, failed: false, needsConnection: false },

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
    this.setData({ rows: null, busy: false, failed: false, needsConnection: false });
  },
  onUnload() {
    this.visible = false;
    this.read = null;
    this.channel?.off("abilityEvidenceChanged", this.evidenceChanged);
  },
  async readAbilities() {
    if (!this.visible) return;
    const scope = readSessionScope();
    if (!scope) {
      this.read = null;
      this.setData({ rows: null, busy: false, failed: false, needsConnection: true });
      return;
    }
    if (this.scope && !matchesSessionScope(this.scope)) this.setData({ rows: null });
    this.scope = scope;
    const pending = {};
    this.read = pending;
    this.setData({ busy: true, failed: false, needsConnection: false });
    try {
      const { abilities } = await this.api(abilitySummaryPath, "GET");
      if (this.read === pending && matchesSessionScope(scope)) {
        this.setData({ rows: displayAbilities(abilities) });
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
  returnHome() {
    wx.navigateBack({ fail: () => wx.reLaunch({ url: "/pages/index/index" }) });
  },
  api
});
