// Render provider text as DOM nodes; raw HTML is always displayed as text.
function inline(parent, text) {
  for (const part of text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g)) {
    const tag = part.startsWith("`") && part.endsWith("`") ? "code"
      : part.startsWith("**") && part.endsWith("**") ? "strong" : null;
    if (!tag) parent.append(document.createTextNode(part));
    else { const node = document.createElement(tag); node.textContent = part.slice(tag === "code" ? 1 : 2,tag === "code" ? -1 : -2); parent.append(node); }
  }
}

export function renderChatMarkdown(parent, text) {
  const fragment = document.createDocumentFragment();
  const lines = text.replace(/\r\n/g,"\n").split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.startsWith("```")) {
      const code = [];
      while (++index < lines.length && !lines[index].startsWith("```")) code.push(lines[index]);
      const pre = document.createElement("pre"), node = document.createElement("code");
      node.textContent = code.join("\n"); pre.append(node); fragment.append(pre); continue;
    }
    if (line.includes("|") && /^\s*\|?\s*:?-{3,}/.test(lines[index+1] ?? "")) {
      const table = document.createElement("table"), head = document.createElement("thead"), body = document.createElement("tbody");
      const cells = row => row.trim().replace(/^\||\|$/g,"").split("|").map(cell=>cell.trim());
      const row = (values,tag) => {const tr=document.createElement("tr");for(const value of values){const td=document.createElement(tag);inline(td,value);tr.append(td);}return tr;};
      head.append(row(cells(line),"th"));index++;
      while (index+1<lines.length && lines[index+1].includes("|") && lines[index+1].trim()) body.append(row(cells(lines[++index]),"td"));
      table.append(head,body); const wrap=document.createElement("div");wrap.className="chat-table-scroll";wrap.append(table);fragment.append(wrap);continue;
    }
    if (!line.trim()) continue;
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
    const node = document.createElement(heading ? "h4" : "p");
    inline(node,heading ? heading[2] : bullet ? `• ${bullet[1]}` : line);fragment.append(node);
  }
  parent.replaceChildren(fragment);
}
