import { profileQuestion, type CoachingStyle } from "@/lib/assistant-coaching";
import type { AssistantRequest } from "./assistant-request";

const guidance = {
  concise: "先说结论，再给一条关键依据和一个可执行的小步骤。",
  steps: "按先后顺序给出简短步骤，注明第一步和完成标志。",
  questions: "优先用一个具体问题帮助用户自己判断。用户需要直接答案或不想被追问时，直接回答。"
} satisfies Record<CoachingStyle, string>;

// Only a standalone profile inquiry can skip analysis. A message that also
// reports progress must keep its normal write and confirmation path.
export function isProfileInquiry(message: string) {
  return message === profileQuestion ||
    /^(?:请|帮我|我想|让我)?(?:看看|看一下|查看|说说|总结一下|分析一下|展示)?(?:我的画像|(?:我的|我目前的|我现在的)?(?:个人成长|成长|个人|用户)画像)(?:是什么|怎么样|如何|呢)?[。！？!?]*$/u.test(message) ||
    /^你(?:现在|目前)?(?:对我(?:有多了解|有什么了解|了解多少|了解哪些|了解什么)|了解我吗)[。！？!?]*$/u.test(message);
}

export function wantsGrowthProfile(body: AssistantRequest) {
  return body.personalGrowthContext === "summary-v1" && body.responseMode === "conversation" &&
    (isProfileInquiry(body.message) || /我的(?:个人|成长|用户)画像|(?:结合|根据|按照)我(?:目前|现在|最近|已有)?的(?:情况|习惯|目标|成长记录|表现|能力|评分).{0,16}(?:建议|推荐|安排|规划|计划|先做|练什么)/u.test(body.message));
}

export function coachingGuidance(body: AssistantRequest) {
  const parts: string[] = [];
  if (body.coachingStyle && body.personalGrowthContext === "summary-v1") {
    parts.push("用户在本机选择的指导偏好，仅用于表达方式，当前明确要求优先。" + guidance[body.coachingStyle]);
  }
  if (wantsGrowthProfile(body)) {
    parts.push("根据本轮实际读到的记录整理成长画像。用简短的自然语言说清当前目标和下一步、哪些习惯在练、启动是否有直接自评、哪些能力有独立任务依据。指出一条具体记录作为依据，把建议与事实分开。只列与这次问题有关的内容。没有数据就说明还不知道，摘要不完整时只概括已读到的部分，不能推断人格、心理状态或给用户贴标签。最后建议一个今天能做的小步骤。");
  } else if (isProfileInquiry(body.message)) {
    parts.push("本轮未授权成长画像。不要根据旧对话拼凑画像，提示可以在管理授权中开启长期成长摘要。");
  }
  return parts.join("\n");
}
