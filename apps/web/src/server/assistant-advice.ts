// Only the application can issue a receipt. Inspect complete clauses so that
// provider chunk boundaries cannot split a Chinese confirmation into two deltas.
const writeClaim = /(?:已(?:经)?|帮你|为你)(?:帮你|为你|替你)?(?:记下|记好|记录(?:好|了)?|保存|更正|创建|建立|更新|归档|取消)|(?:已经|已)把.{1,30}(?:记入|记到|保存|更新)|(?:也|都)(?:已经|已|一并)(?:记录|记下|保存|更新)|(?:记好|记下|记录好|保存好|更正好)了|(?:记录|保存|更正)成功/u;
const checkInClaim = /已(?:经)?(?:帮你|为你|替你)?(?:完成)?打卡|(?:帮你|为你|替你)(?:完成)?打卡了|(?:^|[，,：:])打卡成功(?:了)?(?:[，,。！!]|$)/u;
const objectFirstClaim = /(?:已(?:经)?|帮你|为你|替你)把[^，,；;]{1,30}记录(?:下来|好)?了/u;
const goalWriteClaim = /(?:已(?:经)?(?:为你|帮你|替你)?(?:添加|加入|新增|建好|加到|改为|改成|调整为)|(?:目标|进度)(?:创建|添加|调整|更新)成功(?:[，,。！!]|$)|(?:我|帮你|为你|替你)把.{1,180}(?:加入了|添加到|加到了).{0,8}目标)/u;

export function conversationAdvice(emit: (text: string) => void) {
  let output = "";
  let pending = "";
  function publish(text: string) {
    const normalized = text.replace(/[\s*_`]/gu, "");
    if (!text || writeClaim.test(normalized) || checkInClaim.test(normalized) || objectFirstClaim.test(normalized) ||
        (/(?:目标|进度|习惯)/u.test(normalized) && goalWriteClaim.test(normalized))) return;
    output += text;
    emit(text);
  }
  return {
    write(chunk: string) {
      let start = 0;
      for (const match of chunk.matchAll(/[。！？!?\n]/gu)) {
        publish(pending + chunk.slice(start, match.index + 1));
        pending = "";
        start = match.index + 1;
      }
      pending += chunk.slice(start);
    },
    finish(fallback = "是否保存请以本轮的处理回执为准。") {
      publish(pending);
      pending = "";
      if (!output.trim()) publish(fallback);
      return output.trim();
    }
  };
}
