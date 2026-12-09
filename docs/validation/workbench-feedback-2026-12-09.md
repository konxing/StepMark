# Workbench habit feedback and compact ability overview

- Web: “反馈近况” opens chat with a removable text context above the draft. The draft is preserved. The context is included only when sending a non-empty reply. Retries keep the complete original payload and never enable an authorization toggle.
- Web: phone and short-window layouts default to a one-line ability overview. The desktop layout never shows an ineffective collapse button. The home summary keeps the overall estimate separate from partial ability evidence and leaves small deltas to the detailed view.
- Windows: “跟 AI 说近况” opens chat without replacing the draft. A structured saved-change receipt opens the relevant habit and selects the record when it is in the returned recent records. Progress-only responses do not create a saved-record link. The existing habit list, goal view and practice links remain available.

## Verification

- Core, contracts and Web TypeScript typechecks.
- 20 desktop frontend, module boundary and assistant message-state checks.
- Chromium with local fixtures: 1440×900, 1024×600 and 390×780 Web layouts; habit feedback, draft preservation, cancel, unchanged retry and evidence consent. Desktop assets through a mocked bridge: normal Enter vs Shift+Enter and a synthetic composition event, then habit feedback, asynchronous receipt and exact record selection.
- The standalone assistant multi-client static contract file has two pre-existing assertions failing identically on the original head (unrelated evidence-utility and B08 source assertions). This change does not modify the assistant server or mini-program.
- No database or real-provider tests in this pass. Native Windows packaging and actual Chinese IME are not covered by the local browser checks.
