const { clearSession, matchesSessionScope, readSessionScope } = require("./session");
const { abilitySummaryPath, defaultAbilityCodes, displayAbilities } = require("../../lib/ability-display");

const initialHomeAbilities = {
  homeAbilityVisible: null,
  homeAbilityReady: false,
  homeAbilitySettingsOpen: false,
  homeAbilityBusy: false,
  homeAbilityError: false,
  homeAbilityRows: null,
  homeAbilityOptions: [],
  homeAbilityHasScores: false
};

const homeAbilityHandlers = {
  clearHomeAbilities() {
    clearTimeout(this.homeAbilityFollowUp);
    this.homeAbilitySession = null;
    this.setData({ ...initialHomeAbilities, habitAbilityPractice: null });
  },
  stopHomeAbilityRead() {
    clearTimeout(this.homeAbilityFollowUp);
    if (this.homeAbilitySession) this.homeAbilitySession.dirty = true;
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
        session.selectionKey = `stepmark:home-ability-selection:v1:${scope.apiBase}:${user.id}`;
        let selected = defaultAbilityCodes;
        try {
          const stored = wx.getStorageSync(session.selectionKey);
          if (Array.isArray(stored) && stored.length && stored.length <= 6) selected = stored;
        } catch { /* Use the defaults. */ }
        session.selected = selected;
        this.setData({ homeAbilityReady: true, homeAbilityVisible: visible });
        if (!visible) return;
      }
      const { abilities } = await this.api(abilitySummaryPath, "GET");
      if (!current()) return;
      session.abilities = abilities;
      this.renderHomeAbilityChoices();
      session.dirty = false;
      if (abilities.some((item) => item.updating)) {
        this.homeAbilityFollowUp = setTimeout(() => {
          if (this.homeAbilitySession === session) {
            session.dirty = true;
            void this.readHomeAbilities();
          }
        }, 5000);
      }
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
  renderHomeAbilityChoices() {
    const session = this.homeAbilitySession;
    const catalog = session.abilities.filter((item) => item.scale === "0_100");
    const available = session.selected.filter((code) => catalog.some((item) => item.abilityCode === code));
    const selected = available.length ? available : defaultAbilityCodes;
    this.setData({
      homeAbilityRows: displayAbilities(session.abilities, selected),
      homeAbilityHasScores: catalog.some((item) => item.overallScore != null || item.displayedTrack != null),
      homeAbilityOptions: catalog.map(({ abilityCode, title }) => {
        const checked = selected.includes(abilityCode);
        return { abilityCode, title, checked, disabled: checked ? selected.length === 1 : selected.length >= 6 };
      })
    });
  },
  changeHomeAbilitySelection(event) {
    const session = this.homeAbilitySession;
    const selected = event.detail.value;
    if (!session?.selectionKey || !matchesSessionScope(session.scope) || !selected.length || selected.length > 6) return;
    const retained = session.selected.filter((code) => selected.includes(code));
    session.selected = [...retained, ...selected.filter((code) => !retained.includes(code))];
    try { wx.setStorageSync(session.selectionKey, session.selected); } catch { /* Keep the page selection. */ }
    this.renderHomeAbilityChoices();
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
