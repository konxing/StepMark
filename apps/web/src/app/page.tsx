import { abilityCatalog, abilityCodes } from "@stepmark/core";
import { WorkbenchIcon } from "./dashboard/workbench-icon";
import Staircase from "./landing/staircase";

const features = [
  { icon: "spark", title: "聊聊手头的问题", description: "说说想做的事、遇到的困难，和 AI 一起理清思路，定下下一步。" },
  { icon: "leaf", title: "把行动变成习惯", description: "告诉 AI 你在什么情况下开始行动，看看哪些事情做起来越来越自然。" },
  { icon: "target", title: "到新任务里试一试", description: "换个没练过的问题，看看自己能否独立解决，再决定下一次练什么。" }
] as const;

export default function Home() {
  return (
    <main className="landing">
      <header className="topbar">
        <a className="wordmark" href="/">StepMark</a>
        <nav className="top-links" aria-label="首页导航">
          <a href="#principles">如何使用</a>
          <a href="#framework">能力维度</a>
          <a href="/login">登录 <WorkbenchIcon name="arrow" /></a>
        </nav>
      </header>
      <section className="hero">
        <div className="hero-copy">
          <div className="hero-label"><WorkbenchIcon name="spark" />AI 成长伙伴</div>
          <h1>聊聊今天，<br /><span>看见你的成长。</span></h1>
          <p>和 AI 一起定目标，记录每天的习惯。再试试没练过的任务，看看自己进步在哪里。</p>
          <div className="hero-actions">
            <a href="/dashboard" className="primary-link">开始 AI 对话 <WorkbenchIcon name="arrow" /></a>
            <a href="#framework" className="secondary-link">了解成长方向 <span aria-hidden="true">↓</span></a>
          </div>
        </div>
        <Staircase />
      </section>
      <section id="principles" className="feature-grid" aria-label="如何使用">
        {features.map(({ title, description, icon }) => (
          <article key={title} className="feature">
            <WorkbenchIcon name={icon} />
            <div><h2>{title}</h2><p>{description}</p></div>
          </article>
        ))}
      </section>
      <section id="framework" className="framework">
        <h2>从真实表现中，逐步了解自己</h2>
        <p>能力评估会区分独立完成和有提示的表现。证据还不够的地方，分数留空。</p>
        <div className="domains">
          {abilityCodes.map((code, i) => {
            const domain = abilityCatalog[code];
            return <article key={code}>
              <h3><span aria-hidden="true">{String(i + 1).padStart(2, "0")}</span>{domain.title}</h3>
              <p>{domain.subdimensions.map(item => item.label).join("、")}</p>
            </article>;
          })}
        </div>
      </section>
      <footer><span>StepMark · 个人成长</span><a href="/privacy">隐私说明</a></footer>
    </main>
  );
}
