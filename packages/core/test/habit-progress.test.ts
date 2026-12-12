import {test} from "node:test";
import assert from "node:assert/strict";
import {calculateHabitProgress,initiationForecastHistory,recentHabitOpportunities,type InitiationEvidence} from "../src/index.ts";
const DAY=86400000,now=1800000000000;
const base=(n:number,observations:InitiationEvidence[]=[])=>
  calculateHabitProgress({completedRepetitions:n,eligibleOpportunities:n,completedOpportunities:n,observations,
    nowMs:now,lastCompletedAtMs:now-1*DAY,seed:"fixed-user"});
const evidence=(daysAgo:number,level:0|1|2|3|4)=>({atMs:now-daysAgo*DAY,level,source:"self_report" as const,confidence:1});
test("the unrounded initiation forecast stays on its observed rating for constant histories", () => {
  for (const level of [4, 3, 2, 1, 0] as const) {
    for (const gap of [6, 1, 2, 7] as const) {
      const rows = Array.from({ length: 12 }, (_, i) => {
        const report = evidence(i * gap, level);
        return { ...report, recordedAtMs: report.atMs };
      });
      const { current, series } = initiationForecastHistory(rows, now + 1);
      assert.equal(current, series[0]!.value);
    }
  }
});
test("20 repetitions plus a mild hesitation produces a visual progress indicator, not a norm",()=>{
  const x=base(20,[evidence(1,2)]);
  assert.ok(x.progress>=29 && x.progress<=36);
  assert.equal(x.evidenceLevel,"limited");
  assert.equal(x.stage,"developing");
});
test("90 repetitions and spaced natural starts can reach maintaining status",()=>{
  const x=base(90,[evidence(1,4),evidence(13,4),evidence(25,4)]);
  assert.ok(x.progress>=88 && x.progress<=96);
  assert.equal(x.stage,"maintaining");
  assert.equal(x.evidenceLevel,"repeated");
  assert.ok(x.nextReviewAt);
});
test("consistent daily ratings reach the same stability level as spaced ratings", () => {
  const daily = base(100, Array.from({ length: 30 }, (_, day) => evidence(day, 4)));
  const spaced = base(100, Array.from({ length: 15 }, (_, index) => evidence(index * 2, 4)));
  for (const result of [daily, spaced]) {
    assert.equal(result.evidenceCount, 12);
    assert.ok(result.evidenceSpanDays >= 14);
    assert.ok(result.progress > 85);
    assert.equal(result.evidenceLevel, "repeated");
    assert.equal(result.stage, "maintaining");
  }
  assert.equal(daily.progress, spaced.progress);
});
test("an isolated backfilled rating cannot make the recent streak look stable", () => {
  const recent = Array.from({ length: 12 }, (_, day) => evidence(day, 4));
  const before = base(100, recent);
  for (const level of [0, 4] as const) {
    const after = base(100, [...recent, evidence(60, level)]);
    assert.equal(after.progress, before.progress);
    assert.equal(after.automaticitySignal, 100);
    assert.equal(after.evidenceCount, 12);
    assert.equal(after.evidenceSpanDays, 11);
    assert.equal(after.stage, "developing");
  }
  assert.equal(before.progress, 85);
  const supported = base(100, [...recent, evidence(14, 4)]);
  assert.equal(supported.evidenceSpanDays, 14);
  assert.equal(supported.stage, "maintaining");
});

test("a distant evidence cluster cannot supply the latest cluster's missing third observation", () => {
  const result = base(100, [evidence(0, 4), evidence(14, 4), evidence(45, 4), evidence(59, 4)]);
  assert.equal(result.evidenceCount, 4);
  assert.equal(result.evidenceSpanDays, 14);
  assert.equal(result.evidenceLevel, "moderate");
  assert.equal(result.stage, "developing");
  assert.equal(base(100, [evidence(0, 4), evidence(30, 4)]).stage, "developing");
});

test("following the suggested maintenance review interval preserves sustained evidence", () => {
  for (const [seed, interval] of [["d", 26], ["e", 27], ["a", 28], ["b", 29], ["c", 30]] as const) {
    const observations = [evidence(0, 4), evidence(7, 4), evidence(14, 4)];
    const input = { completedRepetitions: 100, eligibleOpportunities: 100, completedOpportunities: 100,
      observations, nowMs: now, lastCompletedAtMs: now, seed };
    const before = calculateHabitProgress(input);
    assert.equal(before.stage, "maintaining");
    const reviewAt = Date.parse(before.nextReviewAt!);
    assert.equal((reviewAt - now) / DAY, interval);
    const after = calculateHabitProgress({ ...input, nowMs: reviewAt,
      observations: [{ ...evidence(0, 4), atMs: reviewAt }, ...observations] });
    assert.equal(after.automaticitySignal, before.automaticitySignal);
    assert.equal(after.progress, before.progress);
    assert.equal(after.stage, "maintaining");
  }

  // New York's spring clock change moves a 23:30 review to 00:30 the next local date.
  const localRating = (timestamp: string, localDate: string): InitiationEvidence => ({
    ...evidence(0, 4), atMs: Date.parse(timestamp), localDate
  });
  const observations = [
    localRating("2026-03-02T04:30:00Z", "2026-03-01"),
    localRating("2026-02-23T04:30:00Z", "2026-02-22"),
    localRating("2026-02-16T04:30:00Z", "2026-02-15")
  ];
  const input = { completedRepetitions: 100, eligibleOpportunities: 100, completedOpportunities: 100,
    observations, nowMs: observations[0]!.atMs, seed: "c" };
  const before = calculateHabitProgress(input);
  assert.equal(before.stage, "maintaining");
  assert.equal(before.nextReviewAt, "2026-04-01T04:30:00.000Z");
  const reviewAt = Date.parse(before.nextReviewAt!);
  assert.equal(reviewAt - input.nowMs, 30 * DAY);
  // The date-only prompt also allows 10:00 and 23:59 on the suggested New York day.
  for (const timestamp of [before.nextReviewAt!, "2026-04-01T14:00:00Z", "2026-04-02T03:59:00Z"]) {
    const after = calculateHabitProgress({ ...input, nowMs: Date.parse(timestamp),
      observations: [localRating(timestamp, "2026-04-01"), ...observations] });
    assert.equal(after.automaticitySignal, before.automaticitySignal);
    assert.equal(after.progress, before.progress);
    assert.equal(after.stage, "maintaining");
  }
  const pastDate = localRating("2026-04-02T04:30:00Z", "2026-04-02");
  assert.equal(pastDate.atMs - input.nowMs, 31 * DAY);
  assert.equal(calculateHabitProgress({ ...input, nowMs: pastDate.atMs,
    observations: [pastDate, ...observations] }).stage, "developing");
});

test("many repetitions with no introspective data must not imply habit formation",()=>{
  const x=base(1000);
  assert.ok(x.progress<=45);
  assert.equal(x.automaticitySignal,null);
  assert.equal(x.stage,"collecting_evidence");
});
test("execution rate describes recorded opportunities separately from automaticity",()=>{
  const x=calculateHabitProgress({completedRepetitions:3,completedOpportunities:3,eligibleOpportunities:8,
    nowMs:now,observations:[{atMs:now,level:4,source:"ai_interpretation",confidence:1}]});
  assert.equal(x.completedRepetitions,3);
  assert.equal(x.eligibleOpportunities,8);
  assert.equal(x.observedCompletionRate,3/8);
  assert.equal(x.automaticitySignal,null);
  assert.equal(base(0).observedCompletionRate,null);
});
test("a single strong note is not enough to certify a mature habit",()=>{
  const x=base(90,[evidence(1,4)]);
  assert.ok(x.progress<=65);
});
test("a new hesitation can move progress down; later review comes due",()=>{
  const strong=[evidence(2,4),evidence(14,4),evidence(28,4)];
  const before=base(90,strong);
  const after=base(91,[evidence(0,1),...strong]);
  assert.ok(after.progress<before.progress);
  const due=base(90,[evidence(45,4),evidence(58,4),evidence(75,4)]);
  assert.equal(due.reviewDue,true);
  assert.equal(due.stage,"review_due");
});
test("same-day repeated notes do not inflate subjective evidence count",()=>{
  const x=base(40,[evidence(1,4),evidence(1,4),evidence(2,4)]);
  assert.equal(x.evidenceCount,2);
  assert.ok(x.progress<=80);
});
test("same-time conflicts cannot choose a score by input order or fall back to AI", () => {
  const low = evidence(1, 0), high = evidence(1, 4), earlier = evidence(2, 3);
  const inferred = { ...high, source: "chat_coded" as const, atMs: high.atMs + 1 };
  const later = { ...high, atMs: high.atMs + 2 };
  for (const readings of [[low, high], [high, low, high]]) {
    assert.deepEqual(base(90, readings), base(90));
    assert.deepEqual(base(90, [earlier, inferred, ...readings]), base(90, [earlier]));
    assert.deepEqual(base(90, [...readings, inferred, later]), base(90, [later]));
    assert.deepEqual(base(90, [later, ...readings]), base(90, [later]));
  }
});
test("linked ratings are grouped by the recorded local date across UTC midnight",()=>{
  const reading=(time:string,localDate:string,level:0|4):InitiationEvidence=>({
    atMs:Date.parse(time),localDate,level,source:"self_report",confidence:1
  });
  const first=reading("2026-11-22T01:00:00Z","2026-11-22",4);
  const second=reading("2026-11-22T23:00:00Z","2026-11-23",0);
  const laterSameDay=reading("2026-11-23T01:00:00Z","2026-11-23",4);
  assert.equal(base(3,[first,second]).evidenceCount,2);
  const repeated=base(3,[first,second,laterSameDay]);
  assert.equal(repeated.evidenceCount,2);
  assert.equal(repeated.automaticitySignal,100);
  assert.throws(()=>base(3,[{...first,localDate:"2026-11-31"}]),/invalid local evidence date/);
});
test("missing opportunity, false count and invalid AI confidence are guarded",()=>{
  assert.throws(()=>calculateHabitProgress({completedRepetitions:2,completedOpportunities:3,eligibleOpportunities:3,nowMs:now,observations:[]}));
  const x=calculateHabitProgress({completedRepetitions:10,eligibleOpportunities:10,completedOpportunities:10,
    nowMs:now,observations:[{atMs:now-2*DAY,level:4,source:"ai_interpretation",confidence:.4}]});
  assert.equal(x.automaticitySignal,null);
});
test("review opt-out hides deadlines",()=>{
  const a=calculateHabitProgress({completedRepetitions:90,completedOpportunities:90,eligibleOpportunities:90,
    nowMs:now,observations:[evidence(1,4),evidence(13,4),evidence(25,4)],reviewEnabled:false});
  assert.equal(a.nextReviewAt,null);
  assert.equal(a.reviewDue,false);
});

test("a sudden initiation difficulty schedules earlier review without erasing execution",()=>{
  const prior=base(95,[evidence(1,4),evidence(12,4),evidence(25,4)]);
  const change=base(96,[evidence(0,1),evidence(12,4),evidence(25,4)]);
  assert.equal(prior.reviewReason,"maintenance");
  assert.equal(change.reviewReason,"recent_difficulty");
  assert.ok(new Date(change.nextReviewAt!).getTime()-now<=7*DAY);
  assert.ok(change.progress>0 && change.completedRepetitions===96);
});

test("a slow start requires three low rating days unless the last drop is at least two levels", () => {
  for (const level of [0, 1, 2] as const) {
    const sameDay = evidence(0, level);
    const two = base(90, [sameDay, sameDay, evidence(1, level)]);
    assert.equal(two.evidenceCount, 2);
    assert.equal(two.reviewReason, "routine_check");
    assert.equal(Date.parse(two.nextReviewAt!), now + 14 * DAY);
    const three = base(90, [sameDay, evidence(1, level), evidence(2, level)]);
    assert.equal(three.reviewReason, "recent_difficulty");
    assert.equal(Date.parse(three.nextReviewAt!), now + 6 * DAY);
  }
  assert.equal(base(90, [evidence(0, 0), evidence(1, 2)]).reviewReason, "recent_difficulty");
  assert.equal(base(90, [evidence(0, 2), evidence(1, 1)]).reviewReason, "routine_check");
});

test("missing feedback alone never reduces last-evidenced visual progress",()=>{
  const shared=[evidence(1,4),evidence(13,4),evidence(25,4)];
  const start=base(90,shared);
  const future=calculateHabitProgress({
    completedRepetitions:90,eligibleOpportunities:90,completedOpportunities:90,
    nowMs:now+150*DAY,observations:shared,lastCompletedAtMs:now-1*DAY,
    seed:"fixed-user"
  });
  assert.equal(future.progress,start.progress);
  assert.equal(future.automaticitySignal,start.automaticitySignal);
  assert.equal(future.evidenceCount,start.evidenceCount);
  assert.equal(future.evidenceStale,true);
  assert.equal(future.reviewDue,true);
  assert.equal(future.stage,"review_due");
  const optedOut=calculateHabitProgress({
    completedRepetitions:90,eligibleOpportunities:90,completedOpportunities:90,
    nowMs:now+150*DAY,observations:shared,lastCompletedAtMs:now-1*DAY,
    reviewEnabled:false,seed:"fixed-user"
  });
  assert.equal(optedOut.progress,start.progress);
  assert.equal(optedOut.reviewDue,false);
  assert.equal(optedOut.stage,"needs_fresh_evidence");
});

test("high-confidence AI diary labels never modify growth or review timing",()=>{
  const person=[evidence(2,2),evidence(16,4),evidence(30,4)];
  const data={completedRepetitions:90,completedOpportunities:90,eligibleOpportunities:90,
    nowMs:now,lastCompletedAtMs:now-2*DAY,seed:"fixed-user"};
  const direct=calculateHabitProgress({...data,observations:person});
  const extra=calculateHabitProgress({...data,observations:[
    {atMs:now-DAY/2,level:4,source:"ai_interpretation" as const,confidence:1},
    {atMs:now-DAY,level:0,source:"ai_interpretation" as const,confidence:.99},...person]});
  assert.equal(extra.policyVersion,"habit-progress-v6");
  assert.equal(extra.aiAnnotationCount,2);
  assert.equal(extra.evidenceCount,3);
  assert.equal(extra.progress,direct.progress);
  assert.equal(extra.automaticitySignal,direct.automaticitySignal);
  assert.equal(extra.reviewReason,direct.reviewReason);
  assert.equal(extra.nextReviewAt,direct.nextReviewAt);
  const aiOnly=calculateHabitProgress({...data,observations:[
    {atMs:now,level:4,source:"ai_interpretation",confidence:1}]});
  assert.equal(aiOnly.evidenceCount,0);
  assert.equal(aiOnly.aiAnnotationCount,1);
  assert.equal(aiOnly.automaticitySignal,null);
  assert.ok(aiOnly.progress<=45);
  assert.equal(aiOnly.reviewReason,"low_evidence");
});

test("recent outcomes retain only time groups with a unique possible count at the cutoff", () => {
  for (let newer = 0; newer <= 12; newer++) {
    const slots = 12 - newer;
    const head = newer ? [{ eligible: newer, completed: newer }] : [];
    for (let size = 1; size <= 14; size++) {
      for (let done = 0; done <= size; done++) {
        const take = Math.min(size, slots);
        const fewest = Math.max(0, take - (size - done));
        const most = Math.min(done, take);
        const actual = recentHabitOpportunities([...head, { eligible: size, completed: done }]);
        assert.deepEqual(actual, fewest === most
          ? { eligible: newer + take, completed: newer + most }
          : { eligible: newer, completed: newer });
      }
    }
  }
  assert.deepEqual(recentHabitOpportunities([]), { eligible: 0, completed: 0 });
  assert.throws(() => recentHabitOpportunities(new Array(2)), RangeError);
  for (const [eligible, completed] of [[0, 0], [1, -1], [1, 2], [2, 0.5], [Infinity, 0]] as const) {
    assert.throws(() => recentHabitOpportunities([{ eligible: 13, completed: 1 }, { eligible, completed }]), RangeError);
  }
});

test("repeated observed misses cap apparent stability while one miss and unrecorded time leave it alone",()=>{
  const input={completedRepetitions:90,completedOpportunities:90,eligibleOpportunities:100,nowMs:now,
    observations:[evidence(1,4),evidence(13,4),evidence(25,4)]};
  const normal=calculateHabitProgress({...input,recentOpportunities:{eligible:12,completed:12}});
  const once=calculateHabitProgress({...input,recentOpportunities:{eligible:12,completed:11}});
  const missed=calculateHabitProgress({...input,recentOpportunities:{eligible:12,completed:4}});
  assert.equal(normal.stage,"maintaining");
  assert.equal(once.progress,normal.progress);
  assert.equal(missed.progress,79.9);
  assert.equal(missed.reviewReason,"recent_misses");
  assert.equal(missed.automaticitySignal,normal.automaticitySignal);
  assert.equal(calculateHabitProgress({...input,nowMs:now+90*DAY,
    recentOpportunities:{eligible:12,completed:4}}).progress,missed.progress);
  assert.throws(()=>calculateHabitProgress({...input,recentOpportunities:{eligible:13,completed:12}}));
});

test("grounded conversation adds reduced-weight evidence across days without becoming direct ratings",()=>{
  const chat=(day:number):InitiationEvidence=>({...evidence(day,4),source:"chat_coded",confidence:0.5});
  const single=base(90,[chat(1)]);
  assert.equal(single.directRatingDays,0);
  assert.equal(single.inferredDays,1);
  assert.ok(single.progress<=55);
  assert.equal(single.stage,"developing");
  const repeated=base(60,Array.from({length:30},(_,day)=>chat(day)));
  assert.equal(repeated.evidenceBasis,"conversation");
  assert.equal(repeated.directRatingDays,0);
  assert.equal(repeated.inferredDays,12);
  assert.equal(repeated.stage,"maintaining");
  assert.ok(repeated.progress>80);
  const sameDay=base(90,Array.from({length:30},()=>chat(1)));
  assert.equal(sameDay.inferredDays,1);
  assert.ok(sameDay.progress<=55);
});

test("a direct rating wins over the same day's inference and model confidence never sets its weight",()=>{
  const direct={...evidence(1,1),localDate:"2026-12-01"};
  const chat:InitiationEvidence={...direct,atMs:direct.atMs+1000,level:4,source:"chat_coded",confidence:1};
  const mixed=base(90,[chat,direct]);
  assert.equal(mixed.directRatingDays,1);
  assert.equal(mixed.inferredDays,0);
  assert.equal(mixed.progress,base(90,[direct]).progress);
  assert.equal(base(90,[chat]).progress,base(90,[{...chat,confidence:0.01}]).progress);
});
