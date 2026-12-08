// Build only known rich-text nodes. Provider HTML stays literal text.
const textNode = text => ({ type: "text", text });
const node = (name, children, style = "") => ({ name, attrs: style ? { style } : {}, children });

function inline(text) {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/gu).filter(Boolean).map(part => {
    if (part.startsWith("`") && part.endsWith("`")) return node("code", [textNode(part.slice(1, -1))], "font-family:monospace;background:rgba(128,145,135,.12);padding:1px 4px;border-radius:4px;");
    if (part.startsWith("**") && part.endsWith("**")) return node("strong", [textNode(part.slice(2, -2))]);
    return textNode(part);
  });
}

function markdownBlocks(text) {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const blocks = [];
  const append = (nodes, scroll = false, kind = "text") => blocks.push({ id: `block-${blocks.length}`, nodes, scroll, kind });
  const cells = row => row.trim().replace(/^\||\|$/gu, "").split("|").map(cell => cell.trim());
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*```/u.test(line)) {
      const code = [];
      while (++index < lines.length && !/^\s*```/u.test(lines[index])) code.push(lines[index]);
      append([node("pre", [node("code", [textNode(code.join("\n"))])], "margin:0;white-space:pre;font-family:monospace;font-size:13px;line-height:1.7;")], true, "code");
      continue;
    }
    if (line.includes("|") && /^\s*\|?\s*:?-{3,}/u.test(lines[index + 1] || "")) {
      const headings = cells(line);
      const row = (values, tag) => node("tr", values.map(value => node(tag, inline(value), "border:1px solid rgba(128,145,135,.3);padding:8px 10px;text-align:left;vertical-align:top;white-space:normal;word-break:break-word;")));
      const body = [];
      index += 1;
      while (index + 1 < lines.length && lines[index + 1].includes("|") && lines[index + 1].trim()) body.push(row(cells(lines[++index]), "td"));
      append([node("table", [node("thead", [row(headings, "th")]), node("tbody", body)], `border-collapse:collapse;table-layout:fixed;min-width:${Math.max(320, headings.length * 128)}px;font-size:14px;line-height:1.7;`)], true, "table");
      continue;
    }
    if (!line.trim()) continue;
    const heading = /^(#{1,3})\s+(.+)$/u.exec(line);
    if (heading) {
      append([node(`h${heading[1].length}`, inline(heading[2]), `margin:14px 0 8px;font-size:${22 - heading[1].length * 2}px;font-weight:600;line-height:1.5;`)]);
      continue;
    }
    const list = /^\s*(?:(\d+)[.)]|[-*])\s+(.+)$/u.exec(line);
    if (list) {
      const ordered = Boolean(list[1]);
      const items = [node("li", inline(list[2]), "margin-bottom:5px;")];
      while (index + 1 < lines.length) {
        const next = /^\s*(?:(\d+)[.)]|[-*])\s+(.+)$/u.exec(lines[index + 1]);
        if (!next || Boolean(next[1]) !== ordered) break;
        items.push(node("li", inline(next[2]), "margin-bottom:5px;"));
        index += 1;
      }
      append([node(ordered ? "ol" : "ul", items, "margin:4px 0 12px;padding-left:24px;line-height:1.8;")]);
      continue;
    }
    append([node("p", inline(line), "margin:0 0 10px;line-height:1.8;overflow-wrap:anywhere;")]);
  }
  return blocks;
}

module.exports = { markdownBlocks };
