"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { duration, motionSamples } from "./stair-geometry";
import styles from "./journey.module.css";

const playedKey = "stepmark:entrance:v1";
const translate = ({ x, y }: { x: number; y: number }) => `translate(${x}px, ${y}px)`;

// Server markup is the finished illustration. The landing page and all its
// links remain usable without hydration, storage or the Web Animations API.
function animate(scene: HTMLDivElement) {
  const timing = { duration, easing: "linear" };
  const frames = motionSamples();
  const ball = scene.querySelector<SVGGElement>("[data-ball]")!;
  const shadow = scene.querySelector<SVGGElement>("[data-shadow]")!;
  return [
    ball.animate(frames.map(({ centre, offset }) => ({ offset, transform: translate(centre) })), timing),
    shadow.animate(frames.map(({ shadow, distance, offset }) => ({
      offset, transform: translate(shadow) + ` scale(${1 + Math.min(distance, 85) / 100})`,
      opacity: Math.max(0, 1 - distance / 80)
    })), timing),
    ...Array.from(scene.querySelectorAll("[data-tread]"), (element, i) => element.animate([
      { transform: "translateY(54px)", opacity: 0 },
      { transform: "translateY(0)", opacity: 1 }
    ], { duration: 580, delay: i * 105, fill: "backwards", easing: "cubic-bezier(.2,.8,.2,1)" }))
  ];
}

export default function Journey({ children }: { children: ReactNode }) {
  const scene = useRef<HTMLDivElement>(null);
  const control = useRef<(() => void) | null>(null);
  const [state, setState] = useState<"loading" | "static" | "playing" | "ready">("loading");

  useEffect(() => {
    if (!scene.current || !scene.current.animate || !window.matchMedia) {
      setState("static");
      return;
    }
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let active: Animation[] = [];
    const reset = () => {
      active.forEach(animation => {
        animation.onfinish = null;
        animation.cancel();
      });
      active = [];
    };
    const finish = () => {
      reset();
      setState(reduce.matches ? "static" : "ready");
    };
    function play() {
      if (reduce.matches || !scene.current || document.hidden) return;
      active = animate(scene.current);
      active[0]!.onfinish = finish;
      setState("playing");
    }
    control.current = () => active.length ? finish() : play();
    const hide = () => { if (document.hidden && active.length) finish(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && active.length) finish(); };
    let played = false;
    try { played = sessionStorage.getItem(playedKey) === "1"; } catch { /* Storage can be disabled. */ }
    // Defer the storage write until the effect survives its first frame.
    // Strict Mode mounts and immediately cleans up the first effect in dev.
    const start = requestAnimationFrame(() => {
      if (played || reduce.matches || document.hidden || location.hash) return finish();
      play();
      try { sessionStorage.setItem(playedKey, "1"); } catch { /* Storage is optional. */ }
    });
    reduce.addEventListener?.("change", finish);
    document.addEventListener("visibilitychange", hide);
    document.addEventListener("keydown", escape);
    return () => {
      control.current = null;
      cancelAnimationFrame(start);
      reset();
      reduce.removeEventListener?.("change", finish);
      document.removeEventListener("visibilitychange", hide);
      document.removeEventListener("keydown", escape);
    };
  }, []);

  return <div className={styles.scene} ref={scene} data-phase={state}>
    {children}
    {(state === "playing" || state === "ready") && <button type="button" className={styles.control} onClick={() => control.current?.()}>
      <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={state === "playing" ? "M4 4l9 6-9 6zM16 4v12" : "M3 9a7 7 0 1 1 2 6M3 4v5h5"} />
      </svg>
      {state === "playing" ? "跳过动画" : "重播动画"}
    </button>}
  </div>;
}
