"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type ResultEvent = { results: ArrayLike<{ 0: { transcript: string } }> };
type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onresult: ((event: ResultEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};
type Phase = "idle" | "starting" | "listening" | "stopping";
type Recording = { recognition: Recognition; timer?: number; hasText: boolean; stopping: boolean };

function recognitionConstructor() {
  const browser = window as SpeechWindow;
  return window.isSecureContext ? browser.SpeechRecognition ?? browser.webkitSpeechRecognition : undefined;
}

const unavailable = "浏览器语音识别不可用。Windows 可在输入框中按 Win + H 听写。";
const errors: Record<string, string> = {
  "not-allowed": "麦克风权限未开启，请在浏览器站点权限中允许后再试。",
  "service-not-allowed": "浏览器语音服务不可用。Windows 可按 Win + H 听写。",
  "audio-capture": "没有可用的麦克风，请检查录音设备。",
  "no-speech": "暂未听到语音，可以再试一次。",
  network: "浏览器语音服务连接失败。Windows 可按 Win + H 听写。"
};

export function useDictation(updateDraft: (draft: string) => void, limit: number) {
  const recording = useRef<Recording | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [notice, setNotice] = useState("");

  const release = useCallback(() => {
    const active = recording.current;
    recording.current = null;
    if (!active) return;
    window.clearTimeout(active.timer);
    active.recognition.onstart = active.recognition.onend = active.recognition.onresult = active.recognition.onerror = null;
    try { active.recognition.abort(); } catch { /* Recognition already ended. */ }
  }, []);

  const cancel = useCallback(() => {
    release();
    setPhase("idle");
    setNotice("");
  }, [release]);

  useEffect(() => {
    function leavePage() {
      if (recording.current && document.visibilityState === "hidden") cancel();
    }
    document.addEventListener("visibilitychange", leavePage);
    return () => {
      document.removeEventListener("visibilitychange", leavePage);
      release();
    };
  }, [cancel, release]);

  function stop() {
    const active = recording.current;
    if (!active || active.stopping) return;
    active.stopping = true;
    setPhase("stopping");
    try {
      active.timer = window.setTimeout(() => {
        if (recording.current === active) cancel();
      }, 2500);
      active.recognition.stop();
    } catch {
      cancel();
    }
  }

  function start(existing: string) {
    if (recording.current) return;
    const Constructor = recognitionConstructor();
    if (!Constructor) {
      setNotice(unavailable);
      return;
    }
    if (existing.length >= limit) {
      setNotice("输入已达到长度上限，请先缩短草稿。");
      return;
    }
    setNotice("");
    const prefix = existing && !/\s$/u.test(existing) ? existing + " " : existing;
    try {
      const recognition = new Constructor();
      const active: Recording = { recognition, hasText: false, stopping: false };
      recording.current = active;
      recognition.lang = "zh-CN";
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.onstart = () => {
        if (recording.current === active && !active.stopping) setPhase("listening");
      };
      recognition.onresult = ({ results }) => {
        if (recording.current !== active) return;
        // The browser replaces its interim tail. Rebuild the draft from the current result list.
        const spoken = Array.from(results, (result) => result[0].transcript.trim()).filter(Boolean).join(" ");
        active.hasText ||= Boolean(spoken);
        updateDraft(spoken ? (prefix + spoken).slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "") : existing);
        if (prefix.length + spoken.length >= limit) stop();
      };
      recognition.onend = () => {
        if (recording.current !== active) return;
        window.clearTimeout(active.timer);
        recording.current = null;
        setPhase("idle");
        if (!active.hasText && !active.stopping) setNotice(errors["no-speech"]!);
      };
      recognition.onerror = ({ error }) => {
        if (recording.current !== active) return;
        cancel();
        setNotice(errors[error] ?? "语音识别中断，已识别的文字仍在输入框里。");
      };
      setPhase("starting");
      recognition.start();
    } catch {
      cancel();
      setNotice(unavailable);
    }
  }

  return { start, stop, cancel, phase, notice, active: phase !== "idle" };
}
