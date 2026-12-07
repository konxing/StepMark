"use client";

import Link from "next/link";
import type { MouseEvent, ReactNode } from "react";
import { WorkbenchIcon } from "./dashboard/workbench-icon";

export function AppPage({ children, toolbar, narrow, mayLeave }: {
  children: ReactNode;
  toolbar?: ReactNode;
  narrow?: boolean;
  mayLeave?: () => boolean;
}) {
  function leave(event: MouseEvent) {
    if (mayLeave && !mayLeave()) event.preventDefault();
  }

  return (
    <main className={narrow ? "app-page app-page-narrow" : "app-page"}>
      <header className="app-page-bar">
        <Link href="/dashboard" className="wordmark" aria-label="StepMark 工作台" onClick={leave}>
          STEP<span>MARK</span><span className="brand-dot">.</span>
        </Link>
        <nav aria-label="页面导航">
          <Link href="/dashboard" onClick={leave}><WorkbenchIcon name="home" />工作台</Link>
          {toolbar}
        </nav>
      </header>
      {children}
    </main>
  );
}
