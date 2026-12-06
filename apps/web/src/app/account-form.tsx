"use client";

import { useState } from "react";

export default function AccountForm() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (loading) return;
    setLoading(true);
    setMessage("");

    try {
      const response = await fetch("/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
        credentials: "same-origin",
      });

      if (response.ok) {
        const next = new URLSearchParams(location.search).get("next");
        if (next === "/growth") {
          location.assign("/growth");
          return;
        }

        // Only follow the same-origin desktop consent endpoint.
        const target = next?.startsWith("/api/v1/auth/desktop/authorize?")
          ? new URL(next, location.origin)
          : null;
        location.assign(
          target?.origin === location.origin && target.pathname === "/api/v1/auth/desktop/authorize"
            ? target.pathname + target.search
            : "/dashboard",
        );
        return;
      }

      setMessage(
        response.status === 429
          ? "请求太频繁，请稍后再试。"
          : response.status === 503
            ? "登录服务尚未配置完成。"
            : "登录失败，请核对邮箱和密码，或联系管理员。",
      );
    } catch {
      setMessage("网络错误，请稍后再试。");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="account-shell">
      <a className="wordmark" href="/">
        STEP
        <span>MARK</span>
        <span className="brand-dot">.</span>
      </a>
      <h1>欢迎回来</h1>
      <p>你的能力证据、习惯和成长记录仅属于你的账户。</p>

      <form onSubmit={submit} className="account-form">
        <label htmlFor="email">邮箱</label>
        <input
          id="email"
          type="email"
          autoComplete="email"
          maxLength={254}
          required
          value={email}
          onChange={e => setEmail(e.target.value)}
        />

        <label htmlFor="password">密码</label>
        <input
          id="password"
          type="password"
          autoComplete="current-password"
          maxLength={128}
          required
          value={password}
          onChange={e => setPassword(e.target.value)}
        />
        <button type="submit" disabled={loading}>
          {loading ? "提交中…" : "登录"}
        </button>
        <p role="status" aria-live="polite">{message}</p>
      </form>

      <p><a href="/forgot-password">忘记密码？</a></p>
      <p>需要账号，请联系管理员。</p>
    </main>
  );
}
