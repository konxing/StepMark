const shapes = {
  steps: <path d="M4 18h5v-5h5V8h6" />,
  menu: <path d="M4 6h16M4 12h16M4 18h16" />,
  moon: <path d="M20.5 13.2A8.7 8.7 0 0 1 10.8 3.5 8.7 8.7 0 1 0 20.5 13.2Z" />,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></>,
  panel: <><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M15 4v16" /></>,
  home: <><path d="M3 11 12 4l9 7v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" /><path d="M9 20v-6h6v6" /></>,
  spark: <><path d="M12 3c.7 5.2 2.8 7.3 8 8-5.2.7-7.3 2.8-8 8-.7-5.2-2.8-7.3-8-8 5.2-.7 7.3-2.8 8-8Z" /><path d="M19 3v4m-2-2h4M5 17v4m-2-2h4" /></>,
  leaf: <><path d="M19 4c-7.6 0-12 3.8-12 9a5 5 0 0 0 5 5c5.2 0 9-4.4 9-14z" /><path d="M3 21 15 9" /></>,
  target: <><circle cx="11" cy="13" r="8" /><circle cx="11" cy="13" r="4" /><path d="m11 13 8-8m-2 0 2 0V3m0 2h2" /></>,
  bars: <path d="M5 20v-5m5 5V9m5 11V5m5 15V2" />,
  training: <><path d="m2 19 7-11 3 4 4-6 6 13H2Z" /><path d="m7 11 2 2 2-2" /></>,
  record: <><rect x="6" y="4" width="13" height="16" rx="2" /><path d="M9 9h7m-7 4h7m-7 4h4M4 7v10" /></>,
  clock: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3.5 2" /></>,
  settings: <><path d="M4 7h16M4 12h16M4 17h16" /><path d="M9 5v4m6 1v4m-6 1v4" /></>,
  calendar: <><rect x="4" y="6" width="16" height="14" rx="2" /><path d="M8 4v4m8-4v4M4 11h16m-10 4 1.5 1.5L15 13" /></>,
  arrow: <path d="M4 12h15m-6-6 6 6-6 6" />,
  mic: <><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M5 11v1a7 7 0 0 0 14 0v-1m-7 8v3m-4 0h8" /></>,
  stop: <rect x="6" y="6" width="12" height="12" rx="2" />,
  send: <path d="m3 11 17-7-7 17-2.8-7.2L3 11Zm7 3 5-5" />
};

export type WorkbenchIconName = keyof typeof shapes;

export function WorkbenchIcon({ name, className }: { name: WorkbenchIconName; className?: string }) {
  return (
    <svg className={className} width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {shapes[name]}
    </svg>
  );
}
