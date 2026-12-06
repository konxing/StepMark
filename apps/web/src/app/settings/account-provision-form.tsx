"use client";

import { useState, type FormEvent } from "react";

export default function AccountProvisionForm() {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  async function addUser(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setPending(true);
    setMessage("");

    try {
      const response = await fetch("/api/v1/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: fields.get("email"), password: fields.get("password") }),
      });
      if (response.ok) {
        form.reset();
        setMessage("账号已建立，可以使用邮箱和初始密码登录。");
      } else {
        const messages: Record<number, string> = {
          400: "请检查邮箱和密码格式。",
          401: "登录已失效，请重新登录。",
          403: "当前账户无权添加用户。",
          409: "该邮箱已关联账户，请使用原账户登录。",
          429: "操作太频繁，请稍后再试。",
        };
        setMessage(messages[response.status] ?? "添加失败，请稍后再试。");
      }
    } catch {
      setMessage("网络错误，请稍后再试。");
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-labelledby="add-user-title">
      <h2 id="add-user-title">添加用户</h2>
      <form className="account-form" onSubmit={addUser}>
        <label htmlFor="new-user-email">用户邮箱</label>
        <input id="new-user-email" name="email" type="email" maxLength={254} required disabled={pending} />
        <label htmlFor="new-user-password">初始密码</label>
        <input id="new-user-password" name="password" type="password" autoComplete="new-password"
          minLength={12} maxLength={128} required disabled={pending} aria-describedby="new-user-password-hint" />
        <small id="new-user-password-hint">使用 12 到 128 个字符，私下交给该用户。</small>
        <button type="submit" disabled={pending}>{pending ? "正在添加…" : "添加用户"}</button>
        <p role="status">{message}</p>
      </form>
    </section>
  );
}
