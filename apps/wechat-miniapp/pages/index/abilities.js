const { clearSession, matchesSessionScope, readSessionScope } = require("./session");
const { abilitySummaryPath, displayAbilities } = require("../../lib/ability-display");

const initialHomeAbilities = {
  homeAbilityVisible: null,
  homeAbilityReady: false,
  homeAbilitySettingsOpen: false,
  homeAbilityBusy: false,
  homeAbilityError: false,
  homeAbilityRows: null
};

const homeAbilityHandlers = {
  clearHomeAbilities() {
    this.homeAbilitySession = null;
    this.setData(initialHomeAbilities);
  },
  stopHomeAbilityRead() {
    if (!this.homeAbilitySession?.pending) return;
    this.homeAbilitySession.pending = null;
    this.setData({ homeAbilityBusy: false });
  },
  async readHomeAbilities() {
    if (!this.homeAbilityPageVisible || !this.data.authenticated) return;
    const scope = readSessionScope();
    if (!scope) {
      this.clearHomeAbilities();
      return;
    }
    if (!this.homeAbilitySession || !matchesSessionScope(this.homeAbilitySession.scope)) {
      this.clearHomeAbilities();
      this.homeAbilitySession = { scope, key: null, pending: null, dirty: true };
    }
    const session = this.homeAbilitySession;
    if (session.pending || (session.key && (!this.data.homeAbilityVisible || !session.dirty))) return;
    const pending = {};
    session.pending = pending;
    const current = () => this.homeAbilitySession === session && session.pending === pending &&
      this.homeAbilityPageVisible && matchesSessionScope(scope);
    this.setData({ homeAbilityBusy: true, homeAbilityError: false });
    try {
      if (!session.key) {
        const { user } = await this.api("/api/v1/me", "GET");
        if (!current()) return;
        if (!user?.id) throw new Error("无法确认当前账号");
        session.key = `stepmark:home-ability-visible:v1:${scope.apiBase}:${user.id}`;
        let visible = true;
        try { visible = wx.getStorageSync(session.key) !== false; } catch { /* Use the default. */ }
        this.setData({ homeAbilityReady: true, homeAbilityVisible: visible });
        if (!visible) return;
      }
      const { abilities } = await this.api(abilitySummaryPath, "GET");
      if (!current()) return;
      this.setData({ homeAbilityRows: displayAbilities(abilities) });
      session.dirty = false;
    } catch (error) {
      if (!current()) return;
      if (error.code === "UNAUTHENTICATED") {
        clearSession();
        this.clearHomeAbilities();
        this.setData({ authenticated: false, status: "登录已过期，请重新连接。" });
      } else this.setData({ homeAbilityError: true });
    } finally {
      if (this.homeAbilitySession === session && session.pending === pending) {
        if (!matchesSessionScope(scope)) this.clearHomeAbilities();
        else {
          session.pending = null;
          this.setData({ homeAbilityBusy: false });
        }
      }
    }
  },
  toggleHomeAbilitySettings() {
    this.setData({ homeAbilitySettingsOpen: !this.data.homeAbilitySettingsOpen });
  },
  changeHomeAbilityVisibility(event) {
    this.setHomeAbilityVisibility(event.detail.value === true);
  },
  hideHomeAbilities() {
    this.setHomeAbilityVisibility(false);
  },
  setHomeAbilityVisibility(visible) {
    const session = this.homeAbilitySession;
    if (!session?.key || !matchesSessionScope(session.scope)) return;
    this.setData({ homeAbilityVisible: visible });
    try { wx.setStorageSync(session.key, visible); } catch { /* Keep the choice for this page. */ }
    if (visible) void this.readHomeAbilities();
    else this.stopHomeAbilityRead();
  },
  noteAbilityEvidenceChange() {
    const session = this.homeAbilitySession;
    if (session) {
      session.dirty = true;
      // Discard a read that started before the confirmed write.
      this.stopHomeAbilityRead();
    }
    this.abilityDetailChannel?.emit("abilityEvidenceChanged");
    return this.readHomeAbilities();
  },
  openAbilityDetail() {
    wx.navigateTo({
      url: "/pages/abilities/index",
      success: ({ eventChannel }) => { this.abilityDetailChannel = eventChannel; }
    });
  }
};

module.exports = { initialHomeAbilities, homeAbilityHandlers };
