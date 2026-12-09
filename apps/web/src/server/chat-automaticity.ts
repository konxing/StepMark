import type {Prisma} from "@/generated/prisma/client";
import {currentOwnHabitInitiationStatement,groundedHabitInitiationQuote} from "./habit-annotation-grounding";

/** Ordinal chat evidence, not a calibrated scale or a direct rating. */
export type ChatInitiationRow={
  createdAt?:Date;
  note:string|null;aiQuote:string|null;aiLevel:number|null;
  initiationLevel?:number|null;aiPromptVersion?:string|null;
  event:{occurredAt:Date;opportunityKey:string}|null;
};
export const habitChatInitiationSources={OR:[
  {initiationLevel:null,aiLevel:{not:null},aiQuote:{not:null},aiPromptVersion:"conversation-intent-v1"},
  {initiationLevel:{not:null},aiPromptVersion:"literal-self-report-v1"}
]} satisfies Prisma.HabitReflectionWhereInput;

export function provisionalLegacyInitiation(row:Pick<ChatInitiationRow,"note"|"initiationLevel"|"aiPromptVersion">){
  const level=row.initiationLevel;
  return row.aiPromptVersion==="literal-self-report-v1"&&level!==null&&level!==undefined&&Number.isInteger(level)&&level>=0&&level<=4&&
    row.note&&row.note.length<600&&currentOwnHabitInitiationStatement(row.note)&&groundedHabitInitiationQuote(row.note,row.note,level)
    ?level:null;
}

export function projectLanguageCodedReflection<T extends {
  note:string|null; initiationLevel:number|null; aiPromptVersion:string|null; aiConsent?:boolean;
}>(row:T){
  if(row.aiPromptVersion!=="literal-self-report-v1")return row;
  const level=row.aiConsent===false?null:provisionalLegacyInitiation(row);
  return {...row,initiationLevel:null,aiLevel:level,aiConfidence:null,
    aiQuote:level===null?null:row.note?.slice(0,180)??null,reviewStatus:"provisional",confidence:null};
}
/**
 * Grounded, dated chat statement for one completed opportunity.
 * Rejects ungrounded quotes, vague opportunity keys and future events; the AI's
 * self-reported confidence is deliberately not treated as measurement reliability.
 */
export function groundedChatInitiation(row: ChatInitiationRow, nowMs: number) {
  const legacy=row.aiPromptVersion==="literal-self-report-v1";
  const event = row.event, level = legacy ? provisionalLegacyInitiation(row) : row.aiLevel, at = event?.occurredAt.getTime();
  const quote=legacy ? row.note : row.aiQuote;
  if (!event || at === undefined || !Number.isFinite(at) || at > nowMs + 300000 ||
    level === null || !Number.isInteger(level) || level < 0 || level > 4 ||
    !row.note || !quote || row.note.length>=600 || !currentOwnHabitInitiationStatement(row.note) ||
    !groundedHabitInitiationQuote(row.note, quote, level)) return null;
  const match = /^(?:daily|session):(\d{4}-\d{2}-\d{2})(?::(?:morning|afternoon|evening|noon|day)(?::[0-9零〇一二两三四五六七八九十百]+)?)?$/u.exec(event.opportunityKey);
  if (!match) return null;
  const day = match[1]!;
  const date = new Date(day + "T00:00:00.000Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) return null;
  return { day, atMs: at, level };
}
export function summarizeChatAutomaticity(rows:readonly ChatInitiationRow[],nowMs:number){
  const days=new Map<string,{level:number;at:number}>();
  for(const row of rows){
    const hit=groundedChatInitiation(row,nowMs);
    if(!hit)continue;
    const previous=days.get(hit.day);
    if(!previous||previous.at<hit.atMs)days.set(hit.day,{level:hit.level,at:hit.atMs});
  }
  const recent=[...days.entries()].sort(([a],[b])=>b.localeCompare(a)).slice(0,12).map(([,v])=>v);
  if(!recent.length)return null;
  const levels=recent.map(v=>v.level).sort((a,b)=>a-b);
  const latest=Math.max(...recent.map(v=>v.at));
  return {policyVersion:"chat-automaticity-v1" as const,days:recent.length,
    medianLow:levels[Math.floor((levels.length-1)/2)]!,
    medianHigh:levels[Math.floor(levels.length/2)]!,
    lastObservedAt:new Date(latest).toISOString(),stale:nowMs-latest>45*86400000};
}

/** Call only after checking the habit belongs to the authenticated user.
 * No model requests, no mutation, no unlinked reflections or non-completed events. */
export async function readChatAutomaticity(db:Pick<Prisma.TransactionClient,"habitReflection">,habitId:string,nowMs:number){
  const rows=await db.habitReflection.findMany({
    where:{habitId,...habitChatInitiationSources,aiStatus:"COMPLETED",aiConsent:true,
      event:{eligible:true,completed:true}},
    orderBy:[{event:{occurredAt:"desc"}},{id:"desc"}],take:48,
    select:{note:true,aiQuote:true,aiLevel:true,initiationLevel:true,aiPromptVersion:true,event:{select:{occurredAt:true,opportunityKey:true}}}
  });
  return summarizeChatAutomaticity(rows,nowMs);
}
