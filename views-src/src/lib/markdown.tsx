import { createElement, isValidElement, memo, useEffect, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import type { Base } from "./appearance";
import { renderHighlighted, tokenizeCode } from "./highlight";
import { isSafeLink } from "./linkSafety";
import { loadMarkdownImage } from "./markdownImages";

const remarkPlugins = [remarkGfm];

function MarkdownImage({ source, alt, filePath = "", workspacePath = "" }: {
  source: string; alt: string; filePath?: string; workspacePath?: string;
}) {
  const [dataUri, setDataUri] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void loadMarkdownImage(source, filePath, workspacePath).then(value => {
      if (!cancelled) setDataUri(value);
    });
    return () => { cancelled = true; };
  }, [source, filePath, workspacePath]);
  return dataUri
    ? createElement("img", {
      src: dataUri, alt, title: source, className: "md-image-preview",
      onError: () => setDataUri(null),
    })
    : createElement("span", { className: "md-image", title: source }, `🖼 ${alt || source}`);
}

function CodeBlock({ code, language, base }: { code: string; language: string; base: Base }) {
  const [nodes, setNodes] = useState<ReactNode[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    const trimmed = code.replace(/\n$/, "");

    if (!language) {
      setNodes([trimmed]);
      return;
    }

    tokenizeCode(trimmed, { language }, base)
      .then((tokens) => {
        if (cancelled) return;
        setNodes(tokens.length ? renderHighlighted(trimmed, tokens) : [trimmed]);
      })
      .catch(() => {
        if (!cancelled) setNodes([trimmed]);
      });

    return () => {
      cancelled = true;
    };
  }, [code, language, base]);

  return createElement(
    "pre",
    { className: "md-code" },
    createElement("code", null, ...(nodes ?? [code.replace(/\n$/, "")])),
  );
}

export const MarkdownPreview = memo(function MarkdownPreview({
  text,
  base,
  onLink,
  filePath,
  workspacePath,
}: {
  text: string;
  base: Base;
  onLink: (url: string) => void;
  filePath?: string;
  workspacePath?: string;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      // These URLs are consumed by the host link gate or the scoped image reader.
      urlTransform={(url) => url}
      components={{
        a: function PreviewLink({ href = "", children }) {
          const safe = isSafeLink(href);
          return (
            <a
              className={safe ? "md-link" : "md-link md-link-unsafe"}
              title={safe ? href : `${href} (unsupported link protocol)`}
              role="link"
              tabIndex={0}
              onClick={() => onLink(href)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onLink(href);
                }
              }}
            >
              {children}
            </a>
          );
        },
        img: function PreviewImage({ src, alt = "" }) {
          if (typeof src !== "string") return null;
          return (
            <MarkdownImage
              key={JSON.stringify([workspacePath, filePath, src])}
              source={src}
              alt={alt}
              filePath={filePath}
              workspacePath={workspacePath}
            />
          );
        },
        pre: function PreviewCode({ children }) {
          if (isValidElement<{ className?: string; children?: ReactNode }>(children) &&
              typeof children.props.children === "string") {
            const language = children.props.className?.match(/^language-(\S+)/)?.[1] ?? "";
            return <CodeBlock code={children.props.children} language={language} base={base} />;
          }
          return <pre className="md-code">{children}</pre>;
        },
        table: function PreviewTable({ children }) {
          return <div className="md-table-wrap"><table className="md-table">{children}</table></div>;
        },
      }}
    >
      {text}
    </ReactMarkdown>
  );
});
