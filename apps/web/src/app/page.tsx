import { abilityCatalog, abilityCodes } from "@stepmark/core";

const features = [
  {
    title: "从对话开始",
    description: "聊聊手头的问题、你的思考和实际结果，让 AI 逐步了解你。"
  },
  {
    title: "培养习惯",
    description: "用对话记录触发情境、行动和感受，观察一个行为如何慢慢变得自然。"
  },
  {
    title: "推进成长目标",
    description: "把希望改善的方向变成具体目标，关联日常习惯，用真实反馈调整下一步。"
  }
];

export default function Home() {
  return (
    <main className="shell">
      <header className="topbar">
        <a className="wordmark" href="/">
          STEP
          <span>MARK</span>
          <span className="brand-dot">.</span>
        </a>
        <nav className="top-links">
          <a href="/login">登录</a>
        </nav>
      </header>

      <section className="hero landing-growth">
        <h1>
          从一个问题开始
          <br />
          <span>走出自己的一步</span>
        </h1>
        <p>和 AI 自然聊一聊正在做的事。把思考、行动和结果连起来，找到值得练习的小习惯，让每一次尝试都成为了解自己的依据。</p>
        <div className="hero-actions">
          <a href="/dashboard" className="primary-link">
            开始 AI 对话 <span aria-hidden="true">→</span>
          </a>
          <a href="#framework" className="secondary-link">了解成长方向</a>
        </div>
      </section>

      <section id="framework" className="section">
        <div className="section-heading">
          <h2>从真实表现中，逐步了解自己</h2>
          <p>从你的任务、作品和复盘中积累证据。能力估计保留辅助条件和适用范围，缺少依据时留空。</p>
        </div>
        <div className="domains">
          {abilityCodes.map((code) => {
            const domain = abilityCatalog[code];
            return <article className="domain" key={code}>
              <h3>{domain.title}</h3>
              <p>{domain.subdimensions.map(item => item.label).join("、")}</p>
              <div className="domain-bottom">
                <span>在真实任务中练习</span>
                <span className="tag">持续积累</span>
              </div>
            </article>;
          })}
        </div>
      </section>

      <section id="principles" className="section dark-section">
        <div className="section-heading">
          <h2>怎样把成长落到实处</h2>
        </div>
        <div className="feature-grid">
          {features.map((feature) => (
            <article key={feature.title} className="feature">
              <h3>{feature.title}</h3>
              <p>{feature.description}</p>
            </article>
          ))}
        </div>
      </section>

      <footer>
        <span>StepMark · 个人成长</span>
        <span>能力用表现证明 · 习惯用行为证明 · 成长用证据证明</span>
      </footer>
    </main>
  );
}
