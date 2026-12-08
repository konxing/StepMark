import type { ReactNode } from "react";

function inline(text: string): ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/g).map((part, i) => {
    if (part.startsWith("`")) return <code key={i}>{part.slice(1, -1)}</code>;
    if (part.startsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    const link = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(part);
    return link ? <a key={i} href={link[2]} target="_blank" rel="noreferrer">{link[1]}</a> : part;
  });
}

/** Text-only Markdown rendering keeps provider HTML out of the page. */
export function ChatMarkdown({ text }: { text: string }) {
  return <div className="chat-markdown">{text.split(/(```[\s\S]*?(?:```|$))/g).map((block, index) => {
    if (block.startsWith("```")) {
      const newline = block.indexOf("\n");
      return <pre key={index}><code>{block.slice(newline < 0 ? 3 : newline + 1).replace(/```$/, "")}</code></pre>;
    }
    const lines = block.split("\n");
    const result: ReactNode[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.includes("|") && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1] ?? "")) {
        const cells = (value: string) => value.replace(/^\s*\||\|\s*$/g, "").split("|").map(value => value.trim());
        const headings = cells(line);
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length && lines[i]!.includes("|")) rows.push(cells(lines[i++]!));
        i--;
        result.push(<div className="chat-table-scroll" key={i}><table><thead><tr>{headings.map((value, k) => <th key={k}>{inline(value)}</th>)}</tr></thead>
          <tbody>{rows.map((row, j) => <tr key={j}>{row.map((value, k) => <td key={k}>{inline(value)}</td>)}</tr>)}</tbody></table></div>);
      } else if (/^#{1,3}\s/.test(line)) result.push(<h4 key={i}>{inline(line.replace(/^#+\s/, ""))}</h4>);
      else if (/^\s*[-*]\s/.test(line)) result.push(<div className="chat-list-item" key={i}>• {inline(line.replace(/^\s*[-*]\s/, ""))}</div>);
      else if (line.trim()) result.push(<p key={i}>{inline(line)}</p>);
    }
    return <div key={index}>{result}</div>;
  })}</div>;
}
