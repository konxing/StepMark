# StepMark research, measurement methods, and model contracts

**Research status: literature-backed design, not a validated assessment.** Version 0.1, 2026-11-10.
The mathematical functions in packages/core implement deterministic primitives only. Scientific use requires instrument adaptation, ethics/privacy review, calibration samples, reproducible scoring benchmarks, and validation.

## 1. What to measure

Do not claim one unified "human ability" score. Use a versioned registry of _constructs_, each with a test blueprint, observed indicators, discriminant/convergent validation, evidence quality and uncertainty. Initial constructs: reasoning.logic, expression.structure, attention.control. Add metacognition, prediction calibration, observation, transfer-of-learning only after validating tasks.

The NIH Toolbox Cognition Battery adult validation provides precedents for measuring executive function with test-retest/convergent/discriminant evidence. OECD PIAAC provides a reference for literacy, numeracy, and adaptive problem solving.

Research:

- Zelazo et al. (2014) NIH Toolbox Cognition Battery (CB): Validation of executive function measures in adults: https://scispace.com/papers/nih-toolbox-cognition-battery-cb-validation-of-executive-3wslh3fz8c
- OECD Survey of Adult Skills: https://www.oecd.org/en/publications/survey-of-adult-skills-2023_3639d1e2-en.html
- AERA/APA/NCME Standards for Educational and Psychological Testing: https://ncme.org/resources/books/testing-standards/
- Millsap (2010) Testing Measurement Invariance Using Item Response Theory in Longitudinal Data: https://scispace.com/papers/testing-measurement-invariance-using-item-response-theory-in-2p23etklpk

## 2. Habits: separate constructs, do not make them ability points

- Adherence `C = sum(eligible_i * completed_i) / sum(eligible_i)`. Return **null** if there are no eligible opportunities, not zero. Record whether an opportunity was eligible; deduplicate by (habitId, opportunityKey).
- Automaticity index: compute `S = 100 * (mean(q1..q4) - 1) / 6` for 4 Likert 1..7 responses. **This normalization is a product display transformation** and does not establish interval measurement, equivalent items, or validity. The current code deliberately does not reproduce a copyrighted or licensed translation. Only use a properly sourced and validated SRBAI translation before naming measured results "SRBAI".
- Exploratory asymptotic progression curve `H(n)=H0+(Hmax-H0)*(1-exp(-k*n))` with `0<=H0<=Hmax<=100, 0<k<=1`. `n` = context-linked effective repetitions. Fit to repeated automaticity observations, not inferred from repetition counts. The v2 code fits the intercept rather than anchoring the first observation, uses a deterministic rate grid and compares against a constant model with AICc; it returns an `exploratory` estimate and diagnostics. This **is our engineering approximation** reflecting Lally et al.'s asymptotic observations, not a population-calibrated universal law. No automatic "habit complete" threshold.
- Distinguish habit _instigation_ (starting after a cue) versus _execution_ (automatic performance of steps); v0.1 only measures an undifferentiated self-reported proxy. Add distinct observations in phase 2.
- For individual fit validity require enough repeated observations across time/behavior, missingness analysis, sensitivity to alternative models, posterior/bootstrapped uncertainty and holdout prediction; six samples in code are solely a guard against nonsensical fits.

Research:

- Verplanken & Orbell (2003) SRHI: https://scispace.com/papers/reflections-on-past-behavior-a-self-report-index-of-habit-jmp3ws5ueu
- Lally et al. (2010) How are habits formed?: https://scispace.com/papers/how-are-habits-formed-modelling-habit-formation-in-the-real-4iq5e623zp
- Gardner et al. (2012) SRBAI automaticity subscale: https://scispace.com/papers/towards-parsimony-in-habit-measurement-testing-the-4x2rbk8226
- Gardner et al. (2016) Habitual instigation and habitual execution: https://scispace.com/papers/habitual-instigation-and-habitual-execution-definition-5d959gh006
- Lally & Gardner (2013) Promoting habit formation: https://scispace.com/papers/promoting-habit-formation-8y8vm90y78
- Gollwitzer (1999) Implementation intentions: https://scispace.com/papers/implementation-intentions-strong-effects-of-simple-plans-5a7euxxbxr

## 3. Item-response theory (2PL)

For **calibrated dichotomous items**, `P(X_i=1|theta) = 1/(1 + exp(-a_i*(theta-b_i)))`.
`a_i>0` is discrimination, `b_i` difficulty, `theta` ability on a defined latent scale.
Binary item Fisher information `I_i(theta)=a_i^2*P_i*(1-P_i)`.
Implemented: probability and information. NOT implemented: parameter calibration, posterior ability estimation, CAT or normative percentiles.

Do not assume estimated theta values are comparable across constructs, across independently calibrated forms, or across time without measurement invariance and linking. Until real calibration, report task-specific raw performance and uncertainty, not a scientific "IQ" or global intelligence index.

## 4. Open-ended communication scoring

Create an explicit anchored rubric with dimensions `d`, positive weights `w_d`, ordinal levels `r_d in {0,1,2,3,4}`.
`TaskScore = 100 * sum(w_d*r_d)/(4*sum(w_d))`.
It is a **task display score**, not automatically a psychometric measure. Fix scoring version; anchor each level with behavioral examples, hold back benchmark responses. Conduct blind double human scoring, calculate weighted kappa/ICC as appropriate, compare AI judges to experts, test score drift, variance across dialects and speaking conditions, and require reviewer escalation.
AI output MUST be provisional, structured, schema-validated and auditable. Humans/explicit calibration determine whether scores can contribute to a capability estimate.

Research:

- Large language models and automated essay scoring of English language learner writing: Insights into validity and reliability (2024): https://scispace.com/papers/large-language-models-and-automated-essay-scoring-of-english-3gz6xvxrlv
- LLM-Rubric: A Multidimensional, Calibrated Approach: https://scispace.com/papers/llm-rubric-a-multidimensional-calibrated-approach-to-mplb310na4j3
- Unveiling Scoring Processes: Dissecting the Differences between LLMs and Human Graders (2024): https://scispace.com/papers/unveiling-scoring-processes-dissecting-the-differences-6u0kfrcz68yo

## 5. Predictive judgment calibration

For resolved binary forecasts, Brier score `BS = (1/N)*sum((p_i-y_i)^2)`, where `0<=p<=1` and `y in {0,1}`. Lower is better. The implementation checks inputs and does not fabricate outcomes.
Avoid treating raw Brier scores from very different event difficulties as directly comparable; track base-rate benchmarks, proper resolution and calibration plots.

## 6. Confidence and uncertainty

For an observed success fraction with independent Bernoulli trials, Wilson interval:
`center = (p + z^2/(2n))/(1+z^2/n)`
`half = z * sqrt(p*(1-p)/n + z^2/(4n^2))/(1+z^2/n)`
`[center-half, center+half]`, clipped to [0,1].
This is only for the observed proportion under relevant assumptions, **not a latent-ability confidence interval**. Repeated tasks on the same participant can violate independence. Provide effective sample size / longitudinal models later.

## 7. Habit-to-ability: test hypotheses, not auto-add points

Candidate exploratory longitudinal regression:
`Delta Ability(d,t) = beta(d,0) + sum_h beta(d,h)*Exposure(h,t) + epsilon(d,t)`.
Store relationships as hypotheses with evidence grade. Do not assign fixed positive multipliers, and do not claim causality from observational coefficients. Randomize task variants, alternate intervention periods where appropriate, add active controls, check maintenance and transfer to novel tasks.
Affecting trained-task speed ≠ general cognitive enhancement.

Research:

- Owen et al. (2010) Putting brain training to the test: https://scispace.com/papers/putting-brain-training-to-the-test-30pssc0a0z
- Simons et al. (2016) Do Brain-Training Programs Work?: https://scispace.com/papers/do-brain-training-programs-work-2iabn3a0mh
- Schmiedek et al. (2010) COGITO training and broad abilities (contrasting result): https://scispace.com/papers/hundred-days-of-cognitive-training-enhance-broad-cognitive-40r25rfiuh

## 8. Open source projects to investigate

- jsPsych (browser behavioral studies): https://github.com/jspsych/jsPsych
- lab.js (web experiment design): https://lab.js.org/
- PsychoPy and PsychoJS (experiment reference): https://github.com/psychopy/psychopy
- catsim (CAT simulations, Python): https://github.com/douglasrizzo/catsim
- mirt (IRT estimation in R): https://cran.r-project.org/package=mirt
- Habitica (gamified UX reference only): https://github.com/HabitRPG/habitica
- Promptfoo (LLM rubric regression testing): https://www.promptfoo.dev/docs/guides/llm-as-a-judge/

Check LICENSE, upstream security, third-party assets, test content copyright, mobile precision and protocol before integrating code. Do not copy test materials with restrictive licensing.

## 9. Further reading (not interchangeable with peer-reviewed scales)

- Douglas W. Hubbard, _How to Measure Anything_: operationalizing uncertain measurements.
- Robert F. DeVellis & Carolyn T. Thorpe, _Scale Development_: validation, reliability, and construct structure.
- Furr, _Psychometrics: An Introduction_: foundations for measurement models.
- James Clear, _Atomic Habits_: product-design inspiration only, not a source of validated psychometric thresholds.

## 10. Math upgrade v0.2 — Bayesian estimates, adaptive design and time-aware monitoring

**Scope:** deterministic core primitives with tests, plus an authorized habit-insights API. These are _candidate statistical models_, not product-valid normative psychological metrics.

### 10.1 Beta-Binomial smoothing for observed adherence

Let eligible opportunities be \(n\), completed opportunities \(s\), completion propensity \(p\), prior \(p\sim Beta(\alpha_0,\beta_0)\).
If opportunities are conditionally independent and exchangeable, the posterior is
\[
p\mid s,n \sim Beta(\alpha_0+s,\beta_0+n-s).
\]
Posterior mean \(E[p\mid s,n]=(\alpha_0+s)/(\alpha_0+\beta_0+n)\), posterior variance
\[
Var(p\mid s,n)=\frac{(\alpha_0+s)(\beta_0+n-s)}
{(\alpha_0+\beta_0+n)^2(\alpha_0+\beta_0+n+1)}.
\]
StepMark uses the explicitly chosen experimental uniform \(Beta(1,1)\) prior, returns **null at n=0**, preserves the raw completion fraction and Wilson interval alongside the posterior mean and SD. A rate of 100% after a single success is not evidence of perfect future adherence. Correlation between opportunities makes the Beta-Binomial calculation overconfident; do not interpret as a clinical/psychometric credible interval.
**Implementation:** `packages/core/src/bayesian.ts`; owner-scoped aggregate API `GET /api/v1/habits/:id/insights`, backed by a `(habitId,eligible,completed)` database index.

### 10.2 Improved automaticity curve fit

The original curve incorrectly anchored its intercept at the first observation; the first self-report has noise and often occurs after many repetitions.
For observations \(y_i\) at actual effective repetition counts \(n_i\), fit
\[
\widehat y_i = b+(M-b)(1-e^{-kn_i}), \quad 0\le b\le M\le 100, k>0,
\]
minimizing \(\sum_i (y_i-\widehat y_i)^2\).
The v2 algorithm searches log-spaced \(k\) and solves bounded least-squares intercept/amplitude, without copying the first data point. It compares with constant automaticity via small-sample corrected AIC:
\[
AIC_c = n\log(RSS/n)+2K+\frac{2K(K+1)}{n-K-1}.
\]
The resulting `aiccAdvantage` and `trendSupported` are **exploratory descriptive fit diagnostics only**. Independent normal residual and sufficient repeated observations assumptions are not proven; held-out forecasting and patient-specific uncertainty are future work. No threshold implies a habit has formed.
**Implementation:** `packages/core/src/habit.ts` (model version `asymptote-constrained-ls-v2`).

### 10.3 Calibrated adaptive item selection: minimize variance per unit of time

After psychometrically validated 2PL item calibration, model \(P(X_i=1\mid\theta)\), combine binary answer likelihoods with a standard normal prior \(\theta\sim N(0,1)\), and compute posterior mean/variance by finite quadrature:
\[
p(\theta\mid\mathbf{x})\propto \phi(\theta)\prod_i P_i(\theta)^{x_i}(1-P_i(\theta))^{1-x_i}.
\]
For a candidate item \(j\) compute expected variance after observing its response
\[
EV_j=P_j(1)Var(\theta\mid X_j=1)+P_j(0)Var(\theta\mid X_j=0)
\]
where the predictive probabilities integrate over the **current posterior**. Score candidate by \(U_j=(Var(\theta\mid\mathbf{x})-EV_j)/E[T_j]\) (estimated seconds).

**Performance identity (exact under the binary posterior approximation):** by the law of total variance,
\[
\Delta V_j=Var(\theta\mid\mathbf{x})-EV_j
=\frac{Cov(\theta,X_j\mid\mathbf{x})^2}{p_j(1-p_j)},
\]
with \(p_j=E[P_j(\theta)\mid\mathbf{x}]\). The implementation computes \(p_j\) and \(E[\theta P_j(\theta)\mid\mathbf{x}]\) in a **single grid pass**, avoiding separately constructing two hypothetical posteriors for every candidate. A numerical equivalence unit test compares the result with the explicit conditional-variance calculation. This reduces model-side computation, but has not yet been independently benchmarked under production item-bank sizes.
Choose the highest valid utility after enforcing calibration version, item non-reuse, exposure cap and optional content balance. This may reduce burden by selecting informative shorter tests, but **requires real item calibration and empirical comparison before rollout**. No unvalidated item is accepted into this selector.

This follows literature on EAP, Bayesian selection and information-per-response-time:

- Bock & Mislevy (1982), _Adaptive EAP Estimation of Ability_: https://scispace.com/papers/adaptive-eap-estimation-of-ability-in-a-microcomputer-3bkw35snyd
- van der Linden (1998), _Bayesian item selection criteria_: https://scispace.com/papers/bayesian-item-selection-criteria-for-adaptive-testing-46nyyjq3s7
- Kyung (2018), _Components of the item selection algorithm_: https://pmc.ncbi.nlm.nih.gov/articles/PMC5968224/
- Choe et al. (2017), _Optimizing the Use of Response Times_: https://doi.org/10.3102/1076998617723642
- Ertuna et al. (2026), _A Comparison of Item Selection Methods and Parameter Estimation Approaches for Online Calibration_: https://doi.org/10.1177/00131644261478843
  **Implementation:** `packages/core/src/adaptive.ts` — used only as a research API; existing four demo items remain uncalibrated and are **not** used with this module.

### 10.4 Online local-level state-space filter for linked retests

When scores have the **same calibrated scale**, tasks are comparably difficult, and their measurement standard errors are known, a local-level Gaussian filter may summarize repeated assessments without overreacting to one noisy observation. Assume
\[
\theta*t=\theta*{t-1}+\eta*t,\quad Var(\eta_t)=q\Delta t,\qquad
y_t=\theta_t+\epsilon_t,\quad Var(\epsilon_t)=r_t.
\]
Predict uncertainty \(V_t^-=V*{t-1}+q\Delta t\), Kalman gain \(K*t=V_t^-/(V_t^-+r_t)\), and update
\(m_t=m*{t-1}+K*t(y_t-m*{t-1})\), \(V_t=(1-K_t)V_t^-\).
Larger error means less weight on a test; a long gap allows more latent uncertainty. The returned ±1.96 SD band is conditional on the model assumptions, **not a proven human-development confidence band**. Never use uncalibrated question percentages in this filter.

- McArdle (2009), _Latent Variable Modeling of Differences and Changes with Longitudinal Data_: https://scispace.com/papers/latent-variable-modeling-of-differences-and-changes-with-qjfanm5ekd
- Schuurman & Hamaker (2019), _Measurement error and person-specific reliability_: https://scispace.com/papers/measurement-error-and-person-specific-reliability-in-4nsr8wh2u1
- Ferrer & McArdle (2010), _Longitudinal Modeling of Developmental Changes_: https://scispace.com/papers/longitudinal-modeling-of-developmental-changes-in-rvxud64uya
  **Implementation:** `packages/core/src/longitudinal.ts` (not yet enabled on user ability screens).

### 10.5 Research warning: a good retrospective fit does not imply good future predictions

2025 evidence comparing multiple knowledge tracing models using time-based cross-validation reports failures to capture spacing and forgetting despite acceptable retrospective fit. We therefore require chronological holdouts and an explicit naive baseline before adding adaptive skill recommendations.

- Schuetze et al. (2025), _Capturing Session-to-Session Dynamics of Learning and Forgetting_: https://doi.org/10.1007/s40593-025-00508-3

### 10.6 Release gates for math models

1. Mathematical unit tests / stable numerics on edge cases.
2. Simulations under realistic missing data, dependence, device drift and item calibration uncertainty.
3. Time-split cross-validation, prospective scoring and calibration plots against simple baselines.
4. Only then use inferred ability values or automaticity trajectories in user-facing claims.
5. Audit sampling bias, demographic/device fairness, population representativeness, and privacy consent before any shared norms.

**Explicit product distinction:** observed completion is a raw behavioral fact, Bayesian completion propensity is a conditional prediction, self-reported automaticity is an experimental index, and latent ability is a separate psychometric construct.

### 10.7 Forecast skill relative to a **precommitted** reference

Absolute Brier loss depends on the underlying event frequency and mix; a low Brier score alone does not prove a person is an unusually good forecaster. For resolved binary events with forecast probability \(p*i\), outcome \(y_i\), and **independently specified, pre-resolution** baseline probability \(q_i\):
\[
BS*{user} = \frac1N\sum*i(p_i-y_i)^2,\quad
BS*{ref} = \frac1N\sum*i(q_i-y_i)^2,\quad
BSS=1-\frac{BS*{user}}{BS*{ref}}.
\]
\(BSS>0\) means better than the stated reference on the evaluated events; \(BSS=0\) equals the reference; negative scores mean worse. If \(BS*{ref}=0\), the skill score is undefined and returns null. **Do not clip negative values**. The reference must be recorded before the user makes the forecast and before outcome resolution. Predictions on the same issue can be dependent; small samples cause large uncertainty, so do not convert BSS directly to a 0–100 human ability score.

Implementation: `packages/core/src/measurement.ts::brierSkillAgainstReference`, with mandatory reference policy version and validated timestamps. A research-only `prediction.calibration` construct has been added. A dedicated durable forecast journal, result adjudication, and reference-policy rules are required before making this user-facing.

References:

- Japan Meteorological Agency, _NWP Guide: A.3.2 Brier Skill Score_: https://www.jma.go.jp/jma/jma-eng/jma-center/nwp/outline2022-nwp/pdf/outline2022_all.pdf
- ECMWF, _Verification of Ensembles_: https://www.ecmwf.int/sites/default/files/elibrary/2007/15489-verification-probability-forecasts.pdf
- Bradley et al. (2008), _Sampling Uncertainty and Confidence Intervals for the Brier Score and Brier Skill Score_: https://doi.org/10.1175/2007WAF2007049.1

## 11. Habit growth indicator, user reflection and maintenance (experimental policy v1)

This section describes an **engineering visualization**, not a scientifically validated estimate of "probability a habit has formed". Lally et al. observed individualized asymptotic trajectories, NOT a universal fixed number of repetitions. Gardner et al. distinguish automatic initiation (cue triggers starting) from fluent execution. StepMark's progress indicator must never be added directly to a person's latent ability score.

### 11.1 Observed evidence

- N = distinct successfully completed eligible opportunities. A failed opportunity and an unavailable opportunity are distinct.
- User may provide one low-burden 0–4 response about initiation (not task fluency) and/or an optional diary sentence after executing.
- Without opt-in, diary text remains first-party. With explicit opt-in, only the single diary text is queued for server-side classification; no account history, other user data or raw tokens are sent.
- Optional AI output is a **provisional coding**: 0..4 level, 0..1 confidence, and a verbatim evidence quote. Evidence quote must be a substring of the note and confidence >= .65. Unclear text yields null. A user's explicit response always takes precedence over AI coding.
- Repeated same-day diary entries count only once for the confidence measure. Prefer longitudinal evidence from distinct days.

### 11.2 Visual progress formula

Repetition indicator:
\[
R(N)=100(1-e^{-N/55}).
\]
The denominator 55 is a **v1 interface shaping parameter**, NOT an empirical average or biological threshold. It must be adjusted or removed if validation finds poor predictions.

Ordinal initiation observations are displayed with the following **illustrative** coding:
0 = 0, 1 = 15, 2 (mild hesitation) = 35, 3 (mostly natural) = 70, 4 (no deliberation) = 100.

Let \(A_t\) be the weighted average of up to 12 daily initiation reports in the past 90 days, using weights \(w_i=2^{-\Delta days_i/35}\). AI-only readings are excluded from this direct self-report average and remain provisional annotations; they must still be supported by an exact quote.
The displayed score is
\[
P_t=\min\left(C(E_t),\;0.45R(N_t)+0.55A_t\right).
\]
If no valid initiation evidence, use \(A=0\); the repetition-only score is capped at 45.
Evidence-dependent caps: 0 reports max 45, 1 max 65, 2 max 80, 3+ reports within 14 days max 85, 3+ spanning >=14 days max 96. These cap choices and weights are unvalidated **product heuristics** designed to prevent apparent certainty based on a single diary entry.

**Two non-normative illustrations:** N=20 and one mild-hesitation report: R=30.5; P≈33.0%. N=90 and three spaced, recent, spontaneous starts: R≈80.5; P≈91.2%. These values do NOT establish what a real person's "habit maturity" actually is.

### 11.3 Maintenance state and follow-up

Product policy (not a universal definition): when P>=80, N>=20, three initiation reports spanning at least 14 days, and most recent initiation level >=3, label "relatively stable — monitoring maintenance", **not** "verified habit formed".
When further reports show difficulty, the progress indicator may fall. Missing reports alone don't prove loss: mark the evidence as stale and ask for a light review instead of forcing the score down. A missed day must not automatically reset progress.

After the latest rating or completion, propose in-app reflection after approximately:

- 7 days with sparse evidence,
- 14 days with moderate evidence,
- 28±2 days for stable cases.

The ±2 day offset is a deterministic per-habit jitter, NOT a predictive AI-derived schedule. Once the due date arrives, the app offers a one-tap review during a visit. **No push message or background notification has been implemented**, and in-app prompts can be switched off. Messaging outside the app requires separate permission and future work.

### 11.4 AI architecture and privacy

The HTTP request writes the user's action/optional notes quickly; it does not wait for an LLM. A separately scheduled, quota-limited backend worker can classify opted-in notes using an explicitly configured, fixed-host provider. No model output can write ability estimates, modify account data or choose arbitrary tools. Store model and prompt versions, raw submitted rating separately, consent state, and status. Account export and delete include reflections.

LLM coding must be calibrated against blinded human annotations before showing it as scientifically reliable. Validate dialect/language robustness, calibration error and over-attribution. User's description remains the primary first-person evidence, and AI silence/uncertainty must never be interpreted as low automaticity.

### 11.5 Core sources

- Lally et al. (2010), _How are habits formed?_ https://doi.org/10.1002/ejsp.674
- Gardner et al. (2012), automaticity subscale SRBAI: https://pmc.ncbi.nlm.nih.gov/articles/PMC3552971/
- Gardner, Phillips & Judah (2016), _Habitual instigation and habitual execution_: https://pubmed.ncbi.nlm.nih.gov/26991427/
- Wood & Rünger (2016), _Psychology of Habit_: https://doi.org/10.1146/annurev-psych-122414-033417
- Edgren et al. (2024), longitudinal heterogeneity in habit decay: https://scispace.com/papers/the-temporal-trajectories-of-habit-decay-in-daily-life-an-3ijhfgngncbv

### 11.6 Scientific validation gates

Conduct repeated-measure reliability and predictive comparisons with simple count and automaticity-only baselines; measure correlations between practice and genuinely independent skill outcomes. Do not merge voluntary diaries with validated SRBAI scores or directly infer ability gains. Score precision (0.1) is UI formatting, not measurement accuracy.

### 11.7 Review policy v1.1 — cue-eligible logging and lower-burden monitoring

Observations distinguish (i) completed when cue/opportunity was available, (ii) not completed when eligible, (iii) no cue/opportunity. Case (iii) is excluded from the denominator \(n\_{eligible}\), and missing logs are **not** automatically encoded as failures. This prevents an absent stimulus from masquerading as habit decay. Repetition count still requires completion.

For maintenance, an exploratory _scheduling_ rule labels a recent sharp decline in natural initiation (0–4 ratings, latest <= 2 and a drop >= 2 from the previous valid daily reading, or three consecutive low ratings) as `recent_difficulty`. This prompts an in-app check approximately 6 days after the latest rating rather than the stable-habit interval (28±2 days). Other cases use approximately 7 or 14 days. The rule **does not** prove relapse and makes no claims about an optimal population-wide review interval. Its purpose is to reduce unnecessary prompts while checking plausible state changes sooner.

The home page requests an owner-scoped, batched list of due reviews instead of relying on users opening every habit. No Web Push or WeChat subscription messages are sent.

Scientifically important distinctions:

- Gardner et al. (2016) distinguish habitual instigation and habitual execution: https://doi.org/10.1111/bjhp.12189
- Gardner et al. (2024) highlight that maintained behavior need not imply a habit and that cue exposure matters: https://doi.org/10.1111/spc3.12975
- Edgren et al. (2024) find high person-to-person variability in habit decay: https://doi.org/10.1111/aphw.12612
- 2024 meta-analysis reports highly variable formation times and high risk of bias in many included studies: https://pubmed.ncbi.nlm.nih.gov/39685110/

The next evaluation should compare the proposed schedule against periodic fixed reminders, measure skipped reminders and diary burden, and explicitly ask the user for consent/preferences before any _external_ notification.

### 11.8 AI consent and diary deletion as part of measurement ethics

Users can revoke a single note's future AI processing or delete the note. When processing is already in flight, the operation returns a conflict instead of falsely guaranteeing revocation. A successful revoke removes platform-held derived classifications, but **cannot undo a prior third-party transmission**. A successful local deletion does not itself prove erasure by an external processor. Both operations require server-side user scoping and are independently tested.

## 12. Preserve last-evidenced habit growth and independently flag stale evidence (2026-11-12)

The experimental progress indicator \(P_t\) represents the **last supported historical progress**, not an estimate of current habit status. A previous policy discarded all diary ratings older than 90 days; if the person stopped reporting, the visual percentage could fall merely because data aged out. That implicitly encoded "missingness = low automaticity" and is incompatible with the uncertainty cautions in the HABIRUPT 2026 real-data audit (see `DATASETS_AND_VALIDATION.md` §13).

**Corrected implementation:** include up to 12 most recent distinct-day valid ratings from a bounded historical read, even if older than 90 days. Use _relative_ ages from the most recent rating for weighting:
\[
w*i=2^{-(t*{latest}-t_i)/(35\text{ days})}.
\]
If no new rating is added, then \(w_i\) and the resulting weighted automaticity index stay constant when wall-clock time advances. The repetition count is also unchanged unless a new true completion is logged. Progress thus remains unchanged in the absence of new evidence; a newly submitted difficulty rating can still lower the score. The evidence-count cap and distinction between self-report and AI-only annotation remain in force.

**Freshness:** separately set `evidenceStale=true` when the latest valid rating is more than 45 days old, return `lastRatingAt` for transparency, and render "historic evidence needs updating" instead of implying a current 90%-formed habit. An existing opt-out for reminders still suppresses prompts. The **45-day value is an arbitrary transparent product policy**, not a valid expiration or diagnostic threshold. A person can report more often or disable review.

**Implementation:** `packages/core/src/habit-progress.ts`, owner-scoped limited historical reads in the API and due-review selector, unit test comparing progress at +150 days with no added rating, real PostgreSQL test comparing a private note at 190 days, and updated Web / WeChat UI.

The remaining scientific challenge is to validate reliability of 0–4 single-item initiation ratings against a suitable independent habit scale, with adequate sensitivity to genuine habit change. The corrected display does **not** validate the progress score, nor can it establish that a user maintained a habit during the silent interval.

## Measurement Evidence Engine v1 (2026-11-18)

Based on the November 2026 deep research findings and the AERA/APA/NCME testing standards, StepMark now enforces separate pipelines for:

- `E0`: observed task performance — attempted, correct, timestamps and evidence fingerprint. Public demo questions and practice are **never** converted into latent ability or population percentiles.
- `E1–E4`: proposed future content, reliability, validity and invariance review gates. These require real _independent_ evidence; they are not assigned by AI confidence.
- `E5`: longitudinal change only with independently supported scale linking, real practice-effect estimates, test–retest reliability, error independence and validated measurement standard errors.
- `E6`: independently replicated external validation (not yet available for StepMark's original Chinese items).

The new pure core module `packages/core/src/measurement-evidence.ts` implements (a) a **fail-closed E0 projection** for the current published A/B demo; (b) a research-only practice-adjusted reliable-change calculation:

```text
  Δadjusted = theta_followup - theta_baseline - expected_practice_effect
  SEΔ = sqrt(SEbaseline² + SEfollowup² + SEpractice² + SElinking²)
  MDC95 / familywise adjusted threshold = z(1 - 0.05/(2*m)) * SEΔ
```

Here `m` is the _predeclared_ number of 1–6 simultaneously examined domains, and Bonferroni controls the familywise error rate under the specified model. The model requires explicit evidence of reliable scale linking, time invariance, independent test–retest and practice modeling; no default practice-effect=0 substitution. **MDC is meaningful only with valid empirical SE and scale assumptions.** The 18-item and 200-person holdout and 0.80 lower reliability bound are StepMark pilot **engineering proposal thresholds**, not published universal laws or actual validation results.

### Production-facing changes

- `GET /api/v1/measurement-evidence` requires the user's authenticated principal, projects only that user's current demo form summaries, sets `Cache-Control: private, no-store`, excludes answer keys/content, and exposes `ability.theta: null`, `populationPercentile: null`, `reliableChange: null`, `mdc95: null`, with explicit `insufficient_evidence`.
- `GET /api/v1/assessment-forms` includes the same `measurementEvidence` field without changing its previous form/results shape; unfinished form correctness remains hidden. Stale/legacy task fingerprint status stays visible as metadata.
- Dashboard and assessment page now show the `E0` evidence grade and explain missing calibration and change evidence instead of inventing a 0–100 total or improvement ratio.
- PostgreSQL multiuser integration checks authentication, zero response leakage before full-form completion, mismatch/fingerprint rejection, different users' independent evidence, and that training attempts are excluded from cognitive ability. No DB schema migration, historical user score rescaling, or private research-bank publication.

External algorithm comparisons (ICAR IRT, etc.) validate implementations on _their own_ populations, **not** original StepMark content. Key sources: [AERA/APA/NCME standards](https://ncme.org/resources/books/testing-standards/), [COSMIN 2.0](https://pmc.ncbi.nlm.nih.gov/articles/PMC11541334/), [reliable change and practice effects](https://pmc.ncbi.nlm.nih.gov/articles/PMC11345114/), [device bias](https://pubmed.ncbi.nlm.nih.gov/33954913/). This document deliberately does not claim a validated cognitive test.

### EAP posterior uncertainty (2026-11-18)

`packages/core/src/adaptive.ts` now computes a discrete equal-tailed 95% model posterior interval from the same fixed quadrature weights as EAP. Unlike `theta ± 1.96*SE`, this allows asymmetric distributions near extremes. Zero responses yield `modelCredibleInterval95: null`; all such outputs are tagged `userAbilityRelease: "blocked_pending_independent_validation"`, and are not presented as validated 95%-coverage user measurements.

_Crucial distinction:_ Bayesian model posterior mass conditional on 2PL item parameters and an N(0,1) prior is not empirically demonstrated 95% interval coverage. Only independent person-level held-out validation in the target population can justify that interpretation. No StepMark original item calibration or user population norms are inferred from this change.

## 13. Evidence-first habit and ability baseline (2026-11-29, P0)

The production-facing P0 model is `habit-evidence-baseline-v1`, not a latent-state or calibrated habit score. It separates:

- initiation automaticity: direct ordinal self-report only;
- execution automaticity: a separate optional direct ordinal report;
- execution stability: confirmed completions divided by confirmed eligible opportunities, with a Wilson interval;
- context stability: descriptive consistency of repeated context tags, otherwise unknown;
- history: confirmed practice counts, shown separately from current automaticity;
- trend and lifecycle: growth, maintenance, suspected/observed decline and recovery, requiring repeated comparable evidence;
- evidence sufficiency and staleness: missing or old evidence increases uncertainty and never automatically lowers the state.

`NO_CUE` and `UNKNOWN` outcomes are excluded from the execution-failure denominator. AI interpretations remain provisional and never become direct self-ratings. The legacy `habit-progress-v3` composite remains available only as a historical UI metric.

For ability, `ability-behavior-evidence-v1` revision 2 uses the existing 0–4 behavior anchors for thinking, expression, observation and prediction. It groups independently reviewed tasks by rubric, subdimension, difficulty and assistance. Within 90 days of the latest dated evidence, groups with at least three dated tasks take priority, then the most recent group wins. The current level is the median of the last three available UTC daily medians in that comparison window. Undated tasks enter the selected group's historical median only. System-verified results take priority over user-confirmed reports for the same task. AI-assisted or delegated output has its own count. Time without new evidence can mark the display stale, but does not change the level. The API returns `theta=null`, `populationPercentile=null` and `calibrated=false`.

These baselines are deliberately simple and explainable. GRM, ordinal state-space, dynamic IRT, partial pooling and automatic parameter promotion are P1/P2 work and remain research/shadow until independent holdout validation passes.

## 14. Research-only model extensions (2026-11-29)

### 14.1 Graded Response Model

`packages/core/src/research-grm.ts` implements deterministic synthetic response generation and bounded item-wise grid fitting for:

\[
P(Y \ge k \mid h)=\operatorname{sigmoid}(a(h-b_k)).
\]

The module reports discrimination and threshold recovery error. It does not estimate joint person ability uncertainty and does not validate StepMark items.

### 14.2 Ordinal state-space and dynamic IRT

`packages/core/src/research-ordinal-state-space.ts` implements a discrete-grid forward filter with random-walk latent dynamics and ordinal observations. Missing observations leave the latent mean unchanged while variance grows with elapsed time. Dynamic IRT uses item-specific discrimination and thresholds.

The synthetic benchmark compares one-step forecasts with last-observation, median and EWMA baselines. A lower synthetic loss is not evidence of real-user validity.

### 14.3 Half-life forgetting

`packages/core/src/research-half-life.ts` implements:

\[
p=2^{-\Delta t/h}
\]

and compares it with a power-law curve and a constant baseline. The offline adapter requires a source, license and matching SHA256 before reading individual retrieval data. This model is restricted to specific knowledge or skill items; it is not a general ability-decay model.

### 14.4 Habit–ability lag association

`packages/core/src/research-habit-ability.ts` aligns earlier practice windows with later ability observations and computes within-user correlations with user-cluster bootstrap intervals. Results are labeled predictive association, never causal effect.

### 14.5 Report and admission status

The generated comparison report is `docs/validation/MODEL_COMPARISON_2026-11-29.md`. At delivery, GRM recovery and ordinal state-space are completed synthetic experiments; half-life and lag association are not run on real individual data because no licensed paired dataset was supplied. None of these modules is promoted to production scoring.
