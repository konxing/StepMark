import type { Metadata, Viewport } from "next";
import "./globals.css";
export const metadata: Metadata = {
  title: "StepMark · 个人成长",
  icons: { icon: "/stepmark.svg" },
  description: "从与 AI 的自然交流开始，积累能力证据、培养实用习惯，持续推进成长目标。"
};
export const viewport: Viewport = { interactiveWidget: "resizes-content" };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="zh-CN"><body>{children}</body></html>;
}
