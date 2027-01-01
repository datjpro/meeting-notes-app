import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, Code, Copy, FileText } from "lucide-react";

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
  | { kind: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { kind: "hr" }
  | { kind: "code"; lang: string; code: string }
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
  | { kind: "paragraph"; text: string };

const CATEGORY_LABELS: Record<string, string> = {
  meeting: "Họp kỹ thuật",
  lecture: "Bài giảng",
  interview: "Phỏng vấn",
};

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

function parseFrontmatter(markdown: string): {
  frontmatter: FrontmatterData | null;
  body: string;
} {
  const normalized = markdown.replace(/\r\n/g, "\n");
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
  const stripped = line.replace(/^\s*[-*]\s+/, "").trim();

  // Matches: **[00:05] Bạn:** text   OR   **[01:02:05] Người khác:** text
  const primary = stripped.match(
    /^\*\*\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s+([^:*]+?):?\*\*:?\s*(.*)$/,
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
    /^\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s+\*\*([^:*]+?):?\*\*:?\s*(.*)$/,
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

function parseBlocks(source: string, keyPrefix = "root"): BlockNode[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: BlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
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

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(4, Math.max(1, (headingMatch[1] ?? "#").length)) as
        | 1
        | 2
        | 3
        | 4;
      blocks.push({
        kind: "heading",
        level,
        text: (headingMatch[2] ?? "").trim(),
      });
      i += 1;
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
        children: parseBlocks(innerLines.join("\n"), `${keyPrefix}-co-${startIndex}`),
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
    if (/^\s*[-*]\s+\[[ xX]\]\s+/.test(rawLine)) {
      const items: { id: string; checked: boolean; text: string }[] = [];
      while (i < lines.length) {
        const match = (lines[i] ?? "").match(/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/);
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
      blocks.push({ kind: "task_list", items });
      continue;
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
      blocks.push({ kind: "transcript_list", items });
      continue;
    }

    // Unordered bullet list
    if (/^\s*[-*]\s+/.test(rawLine)) {
      const items: string[] = [];
      while (i < lines.length) {
        const line = lines[i] ?? "";
        if (
          /^\s*[-*]\s+\[[ xX]\]\s+/.test(line) ||
          parseTranscriptLine(line) !== null
        ) {
          break;
        }
        const match = line.match(/^\s*[-*]\s+(.*)$/);
        if (!match) {
          break;
        }
        items.push((match[1] ?? "").trim());
        i += 1;
      }
      blocks.push({ kind: "unordered_list", items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(rawLine)) {
      const items: string[] = [];
      while (i < lines.length) {
        const match = (lines[i] ?? "").match(/^\s*\d+\.\s+(.*)$/);
        if (!match) {
          break;
        }
        items.push((match[1] ?? "").trim());
        i += 1;
      }
      blocks.push({ kind: "ordered_list", items });
      continue;
    }

    // Paragraph (combine adjacent plain text lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const candidate = lines[i] ?? "";
      const cTrim = candidate.trim();
      if (
        cTrim.length === 0 ||
        cTrim.startsWith("```") ||
        cTrim.startsWith(">") ||
        /^#{1,4}\s+/.test(cTrim) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(cTrim) ||
        /^\s*[-*]\s+/.test(candidate) ||
        /^\s*\d+\.\s+/.test(candidate) ||
        parseTranscriptLine(candidate) !== null
      ) {
        break;
      }
      paraLines.push(cTrim);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: "paragraph", text: paraLines.join(" ") });
    } else {
      i += 1;
    }
  }

  return blocks;
}

function renderInline(text: string, keySeed: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Matches `code`, **bold**, *italic*, [label](https://...), (@Assignee), or [MM:SS] / [MM:SS - MM:SS] timestamps
  const tokenRegex =
    /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|\(@[^)]+\)|\[\d{1,2}:\d{2}(?::\d{2})?(?:\s*-\s*\d{1,2}:\d{2}(?::\d{2})?)?\])/g;

  let lastIndex = 0;
  let tokenIdx = 0;
  let match: RegExpExecArray | null = tokenRegex.exec(text);

  while (match !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    const key = `${keySeed}-${tokenIdx}`;
    tokenIdx += 1;

    if (token.startsWith("`") && token.endsWith("`")) {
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
          {renderInline(token.slice(2, -2), `${key}-b`)}
        </strong>,
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(
        <em key={key} className="italic text-[var(--ink-secondary)]">
          {token.slice(1, -1)}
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
          className="font-mono-data text-[12px] font-medium text-[var(--ink-secondary)]"
        >
          {token}
        </span>,
      );
    } else {
      nodes.push(token);
    }

    lastIndex = match.index + token.length;
    match = tokenRegex.exec(text);
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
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
  title: string;
  defaultOpen: boolean;
  nodes: BlockNode[];
  renderBlocks: (blocks: BlockNode[], prefix: string) => ReactNode;
  prefix: string;
}

function CalloutBlock({
  title,
  defaultOpen,
  nodes,
  renderBlocks,
  prefix,
}: CalloutBlockProps) {
  const [open, setOpen] = useState(defaultOpen);
  const utteranceCount = useMemo(() => countTranscriptItems(nodes), [nodes]);

  return (
    <div className="my-5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] overflow-hidden">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-[var(--bg-subtle)] transition-colors duration-150"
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
        <div className="px-4 pb-4 pt-3 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)]">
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
    const parsed = parseFrontmatter(content);
    return {
      frontmatter: parsed.frontmatter,
      blocks: parseBlocks(parsed.body),
    };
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

  const renderBlocks = (nodes: BlockNode[], prefix: string): ReactNode => {
    return nodes.map((block, index) => {
      const key = `${prefix}-${index}`;

      switch (block.kind) {
        case "heading": {
          if (block.level === 1) {
            return (
              <h1
                key={key}
                className="text-[22px] font-semibold tracking-[-0.015em] leading-snug text-[var(--ink-primary)] mt-1 mb-4"
              >
                {renderInline(block.text, key)}
              </h1>
            );
          }
          if (block.level === 2) {
            return (
              <h2
                key={key}
                className="text-[16px] font-semibold tracking-[-0.01em] text-[var(--ink-primary)] mt-8 mb-3 pb-1.5 border-b border-[var(--border-hairline)]"
              >
                {renderInline(block.text, key)}
              </h2>
            );
          }
          if (block.level === 3) {
            return (
              <h3
                key={key}
                className="text-[14.5px] font-semibold text-[var(--ink-primary)] mt-5 mb-2"
              >
                {renderInline(block.text, key)}
              </h3>
            );
          }
          return (
            <h4
              key={key}
              className="text-[13.5px] font-semibold text-[var(--ink-secondary)] mt-4 mb-1.5"
            >
              {renderInline(block.text, key)}
            </h4>
          );
        }

        case "hr":
          return (
            <hr key={key} className="my-6 border-0 border-t border-[var(--border-hairline)]" />
          );

        case "code":
          return (
            <div
              key={key}
              className="my-4 rounded-md bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-hidden"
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

        case "callout":
          return (
            <CalloutBlock
              key={key}
              title={block.title}
              defaultOpen={block.defaultOpen}
              nodes={block.children}
              renderBlocks={renderBlocks}
              prefix={key}
            />
          );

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
                          : "var(--bg-surface)",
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
                              backgroundColor: "var(--bg-rail)",
                              color: "var(--ink-primary)",
                              borderColor: "var(--border-hairline)",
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
              className="my-3 pl-5 list-disc space-y-1.5 text-[14px] leading-relaxed text-[var(--ink-primary)] marker:text-[var(--ink-muted)]"
            >
              {block.items.map((item, uIdx) => (
                <li key={`${key}-ul-${uIdx}`}>{renderInline(item, `${key}-ul-${uIdx}`)}</li>
              ))}
            </ul>
          );

        case "ordered_list":
          return (
            <ol
              key={key}
              className="my-3 pl-5 list-decimal space-y-1.5 text-[14px] leading-relaxed text-[var(--ink-primary)] marker:text-[var(--ink-secondary)] marker:font-mono-data"
            >
              {block.items.map((item, oIdx) => (
                <li key={`${key}-ol-${oIdx}`}>{renderInline(item, `${key}-ol-${oIdx}`)}</li>
              ))}
            </ol>
          );

        case "paragraph":
          return (
            <p
              key={key}
              className="my-3 text-[14px] leading-[1.68] text-[var(--ink-primary)]"
            >
              {renderInline(block.text, key)}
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
                  ? "bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs"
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
                  ? "bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs"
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
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:border-[var(--border-strong)] transition-colors duration-150"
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
        <pre className="w-full p-4 rounded-md bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-x-auto">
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
                <span className="px-2 py-0.5 rounded bg-[var(--bg-rail)] text-[var(--ink-primary)] font-medium">
                  {CATEGORY_LABELS[frontmatter.type] ?? frontmatter.type}
                </span>
              ) : null}
              {frontmatter.tags.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {frontmatter.tags.map((tag) => (
                    <span
                      key={tag}
                      className="font-mono-data text-[11px] px-1.5 py-0.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-canvas)] text-[var(--ink-secondary)]"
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
