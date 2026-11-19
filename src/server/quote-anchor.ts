import type { VisualBlock } from "../core/visual-anchor";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { prepareMarkdown } from "../core/markdown-codec";
import { remarkEmptyParagraphs } from "../core/markdown-empty-paragraphs";
import { createAnchor, type AnnotationAnchor } from "../core/annotation-ledger";
import { bodyRevision } from "../core/index";
import { createHash } from "node:crypto";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkEmptyParagraphs);
type Node = { type: string; value?: string; url?: string; identifier?: string; lang?: string; children?: Node[] };

/** Markdown text blocks in the same order as the editor's quote projection. */
export function markdownProjectionDetails(body: string): { projection: string; blocks: VisualBlock[] } {
  const tree = parser.runSync(parser.parse(prepareMarkdown(body).editorMarkdown)) as Node;
  let projection = '', blockCount = 0;
  const blocks: VisualBlock[] = [], definitions = new Map<string,string>();
  const definitionsIn = (node:Node) => {if(node.type==='definition'&&node.identifier&&node.url&&!definitions.has(node.identifier))definitions.set(node.identifier,node.url);node.children?.forEach(definitionsIn);};
  definitionsIn(tree);
  function inline(node: Node): void {
    if (node.type === 'text' || node.type === 'inlineCode') projection += node.value ?? '';
    else if (node.type === 'break') projection += '\n';
    else if (node.type === 'image' || node.type === 'imageReference') {
      blocks.push({kind:'image',source:node.url??definitions.get(node.identifier??'')??'',start:projection.length,end:projection.length+1});projection+='\uFFFC';
    } else node.children?.forEach(inline);
  }
  function collect(node: Node): void {
    if (['paragraph','heading','tableCell','code'].includes(node.type)) {
      if(blockCount++)projection+='\n';
      if(node.type==='code') {const value=node.value??'';if(node.lang?.toLowerCase()==='mermaid')blocks.push({kind:'mermaid',source:value,start:projection.length,end:projection.length+value.length});projection+=value;}
      else inline(node);
    } else node.children?.forEach(collect);
  }
  collect(tree);return {projection,blocks};
}
export function markdownProjection(body: string): string { return markdownProjectionDetails(body).projection; }

function candidateId(revision: string, quote: string, start: number): string {
  return `q-${createHash("sha256").update(JSON.stringify([revision, quote, start])).digest("hex")}`;
}

type QuoteContext = { prefix?: string; suffix?: string };

function matchesContext(projection: string, quote: string, start: number, options: QuoteContext): boolean {
  return (options.prefix === undefined || projection.slice(Math.max(0, start - options.prefix.length), start) === options.prefix)
    && (options.suffix === undefined || projection.startsWith(options.suffix, start + quote.length));
}

export function quoteCandidates(body: string, quote: string, options: QuoteContext & { maxBytes?: unknown; limit?: unknown } = {}) {
  if (!quote.trim()) throw Object.assign(new Error("A nonempty quote is required."), { code: "invalid_request", status: 400 });
  const revision = bodyRevision(body);
  const projection = markdownProjection(body);
  const maxBytes = Math.max(2048, Math.min(typeof options.maxBytes === "number" ? options.maxBytes : 8192, 65536));
  const limit = Math.max(1, Math.min(typeof options.limit === "number" ? options.limit : 10, 100));
  const candidates: Array<{ candidateId: string; before: string; after: string; prefix: string; suffix: string }> = [];
  let omitted = false;
  let start = projection.indexOf(quote);
  const result = { bodyRevision: revision, candidates, omitted, maxBytes };
  while (start >= 0) {
    if (matchesContext(projection, quote, start, options)) {
      const candidate = { candidateId: candidateId(revision, quote, start), before: projection.slice(Math.max(0, start - 120), start), after: projection.slice(start + quote.length, start + quote.length + 120) };
      candidates.push({ ...candidate, prefix: candidate.before, suffix: candidate.after });
      if (candidates.length > limit || Buffer.byteLength(JSON.stringify(result)) > maxBytes - 100) { candidates.pop(); omitted = true; break; }
    }
    start = projection.indexOf(quote, start + 1);
  }
  return { ...result, omitted };
}

export function anchorForQuote(body: string, quote: string, revision: string, options: QuoteContext & { candidateId?: string } = {}): AnnotationAnchor {
  if (!quote.trim()) throw Object.assign(new Error("A nonempty quote is required."), { code: "invalid_request" });
  const projection = markdownProjection(body);
  let start = projection.indexOf(quote);
  if (start < 0) throw Object.assign(new Error("The quote is not in the current document."), { code: "quote_not_found", status: 409 });
  let selected = -1;
  while (start >= 0) {
    if ((!options.candidateId || candidateId(revision, quote, start) === options.candidateId)
      && matchesContext(projection, quote, start, options)) {
      if (selected >= 0) throw Object.assign(new Error("The quote occurs more than once. Supply prefix or suffix, or read quote-candidates."), { code: "quote_ambiguous", status: 409, details: quoteCandidates(body, quote, options) });
      selected = start;
    }
    start = projection.indexOf(quote, start + 1);
  }
  if (selected < 0) {
    if (options.candidateId) throw Object.assign(new Error("The quote candidate is unavailable. Read candidates again."), { code: "quote_candidate_stale", status: 409 });
    throw Object.assign(new Error("The quote with its context is not in the current document."), { code: "quote_not_found", status: 409, details: quoteCandidates(body, quote) });
  }
  return createAnchor(projection, selected, selected + quote.length, revision as `sha256:${string}`);
}
