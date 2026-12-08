// Keep incomplete UTF-8 characters between network chunks, including emoji.
function createUtf8Decoder() {
  let pending = [];
  return {
    decode(value) {
      const bytes = pending.concat(Array.from(new Uint8Array(value)));
      pending = [];
      let text = "";
      for (let index = 0; index < bytes.length;) {
        const first = bytes[index];
        const width = first < 0x80 ? 1 : first >= 0xc2 && first <= 0xdf ? 2 :
          first >= 0xe0 && first <= 0xef ? 3 : first >= 0xf0 && first <= 0xf4 ? 4 : 0;
        if (!width) { text += "\ufffd"; index += 1; continue; }
        if (index + width > bytes.length) { pending = bytes.slice(index); break; }
        let code = first & (width === 1 ? 0x7f : (1 << (7 - width)) - 1);
        let valid = true;
        for (let part = 1; part < width; part += 1) {
          const next = bytes[index + part];
          if ((next & 0xc0) !== 0x80) { valid = false; break; }
          code = (code << 6) | (next & 0x3f);
        }
        if (!valid) { text += "\ufffd"; index += 1; continue; }
        text += code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "\ufffd" : String.fromCodePoint(code);
        index += width;
      }
      return text;
    }
  };
}

function createAssistantStream(onEvent) {
  const decoder = createUtf8Decoder();
  let buffer = "";
  let result;
  let error;
  return {
    push(value) {
      buffer += typeof value === "string" ? value : decoder.decode(value);
      let boundary;
      while ((boundary = /\r?\n\r?\n/u.exec(buffer))) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const lines = frame.split(/\r?\n/u);
        const event = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
        const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const payload = JSON.parse(data);
        if (event === "complete") result = payload;
        else if (event === "error") error = Object.assign(new Error("AI 回复中断，可以查看原请求。"), { code: payload.code });
        else if (event === "delta" && typeof payload.text === "string") onEvent({ kind: "delta", text: payload.text });
      }
    },
    finish() {
      if (error) throw error;
      if (!result && buffer.trim().startsWith("{")) result = JSON.parse(buffer);
      if (!result) throw new Error("AI 回复未完成，可以查看原请求。");
      return result;
    }
  };
}

module.exports = { createUtf8Decoder, createAssistantStream };
