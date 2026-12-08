const speechHint = "语音由微信同声传译处理，转写后可修改再发送。";
const unavailable = "当前版本未启用微信语音服务，可用手机键盘的听写功能。";

const dictationHandlers = {
  toggleDictation() {
    if (this.dictation) return this.stopDictation();
    const { chatBusy, chatPending, chatConsentUser, chatInput } = this.data;
    if (chatBusy || chatPending || !chatConsentUser) return;
    if (chatInput.length >= 16000) {
      this.setData({ voiceStatus: "输入已达到长度上限，请先缩短草稿。" });
      return;
    }
    let manager;
    try {
      manager = requirePlugin("WechatSI").getRecordRecognitionManager();
    } catch {
      this.setData({ voiceStatus: unavailable });
      return;
    }
    const run = { manager, stopping: false, discard: false, mounted: true, heard: false };
    const current = () => this.dictation === run;
    const canUpdateDraft = () => current() && !run.discard && this.data.chatConsentUser === chatConsentUser;
    this.dictation = run;
    const apply = (text) => {
      text = typeof text === "string" ? text.trim() : "";
      if (!canUpdateDraft() || !text) return;
      run.heard = true;
      const separator = chatInput && !/\s$/u.test(chatInput) ? " " : "";
      const draft = chatInput + separator + text;
      this.setData({ chatInput: draft.slice(0, 16000).replace(/[\uD800-\uDBFF]$/u, "") });
      this.saveAssistantDraft?.();
      return draft.length >= 16000;
    };
    const finish = (message) => {
      if (!current()) return;
      this.dictation = null;
      if (run.mounted) this.setData({ voiceActive: false, voiceStopping: false, voiceStatus: run.discard ? speechHint : message });
    };
    manager.onStart = () => {
      if (!current()) return;
      if (run.stopping) { try { manager.stop(); } catch { /* The final event clears the session. */ } }
      else if (canUpdateDraft()) this.setData({ voiceStatus: "正在听写，文字会实时显示。" });
    };
    manager.onRecognize = (event) => {
      if (apply(event.result)) this.stopDictation();
    };
    manager.onStop = (event) => {
      apply(event.result);
      finish(run.heard ? "可检查或修改转写后发送。" : "暂未听到语音，可以再试一次。");
    };
    manager.onError = () => finish("语音识别中断，请检查微信麦克风权限或网络。");
    this.setData({ voiceActive: true, voiceStopping: false, voiceStatus: "正在打开麦克风…" });
    try { manager.start({ lang: "zh_CN", duration: 60000 }); }
    catch { finish("微信语音服务暂时不可用。"); }
  },
  stopDictation(discard = false, updatePage = true) {
    const run = this.dictation;
    if (!run) return;
    run.discard ||= discard;
    run.mounted &&= updatePage;
    if (run.stopping) return;
    run.stopping = true;
    if (run.mounted) this.setData({ voiceStopping: true, voiceStatus: discard ? speechHint : "正在整理最后一段…" });
    try { run.manager.stop(); } catch { /* onStart will stop a session that is still opening. */ }
  }
};

module.exports = { dictationHandlers, speechHint };
