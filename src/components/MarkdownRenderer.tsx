import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import katex from "katex";
import "katex/dist/katex.min.css";
import { Check, ChevronDown, ChevronRight, Code, Copy, FileText } from "lucide-react";

export interface TocItem {
  id: string;
  level: number;
  title: string;
  timestampRange: string | null;
  startSec: number | null;
  endSec: number | null;
  isCallout?: boolean;
}

interface MarkdownRendererProps {
  content: string;
  mode?: "rendered" | "raw";
  onModeChange?: (mode: "rendered" | "raw") => void;
  showInternalToolbar?: boolean;
}

interface FrontmatterData {
  title?: string;
  date?: string;
  duration?: string;
  type?: string;
  tags: string[];
}

interface TranscriptLineData {
  timestamp: string;
  speaker: string;
  text: string;
}

type BlockNode =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: "hr" }
  | { kind: "code"; lang: string; code: string }
  | { kind: "math_block"; latex: string }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | {
      kind: "callout";
      calloutType: string;
      title: string;
      defaultOpen: boolean;
      children: BlockNode[];
    }
  | { kind: "blockquote"; lines: string[] }
  | { kind: "task_list"; items: { id: string; checked: boolean; text: string }[] }
  | { kind: "transcript_list"; items: TranscriptLineData[] }
  | { kind: "unordered_list"; items: string[] }
  | { kind: "ordered_list"; items: string[] }
  | { kind: "paragraph"; lines: string[] };

const CATEGORY_LABELS: Record<string, string> = {
  meeting: "Họp kỹ thuật",
  lecture: "Bài giảng",
  interview: "Phỏng vấn",
};

const TIMESTAMP_SECTION_RE =
  /^\[(\d{1,2}:\d{2}(?::\d{2})?\s*[-–—]\s*\d{1,2}:\d{2}(?::\d{2})?)\]\s+(.+)$/;

const SINGLE_TIMESTAMP_RE =
  /^\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s+(.+)$/;

function parseTimeToSecs(raw: string): number | null {
  const parts = raw.trim().split(":").map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => Number.isNaN(n))) {
    return null;
  }
  if (parts.length === 2) {
    return (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
  }
  if (parts.length === 3) {
    return (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
  }
  return null;
}

function parseHeadingTimestamp(text: string): {
  title: string;
  timestampRange: string | null;
  startSec: number | null;
  endSec: number | null;
} {
  const rangeMatch = text.trim().match(TIMESTAMP_SECTION_RE);
  if (rangeMatch) {
    const rawRange = (rangeMatch[1] ?? "").replace(/\s*[-–—]\s*/, " – ");
    const bounds = (rangeMatch[1] ?? "").split(/\s*[-–—]\s*/);
    return {
      title: (rangeMatch[2] ?? text).trim(),
      timestampRange: rawRange,
      startSec: bounds[0] ? parseTimeToSecs(bounds[0]) : null,
      endSec: bounds[1] ? parseTimeToSecs(bounds[1]) : null,
    };
  }
  const singleMatch = text.trim().match(SINGLE_TIMESTAMP_RE);
  if (singleMatch) {
    const ts = (singleMatch[1] ?? "").trim();
    return {
      title: (singleMatch[2] ?? text).trim(),
      timestampRange: ts,
      startSec: parseTimeToSecs(ts),
      endSec: null,
    };
  }
  return {
    title: text.trim(),
    timestampRange: null,
    startSec: null,
    endSec: null,
  };
}

function makeTocId(index: number): string {
  return `doc-sec-${index}`;
}

/**
 * Extracts Table of Contents & Timeline entries from raw Markdown using the
 * exact same parser and sequential ID assignment as `<MarkdownRenderer />`.
 */
export function extractTocItems(markdown: string): TocItem[] {
  if (!markdown || !markdown.trim()) {
    return [];
  }
  try {
    const parsed = parseFrontmatter(markdown);
    const blocks = parseBlocks(parsed.body);
    const items: TocItem[] = [];
    let counter = 0;

    const walk = (nodes: BlockNode[]) => {
      for (const node of nodes) {
        if (node.kind === "heading") {
          const id = makeTocId(counter);
          counter += 1;
          // Skip H1 document title (already shown in SessionView header).
          if (node.level >= 2 && node.level <= 4) {
            const meta = parseHeadingTimestamp(node.text);
            items.push({
              id,
              level: node.level,
              title: meta.title,
              timestampRange: meta.timestampRange,
              startSec: meta.startSec,
              endSec: meta.endSec,
            });
          }
        } else if (node.kind === "callout") {
          const id = makeTocId(counter);
          counter += 1;
          items.push({
            id,
            level: 2,
            title: node.title,
            timestampRange: null,
            startSec: null,
            endSec: null,
            isCallout: true,
          });
        }
      }
    };

    walk(blocks);
    return items;
  } catch {
    return [];
  }
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Repairs common accidental JSON control characters inside LaTeX commands
 * (e.g., `\bar` decoded as `\b` + `ar`, `\text` as `\t` + `ext`, `\frac` as `\f` + `rac`).
 */
function repairLatexControlChars(input: string): string {
  return input
    .replace(/\u0008([a-zA-Z])/g, "\\b$1")
    .replace(/\u000c([a-zA-Z])/g, "\\f$1")
    .replace(
      /\t(ext|heta|au|imes|o\b|an\b|anh\b|riangle|op\b|ilde|frac|iny|extbf|extit|extrm)/g,
      "\\t$1",
    )
    .replace(/\r(ight|ho|angle|ceil|floor|m\b|ef\b|eal|oot)/g, "\\r$1");
}

function renderKatexHtml(latex: string, displayMode: boolean): string {
  let cleaned = repairLatexControlChars(latex.trim());
  // Convert non-KaTeX `\root{n}{x}` into valid `\sqrt[n]{x}` (or `\sqrt{x}` for n = 2).
  cleaned = cleaned.replace(
    /\\root\s*\{([^}]+)\}\s*\{([^}]+)\}/g,
    (_m, deg: string, body: string) =>
      deg.trim() === "2" ? `\\sqrt{${body}}` : `\\sqrt[${deg.trim()}]{${body}}`,
  );
  try {
    return katex.renderToString(cleaned, {
      displayMode,
      throwOnError: false,
      strict: "ignore",
      trust: false,
      output: "htmlAndMathml",
    });
  } catch {
    return "";
  }
}

function parseFrontmatter(markdown: string): {
  frontmatter: FrontmatterData | null;
  body: string;
} {
  // Repair broken LaTeX control chars (\r + oot/ight/..., \t + ext/..., \b, \f)
  // BEFORE normalizing any remaining bare CR (\r) to LF so formulas stay intact
  // and no bare \r can ever reach line-matching regexes (where `.` stops at \r).
  const normalized = repairLatexControlChars(markdown.replace(/\r\n/g, "\n")).replace(
    /\r/g,
    " ",
  );
  if (!normalized.startsWith("---\n")) {
    return { frontmatter: null, body: normalized };
  }

  const closingIndex = normalized.indexOf("\n---", 4);
  if (closingIndex === -1) {
    return { frontmatter: null, body: normalized };
  }

  const rawHeader = normalized.slice(4, closingIndex);
  const restStart = closingIndex + 4;
  const body = normalized.slice(restStart).replace(/^\n+/, "");

  const data: FrontmatterData = { tags: [] };
  const lines = rawHeader.split("\n");
  for (const line of lines) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) {
      continue;
    }
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();
    if (!value) {
      continue;
    }
    if (key === "title") {
      data.title = stripQuotes(value);
    } else if (key === "date") {
      data.date = stripQuotes(value);
    } else if (key === "duration") {
      data.duration = stripQuotes(value);
    } else if (key === "type" || key === "category") {
      data.type = stripQuotes(value);
    } else if (key === "tags") {
      const inner = value.replace(/^\[/, "").replace(/\]$/, "");
      data.tags = inner
        .split(",")
        .map((t) => stripQuotes(t))
        .filter((t) => t.length > 0);
    }
  }

  const hasAnyField = Boolean(
    data.title || data.date || data.duration || data.type || data.tags.length > 0,
  );
  return {
    frontmatter: hasAnyField ? data : null,
    body,
  };
}

function parseTranscriptLine(line: string): TranscriptLineData | null {
  const stripped = line.replace(/^\s*[-*•]\s+/, "").trim();

  // Matches: **[00:05] Bạn:** text   OR   **[01:02:05] Người khác:** text
  const primary = stripped.match(
    /^\*\*\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s+([^:*]+?):?\*\*:?\s*([\s\S]*)$/,
  );
  if (primary) {
    return {
      timestamp: primary[1] ?? "",
      speaker: (primary[2] ?? "").trim(),
      text: (primary[3] ?? "").trim(),
    };
  }

  // Fallback: [00:05] **Bạn:** text
  const secondary = stripped.match(
    /^\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s+\*\*([^:*]+?):?\*\*:?\s*([\s\S]*)$/,
  );
  if (secondary) {
    return {
      timestamp: secondary[1] ?? "",
      speaker: (secondary[2] ?? "").trim(),
      text: (secondary[3] ?? "").trim(),
    };
  }

  return null;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) {
    return false;
  }
  const cells = splitTableRow(trimmed);
  return (
    cells.length > 0 &&
    cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()))
  );
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith("|")) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed.split("|").map((c) => c.trim());
}

function parseBlocks(source: string, keyPrefix = "root", depth = 0): BlockNode[] {
  if (depth > 4) {
    return [{ kind: "paragraph", lines: [source] }];
  }
  const safeSource = repairLatexControlChars(source.replace(/\r\n/g, "\n")).replace(
    /\r/g,
    " ",
  );
  const lines = safeSource.split("\n");
  const blocks: BlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const startI = i;
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      blocks.push({ kind: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    // Display Math Block: $$ ... $$ (single-line or multi-line)
    if (trimmed.startsWith("$$")) {
      const closingPos = trimmed.indexOf("$$", 2);
      if (trimmed.length > 4 && closingPos === trimmed.length - 2) {
        blocks.push({
          kind: "math_block",
          latex: trimmed.slice(2, -2).trim(),
        });
        i += 1;
        continue;
      }
      if (closingPos === -1) {
        const mathLines: string[] = [];
        const firstRest = trimmed.slice(2).trim();
        if (firstRest.length > 0) {
          mathLines.push(firstRest);
        }
        i += 1;
        while (i < lines.length) {
          const cur = (lines[i] ?? "").trim();
          if (cur.endsWith("$$")) {
            const beforeEnd = cur.slice(0, -2).trim();
            if (beforeEnd.length > 0) {
              mathLines.push(beforeEnd);
            }
            i += 1;
            break;
          }
          mathLines.push(lines[i] ?? "");
          i += 1;
        }
        blocks.push({ kind: "math_block", latex: mathLines.join("\n").trim() });
        continue;
      }
    }

    // Display Math Block: \[ ... \] (single-line or multi-line)
    if (trimmed.startsWith("\\[")) {
      const closingPos = trimmed.indexOf("\\]", 2);
      if (trimmed.length > 4 && closingPos === trimmed.length - 2) {
        blocks.push({
          kind: "math_block",
          latex: trimmed.slice(2, -2).trim(),
        });
        i += 1;
        continue;
      }
      if (closingPos === -1) {
        const mathLines: string[] = [];
        const firstRest = trimmed.slice(2).trim();
        if (firstRest.length > 0) {
          mathLines.push(firstRest);
        }
        i += 1;
        while (i < lines.length) {
          const cur = (lines[i] ?? "").trim();
          if (cur.endsWith("\\]")) {
            const beforeEnd = cur.slice(0, -2).trim();
            if (beforeEnd.length > 0) {
              mathLines.push(beforeEnd);
            }
            i += 1;
            break;
          }
          mathLines.push(lines[i] ?? "");
          i += 1;
        }
        blocks.push({ kind: "math_block", latex: mathLines.join("\n").trim() });
        continue;
      }
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    // Headings (# to ######)
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(6, Math.max(1, (headingMatch[1] ?? "#").length)) as
        | 1
        | 2
        | 3
        | 4
        | 5
        | 6;
      blocks.push({
        kind: "heading",
        level,
        text: (headingMatch[2] ?? "").trim(),
      });
      i += 1;
      continue;
    }

    // Standalone timestamp section header: [00:01 - 00:50] Tên chủ đề
    if (TIMESTAMP_SECTION_RE.test(trimmed)) {
      blocks.push({
        kind: "heading",
        level: 3,
        text: trimmed,
      });
      i += 1;
      continue;
    }

    // Markdown Table
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1] ?? "")
    ) {
      const headers = splitTableRow(trimmed);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = (lines[i] ?? "").trim();
        if (!rowLine || !rowLine.includes("|")) {
          break;
        }
        rows.push(splitTableRow(rowLine));
        i += 1;
      }
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    // Obsidian Callout: > [!note]- Full Transcript
    const calloutMatch = trimmed.match(/^>\s*\[!([a-zA-Z0-9_-]+)\]([+-])?\s*(.*)$/);
    if (calloutMatch) {
      const calloutType = (calloutMatch[1] ?? "note").toLowerCase();
      const foldMarker = calloutMatch[2] ?? "";
      const title = (calloutMatch[3] ?? "").trim() || "Chi tiết";
      const innerLines: string[] = [];
      const startIndex = i;
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        if (/^\s*>/.test(nextLine)) {
          innerLines.push(nextLine.replace(/^\s*>\s?/, ""));
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({
        kind: "callout",
        calloutType,
        title,
        defaultOpen: foldMarker !== "-",
        children: parseBlocks(
          innerLines.join("\n"),
          `${keyPrefix}-co-${startIndex}`,
          depth + 1,
        ),
      });
      continue;
    }

    // Standard blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) {
        quoteLines.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "blockquote", lines: quoteLines });
      continue;
    }

    // Task checklist item: - [ ] or - [x]
    if (/^\s*[-*•]\s+\[[ xX]\]\s+/.test(rawLine)) {
      const items: { id: string; checked: boolean; text: string }[] = [];
      while (i < lines.length) {
        const match = (lines[i] ?? "").match(/^\s*[-*•]\s+\[([ xX])\]\s+([\s\S]*)$/);
        if (!match) {
          break;
        }
        items.push({
          id: `${keyPrefix}-task-${i}`,
          checked: (match[1] ?? " ").toLowerCase() === "x",
          text: (match[2] ?? "").trim(),
        });
        i += 1;
      }
      if (items.length > 0) {
        blocks.push({ kind: "task_list", items });
        continue;
      }
    }

    // Transcript speaker list: - **[00:05] Bạn:** ...
    if (parseTranscriptLine(rawLine) !== null) {
      const items: TranscriptLineData[] = [];
      while (i < lines.length) {
        const parsed = parseTranscriptLine(lines[i] ?? "");
        if (!parsed) {
          break;
        }
        items.push(parsed);
        i += 1;
      }
      if (items.length > 0) {
        blocks.push({ kind: "transcript_list", items });
        continue;
      }
    }

    // Unordered bullet list (-, *, •)
    if (/^\s*[-*•]\s+/.test(rawLine)) {
      const items: string[] = [];
      while (i < lines.length) {
        const line = lines[i] ?? "";
        if (
          /^\s*[-*•]\s+\[[ xX]\]\s+/.test(line) ||
          parseTranscriptLine(line) !== null
        ) {
          break;
        }
        const match = line.match(/^\s*[-*•]\s+([\s\S]*)$/);
        if (!match) {
          break;
        }
        items.push((match[1] ?? "").trim());
        i += 1;
      }
      if (items.length > 0) {
        blocks.push({ kind: "unordered_list", items });
        continue;
      }
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(rawLine)) {
      const items: string[] = [];
      while (i < lines.length) {
        const match = (lines[i] ?? "").match(/^\s*\d+\.\s+([\s\S]*)$/);
        if (!match) {
          break;
        }
        items.push((match[1] ?? "").trim());
        i += 1;
      }
      if (items.length > 0) {
        blocks.push({ kind: "ordered_list", items });
        continue;
      }
    }

    // Paragraph (preserve distinct lines cleanly instead of mashing notes together)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const candidate = lines[i] ?? "";
      const cTrim = candidate.trim();
      if (
        cTrim.length === 0 ||
        cTrim.startsWith("```") ||
        (cTrim.startsWith("$$") &&
          (cTrim.indexOf("$$", 2) === -1 ||
            (cTrim.length > 4 && cTrim.indexOf("$$", 2) === cTrim.length - 2))) ||
        (cTrim.startsWith("\\[") &&
          (cTrim.indexOf("\\]", 2) === -1 ||
            (cTrim.length > 4 && cTrim.indexOf("\\]", 2) === cTrim.length - 2))) ||
        cTrim.startsWith(">") ||
        /^#{1,6}\s+/.test(cTrim) ||
        TIMESTAMP_SECTION_RE.test(cTrim) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(cTrim) ||
        /^\s*[-*•]\s+/.test(candidate) ||
        /^\s*\d+\.\s+/.test(candidate) ||
        parseTranscriptLine(candidate) !== null ||
        (cTrim.includes("|") &&
          i + 1 < lines.length &&
          isTableSeparator(lines[i + 1] ?? ""))
      ) {
        break;
      }
      paraLines.push(cTrim);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: "paragraph", lines: paraLines });
    } else if (i <= startI) {
      i = startI + 1;
    }
  }

  return blocks;
}

function renderInlineMathNode(
  latex: string,
  displayMode: boolean,
  key: string,
): ReactNode {
  const html = renderKatexHtml(latex, displayMode);
  if (!html) {
    return (
      <code
        key={key}
        className="font-mono-data text-[12.5px] px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[var(--ink-primary)]"
      >
        {latex}
      </code>
    );
  }
  return (
    <span
      key={key}
      className={displayMode ? "block my-2 overflow-x-auto" : "katex-inline-wrap"}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function renderInline(text: string, keySeed: string, depth = 0): ReactNode[] {
  const repaired = repairLatexControlChars(text);
  // Protect the UI thread against pathological or malformed LLM dumps.
  if (depth > 6 || repaired.length > 4000) {
    return [repaired];
  }
  const nodes: ReactNode[] = [];

  // Order matters: math & code spans match BEFORE bold/italic/timestamps so `*`, `_`, `[...]`
  // inside formulas like `$z^* = a - bi$` or `$|z| = \sqrt{a^2 + b^2}$` are never corrupted.
  const tokenRegex =
    /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|(?<!\\)\$(?!\s)(?:\\.|[^$\\])+?(?<!\s)\$(?!\d)|`[^`]+`|\*\*(?!\s)(?:(?!\*\*).)+?(?<!\s)\*\*|\*[^*\s][^*]*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|\(@[^)]+\)|\[\d{1,2}:\d{2}(?::\d{2})?(?:\s*[-–—]\s*\d{1,2}:\d{2}(?::\d{2})?)?\])/g;

  let lastIndex = 0;
  let tokenIdx = 0;
  let match: RegExpExecArray | null = tokenRegex.exec(repaired);

  while (match !== null) {
    if (match.index > lastIndex) {
      nodes.push(repaired.slice(lastIndex, match.index).replace(/\\\$/g, "$"));
    }

    const token = match[0];
    const key = `${keySeed}-${tokenIdx}`;
    tokenIdx += 1;

    if (token.startsWith("$$") && token.endsWith("$$")) {
      nodes.push(renderInlineMathNode(token.slice(2, -2), true, key));
    } else if (token.startsWith("\\[") && token.endsWith("\\]")) {
      nodes.push(renderInlineMathNode(token.slice(2, -2), true, key));
    } else if (token.startsWith("\\(") && token.endsWith("\\)")) {
      nodes.push(renderInlineMathNode(token.slice(2, -2), false, key));
    } else if (token.startsWith("$") && token.endsWith("$") && token.length >= 3) {
      nodes.push(renderInlineMathNode(token.slice(1, -1), false, key));
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className="font-mono-data text-[12.5px] px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] border border-[var(--border-hairline)] text-[var(--ink-primary)]"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold text-[var(--ink-primary)]">
          {renderInline(token.slice(2, -2), `${key}-b`, depth + 1)}
        </strong>,
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(
        <em key={key} className="italic text-[var(--ink-secondary)]">
          {renderInline(token.slice(1, -1), `${key}-i`, depth + 1)}
        </em>,
      );
    } else if (token.startsWith("[") && token.includes("](")) {
      const linkMatch = token.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
      if (linkMatch) {
        nodes.push(
          <a
            key={key}
            href={linkMatch[2]}
            target="_blank"
            rel="noreferrer"
            className="text-[var(--accent-primary)] underline decoration-[var(--accent-primary-border)] hover:decoration-[var(--accent-primary)] transition-colors duration-150"
          >
            {linkMatch[1]}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("(@") && token.endsWith(")")) {
      nodes.push(
        <span
          key={key}
          className="inline-flex items-center px-1.5 py-0.5 mx-0.5 rounded text-[12px] font-medium"
          style={{
            backgroundColor: "var(--accent-primary-tint)",
            color: "var(--accent-primary)",
          }}
        >
          {token.slice(1, -1)}
        </span>,
      );
    } else if (token.startsWith("[") && token.endsWith("]")) {
      nodes.push(
        <span
          key={key}
          className="font-mono-data text-[12px] font-semibold px-1.5 py-0.5 rounded bg-[#EAF0FF] text-[#2B50B8] mr-1"
        >
          {token}
        </span>,
      );
    } else {
      nodes.push(token);
    }

    lastIndex = match.index + token.length;
    match = tokenRegex.exec(repaired);
  }

  if (lastIndex < repaired.length) {
    nodes.push(repaired.slice(lastIndex).replace(/\\\$/g, "$"));
  }

  return nodes;
}

function countTranscriptItems(blocks: BlockNode[]): number {
  let total = 0;
  for (const block of blocks) {
    if (block.kind === "transcript_list") {
      total += block.items.length;
    } else if (block.kind === "callout") {
      total += countTranscriptItems(block.children);
    }
  }
  return total;
}

function isUserSpeaker(speaker: string): boolean {
  const normalized = speaker.trim().toLowerCase();
  return normalized === "bạn" || normalized === "ban" || normalized === "you";
}

interface CalloutBlockProps {
  id?: string;
  title: string;
  defaultOpen: boolean;
  nodes: BlockNode[];
  renderBlocks: (blocks: BlockNode[], prefix: string) => ReactNode;
  prefix: string;
}

function CalloutBlock({
  id,
  title,
  defaultOpen,
  nodes,
  renderBlocks,
  prefix,
}: CalloutBlockProps) {
  const [open, setOpen] = useState(defaultOpen);
  const utteranceCount = useMemo(() => countTranscriptItems(nodes), [nodes]);

  return (
    <div
      id={id}
      className="my-5 scroll-mt-5 rounded-xl border border-[var(--border-hairline)] bg-[#F2F6FF]/80 overflow-hidden"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-[#E8EFFE] transition-colors duration-150"
      >
        <div className="flex items-center gap-2 min-w-0">
          {open ? (
            <ChevronDown
              className="w-4 h-4 shrink-0 text-[var(--ink-secondary)]"
              strokeWidth={1.75}
            />
          ) : (
            <ChevronRight
              className="w-4 h-4 shrink-0 text-[var(--ink-secondary)]"
              strokeWidth={1.75}
            />
          )}
          <span className="text-[14px] font-semibold text-[var(--ink-primary)] truncate">
            {title}
          </span>
        </div>
        <span className="text-[12px] text-[var(--ink-secondary)] tabular-nums-ui shrink-0">
          {utteranceCount > 0
            ? `${utteranceCount} lượt nói`
            : open
              ? "Thu gọn"
              : "Mở rộng"}
        </span>
      </button>

      {open ? (
        <div className="px-4 pb-4 pt-3 border-t border-[var(--border-hairline)] bg-white/85">
          {renderBlocks(nodes, `${prefix}-inner`)}
        </div>
      ) : null}
    </div>
  );
}

export function MarkdownRenderer({
  content,
  mode,
  onModeChange,
  showInternalToolbar = false,
}: MarkdownRendererProps) {
  const [internalMode, setInternalMode] = useState<"rendered" | "raw">("rendered");
  const [copied, setCopied] = useState(false);
  const [taskOverrides, setTaskOverrides] = useState<Record<string, boolean>>({});

  const activeMode = mode ?? internalMode;

  useEffect(() => {
    setTaskOverrides({});
  }, [content]);

  const { frontmatter, blocks } = useMemo(() => {
    try {
      const parsed = parseFrontmatter(content);
      return {
        frontmatter: parsed.frontmatter,
        blocks: parseBlocks(parsed.body),
      };
    } catch {
      return {
        frontmatter: null,
        blocks: [{ kind: "paragraph", lines: [content] }] as BlockNode[],
      };
    }
  }, [content]);

  const handleToggleMode = (next: "rendered" | "raw") => {
    if (onModeChange) {
      onModeChange(next);
    } else {
      setInternalMode(next);
    }
  };

  const handleCopyRaw = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard write unavailable in restricted context
    }
  };

  const toggleTask = (id: string, defaultChecked: boolean) => {
    setTaskOverrides((prev) => {
      const current = prev[id] ?? defaultChecked;
      return { ...prev, [id]: !current };
    });
  };

  const tocCounter = { value: 0 };

  const renderBlocks = (nodes: BlockNode[], prefix: string): ReactNode => {
    return nodes.map((block, index) => {
      const key = `${prefix}-${index}`;

      switch (block.kind) {
        case "heading": {
          const domId =
            prefix === "doc" ? makeTocId(tocCounter.value++) : undefined;
          if (block.level === 1) {
            return (
              <h1
                key={key}
                id={domId}
                className="scroll-mt-5 text-[22px] font-semibold tracking-[-0.015em] leading-snug text-[var(--ink-primary)] mt-1 mb-4"
              >
                {renderInline(block.text, key)}
              </h1>
            );
          }
          if (block.level === 2) {
            return (
              <h2
                key={key}
                id={domId}
                className="scroll-mt-5 text-[16px] font-semibold tracking-[-0.01em] text-[var(--ink-primary)] mt-8 mb-3 pb-1.5 border-b border-[var(--border-hairline)]"
              >
                {renderInline(block.text, key)}
              </h2>
            );
          }
          if (block.level === 3) {
            return (
              <h3
                key={key}
                id={domId}
                className="scroll-mt-5 text-[14.5px] font-semibold text-[var(--ink-primary)] mt-6 mb-2.5 flex flex-wrap items-center gap-1"
              >
                {renderInline(block.text, key)}
              </h3>
            );
          }
          return (
            <h4
              key={key}
              id={domId}
              className="scroll-mt-5 text-[13.5px] font-semibold text-[var(--ink-secondary)] mt-4 mb-1.5"
            >
              {renderInline(block.text, key)}
            </h4>
          );
        }

        case "hr":
          return (
            <hr
              key={key}
              className="my-6 border-0 border-t border-[var(--border-hairline)]"
            />
          );

        case "math_block": {
          const html = renderKatexHtml(block.latex, true);
          return (
            <div
              key={key}
              className="my-4 px-4 py-3 rounded-xl bg-[#F3F6FF]/85 border border-[#D4DDF5] overflow-x-auto text-center"
            >
              {html ? (
                <div dangerouslySetInnerHTML={{ __html: html }} />
              ) : (
                <code className="font-mono-data text-[13px] text-[var(--ink-primary)]">
                  {block.latex}
                </code>
              )}
            </div>
          );
        }

        case "table":
          return (
            <div
              key={key}
              className="my-4 overflow-x-auto rounded-xl border border-[var(--border-hairline)] bg-white/80"
            >
              <table className="w-full border-collapse text-[13.5px]">
                <thead>
                  <tr className="bg-[#EEF3FF]/90 border-b border-[var(--border-hairline)]">
                    {block.headers.map((header, hIdx) => (
                      <th
                        key={`${key}-th-${hIdx}`}
                        className="px-3.5 py-2 text-left font-semibold text-[var(--ink-primary)]"
                      >
                        {renderInline(header, `${key}-th-${hIdx}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)]">
                  {block.rows.map((row, rIdx) => (
                    <tr key={`${key}-tr-${rIdx}`} className="hover:bg-[#F7F9FF]">
                      {block.headers.map((_, cIdx) => (
                        <td
                          key={`${key}-td-${rIdx}-${cIdx}`}
                          className="px-3.5 py-2 text-[var(--ink-primary)] align-top"
                        >
                          {renderInline(row[cIdx] ?? "", `${key}-td-${rIdx}-${cIdx}`)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );

        case "code":
          return (
            <div
              key={key}
              className="my-4 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-hidden"
            >
              {block.lang ? (
                <div className="px-3.5 py-1 border-b border-[var(--border-hairline)] font-mono-data text-[11px] text-[var(--ink-secondary)]">
                  {block.lang}
                </div>
              ) : null}
              <pre className="p-3.5 overflow-x-auto">
                <code className="font-mono-data text-[12.5px] leading-relaxed text-[var(--ink-primary)]">
                  {block.code}
                </code>
              </pre>
            </div>
          );

        case "callout": {
          const calloutId =
            prefix === "doc" ? makeTocId(tocCounter.value++) : undefined;
          return (
            <CalloutBlock
              key={key}
              id={calloutId}
              title={block.title}
              defaultOpen={block.defaultOpen}
              nodes={block.children}
              renderBlocks={renderBlocks}
              prefix={key}
            />
          );
        }

        case "blockquote":
          return (
            <blockquote
              key={key}
              className="my-4 pl-4 py-1 border-l border-[var(--border-strong)] text-[var(--ink-secondary)] space-y-1.5"
            >
              {block.lines.map((line, lIdx) => (
                <p key={`${key}-q-${lIdx}`} className="text-[13.5px] leading-relaxed">
                  {renderInline(line, `${key}-q-${lIdx}`)}
                </p>
              ))}
            </blockquote>
          );

        case "task_list":
          return (
            <ul key={key} className="my-3 space-y-2">
              {block.items.map((item) => {
                const isChecked = taskOverrides[item.id] ?? item.checked;
                return (
                  <li key={item.id} className="flex items-start gap-2.5">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={isChecked}
                      onClick={() => toggleTask(item.id, item.checked)}
                      className="mt-[3px] w-4 h-4 rounded-[4px] border flex items-center justify-center shrink-0 transition-colors duration-150"
                      style={{
                        backgroundColor: isChecked
                          ? "var(--accent-primary)"
                          : "var(--bg-surface-solid)",
                        borderColor: isChecked
                          ? "var(--accent-primary)"
                          : "var(--border-strong)",
                      }}
                    >
                      {isChecked ? (
                        <Check className="w-3 h-3 text-white" strokeWidth={2.25} />
                      ) : null}
                    </button>
                    <span
                      className={`text-[14px] leading-relaxed transition-colors duration-150 ${
                        isChecked
                          ? "line-through text-[var(--ink-muted)]"
                          : "text-[var(--ink-primary)]"
                      }`}
                    >
                      {renderInline(item.text, item.id)}
                    </span>
                  </li>
                );
              })}
            </ul>
          );

        case "transcript_list":
          return (
            <div
              key={key}
              className="my-3 divide-y divide-[var(--border-hairline)] border-t border-b border-[var(--border-hairline)]"
            >
              {block.items.map((item, tIdx) => {
                const isUser = isUserSpeaker(item.speaker);
                return (
                  <div
                    key={`${key}-tr-${tIdx}`}
                    className="py-2.5 flex items-baseline gap-3 text-[13.5px] leading-relaxed"
                  >
                    <span className="font-mono-data text-[12px] text-[var(--ink-muted)] shrink-0 min-w-[54px]">
                      [{item.timestamp}]
                    </span>
                    <span
                      className="inline-flex items-center px-2 py-0.5 rounded text-[11.5px] font-medium shrink-0 border"
                      style={
                        isUser
                          ? {
                              backgroundColor: "var(--accent-primary-tint)",
                              color: "var(--accent-primary)",
                              borderColor: "var(--accent-primary-border)",
                            }
                          : {
                              backgroundColor: "#EFF3FF",
                              color: "#283768",
                              borderColor: "#CBD6F4",
                            }
                      }
                    >
                      {item.speaker}
                    </span>
                    <p className="text-[var(--ink-primary)] flex-1 min-w-0">
                      {renderInline(item.text, `${key}-tr-${tIdx}`)}
                    </p>
                  </div>
                );
              })}
            </div>
          );

        case "unordered_list":
          return (
            <ul
              key={key}
              className="my-3 pl-5 list-disc space-y-2 text-[14px] leading-relaxed text-[var(--ink-primary)] marker:text-[var(--ink-muted)]"
            >
              {block.items.map((item, uIdx) => (
                <li key={`${key}-ul-${uIdx}`}>
                  {renderInline(item, `${key}-ul-${uIdx}`)}
                </li>
              ))}
            </ul>
          );

        case "ordered_list":
          return (
            <ol
              key={key}
              className="my-3 pl-5 list-decimal space-y-2 text-[14px] leading-relaxed text-[var(--ink-primary)] marker:text-[var(--ink-secondary)] marker:font-mono-data"
            >
              {block.items.map((item, oIdx) => (
                <li key={`${key}-ol-${oIdx}`}>
                  {renderInline(item, `${key}-ol-${oIdx}`)}
                </li>
              ))}
            </ol>
          );

        case "paragraph":
          return (
            <p
              key={key}
              className="my-3 text-[14px] leading-[1.75] text-[var(--ink-primary)] space-y-1.5"
            >
              {block.lines.map((line, lineIdx) => (
                <Fragment key={`${key}-ln-${lineIdx}`}>
                  {lineIdx > 0 ? <br /> : null}
                  {renderInline(line, `${key}-ln-${lineIdx}`)}
                </Fragment>
              ))}
            </p>
          );
      }
    });
  };

  return (
    <div className="w-full">
      {showInternalToolbar ? (
        <div className="flex items-center justify-between gap-2 pb-3 mb-4 border-b border-[var(--border-hairline)]">
          <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-0.5">
            <button
              type="button"
              onClick={() => handleToggleMode("rendered")}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[12px] font-medium transition-colors duration-150 ${
                activeMode === "rendered"
                  ? "bg-[var(--bg-surface-solid)] text-[var(--ink-primary)] shadow-xs"
                  : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              }`}
            >
              <FileText className="w-3.5 h-3.5" strokeWidth={1.75} />
              Đọc ghi chú
            </button>
            <button
              type="button"
              onClick={() => handleToggleMode("raw")}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-[12px] font-medium transition-colors duration-150 ${
                activeMode === "raw"
                  ? "bg-[var(--bg-surface-solid)] text-[var(--ink-primary)] shadow-xs"
                  : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              }`}
            >
              <Code className="w-3.5 h-3.5" strokeWidth={1.75} />
              Markdown thô
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handleCopyRaw()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface-solid)] text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:border-[var(--border-strong)] transition-colors duration-150"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-[var(--accent-success)]" strokeWidth={1.75} />
                Đã sao chép
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" strokeWidth={1.75} />
                Sao chép .md
              </>
            )}
          </button>
        </div>
      ) : null}

      {activeMode === "raw" ? (
        <pre className="w-full p-4 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-x-auto">
          <code className="font-mono-data text-[12.5px] leading-relaxed text-[var(--ink-primary)] whitespace-pre-wrap break-words">
            {content}
          </code>
        </pre>
      ) : (
        <article className="max-w-[72ch]">
          {frontmatter ? (
            <div className="mb-5 pb-3.5 border-b border-[var(--border-hairline)] flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-[var(--ink-secondary)]">
              {frontmatter.date ? (
                <span className="font-mono-data">{frontmatter.date}</span>
              ) : null}
              {frontmatter.duration ? (
                <span className="font-mono-data">Thời lượng: {frontmatter.duration}</span>
              ) : null}
              {frontmatter.type ? (
                <span className="px-2.5 py-0.5 rounded-full bg-[#EAF0FF] border border-[#C6D5F8] text-[#2447A6] font-medium">
                  {CATEGORY_LABELS[frontmatter.type] ?? frontmatter.type}
                </span>
              ) : null}
              {frontmatter.tags.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {frontmatter.tags.map((tag) => (
                    <span
                      key={tag}
                      className="font-mono-data text-[11px] px-2 py-0.5 rounded-md border border-[#CCD7F4] bg-[#F1F5FF] text-[#3B4B7C]"
                    >
                      #{tag}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          <div>{renderBlocks(blocks, "doc")}</div>
        </article>
      )}
    </div>
  );
}
