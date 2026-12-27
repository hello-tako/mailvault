#!/usr/bin/env node
/**
 * AST-backed CSS & HTML contract checker for `apps/web/src`.
 *
 * Enforces:
 *   1. Every static CSS class emitted by live TSX (excluding `*.test.*`) exists in CSS.
 *   2. Every CSS class selector in `apps/web/src/styles/*.css` is referenced by live TSX/CSS
 *      (except explicitly allowlisted dynamic/state classes like `c0`..`c5`).
 *   3. Every `<button>` in live TSX declares an explicit `type=` attribute.
 *   4. Every `<a>` / `<Link>` using button modifier classes (`primary`, `ghost`, `tonal`,
 *      `danger`, `block`, `small`) also carries `btn` (or `button`, `icon-btn`, `rail-link`).
 *
 * Class tokens are read from `className` and from any prop named `*ClassName` (e.g. a
 * Menu's `triggerClassName`), and through lookup maps: a `const X = { a: "cls-a" }` object
 * whose values are class strings counts when `X[key]` is used in a class expression. This
 * is how the neo-pop library expresses tone modifiers (`chip--mint`, `file-ic--pdf` …)
 * without the checker going blind to them.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = process.cwd();
const WEB_SRC = path.join(ROOT, "apps/web/src");
const STYLES_DIR = path.join(WEB_SRC, "styles");
const ALLOW_DEAD = new Set([
  "c0",
  "c1",
  "c2",
  "c3",
  "c4",
  "c5",
  "mbx-c0",
  "mbx-c1",
  "mbx-c2",
  "mbx-c3",
  "mbx-c4",
  "mbx-c5",
  "mbx-c6",
  "mbx-c7",
  "mbx-c8",
  "mbx-c9",
  "sr-only",
  "is-rail-collapsed",
]);
const ALLOW_DYNAMIC_PREFIX = /^(c[0-5]|mbx-c[0-9])$/;
const BTN_MODIFIERS = new Set(["primary", "tonal", "ghost", "danger", "small"]);
const BTN_BASES = new Set(["btn", "button", "icon-btn", "rail-link", "mobile-bottom-link", "mkt-cta"]);

function walk(dir, filter, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      walk(full, filter, out);
    } else if (filter(full)) {
      out.push(full);
    }
  }
  return out;
}

function collectCssClasses() {
  const files = walk(STYLES_DIR, (f) => f.endsWith(".css"));
  const defined = new Map();
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    const raw = fs.readFileSync(file, "utf8");
    // Strip block comments and string literals (data URIs, font names, etc.)
    const noComments = raw.replace(/\/\*[\s\S]*?\*\//g, "");
    const noStrings = noComments.replace(/(["'])(?:\\.|(?!\1)[^\\])*\1/g, '""');
    // Strip declaration bodies inside `{ ... }` iteratively while keeping selectors & nested blocks
    // Simple state machine: collect class tokens only when outside a declaration block,
    // handling @media / @supports / @layer / @container / @keyframes gracefully.
    const stack = [];
    let i = 0;
    let buf = "";
    const flushSelector = (sel) => {
      // Ignore @keyframes stops / @font-face / @page / @import
      const trimmed = sel.trim();
      if (!trimmed || trimmed.startsWith("@")) return;
      for (const m of trimmed.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
        const cls = m[1];
        if (!defined.has(cls)) defined.set(cls, rel);
      }
    };
    while (i < noStrings.length) {
      const ch = noStrings[i];
      if (ch === "{") {
        const head = buf.trim();
        const isAtBlock = /^@(media|supports|layer|container|scope)\b/i.test(head);
        const isKeyframes = /^@(?:-webkit-)?keyframes\b/i.test(head);
        const isAtRuleDecls = /^@(font-face|page|property)\b/i.test(head);
        const inRule = stack.some((s) => s === "rule" || s === "skip");
        if (!inRule && !isAtBlock && !isKeyframes && !isAtRuleDecls) {
          flushSelector(head);
          stack.push("rule");
        } else if (isAtBlock) {
          stack.push("at");
        } else {
          stack.push("skip");
        }
        buf = "";
      } else if (ch === "}") {
        stack.pop();
        buf = "";
      } else if (ch === ";" && stack[stack.length - 1] !== "rule") {
        buf = "";
      } else {
        buf += ch;
      }
      i += 1;
    }
  }
  return defined;
}

function startsWithSpaceOrEmpty(expr) {
  if (!expr) return true;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text === "" || /^\s/.test(expr.text);
  }
  if (ts.isConditionalExpression(expr)) {
    return startsWithSpaceOrEmpty(expr.whenTrue) && startsWithSpaceOrEmpty(expr.whenFalse);
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return startsWithSpaceOrEmpty(expr.right);
  }
  if (ts.isParenthesizedExpression(expr)) return startsWithSpaceOrEmpty(expr.expression);
  return false;
}

function endsWithSpaceOrEmpty(expr) {
  if (!expr) return true;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text === "" || /\s$/.test(expr.text);
  }
  if (ts.isConditionalExpression(expr)) {
    return endsWithSpaceOrEmpty(expr.whenTrue) && endsWithSpaceOrEmpty(expr.whenFalse);
  }
  if (ts.isParenthesizedExpression(expr)) return endsWithSpaceOrEmpty(expr.expression);
  return false;
}

function extractStringTokens(expr, out, scopeVars) {
  if (!expr) return;
  if (ts.isIdentifier(expr) && scopeVars?.has(expr.text)) {
    for (const tok of scopeVars.get(expr.text)) out.add(tok);
    return;
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    for (const tok of expr.text.split(/\s+/)) {
      if (tok && /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(tok)) out.add(tok);
    }
    return;
  }
  if (ts.isJsxExpression(expr)) {
    extractStringTokens(expr.expression, out, scopeVars);
    return;
  }
  if (ts.isTemplateExpression(expr)) {
    const addSegment = (text, skipFirst, skipLast) => {
      const parts = text.split(/(\s+)/);
      const nonEmptyIdx = [];
      parts.forEach((p, idx) => {
        if (p && !/^\s+$/.test(p)) nonEmptyIdx.push(idx);
      });
      for (const idx of nonEmptyIdx) {
        if (skipFirst && idx === 0) continue;
        if (skipLast && idx === parts.length - 1) continue;
        const p = parts[idx];
        if (/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(p)) out.add(p);
      }
    };
    const firstSpan = expr.templateSpans[0];
    const headEndsGlue = Boolean(firstSpan && expr.head.text && !/\s$/.test(expr.head.text) && !startsWithSpaceOrEmpty(firstSpan.expression));
    addSegment(expr.head.text, false, headEndsGlue);
    for (let sIdx = 0; sIdx < expr.templateSpans.length; sIdx += 1) {
      const span = expr.templateSpans[sIdx];
      extractStringTokens(span.expression, out, scopeVars);
      const nextSpan = expr.templateSpans[sIdx + 1];
      const litStartsGlue = Boolean(span.literal.text && !/^\s/.test(span.literal.text) && !endsWithSpaceOrEmpty(span.expression));
      const litEndsGlue = Boolean(nextSpan && span.literal.text && !/\s$/.test(span.literal.text) && !startsWithSpaceOrEmpty(nextSpan.expression));
      addSegment(span.literal.text, litStartsGlue, litEndsGlue);
    }
    return;
  }
  if (ts.isConditionalExpression(expr)) {
    extractStringTokens(expr.whenTrue, out, scopeVars);
    extractStringTokens(expr.whenFalse, out, scopeVars);
    return;
  }
  if (ts.isBinaryExpression(expr)) {
    if (
      expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    ) {
      extractStringTokens(expr.right, out, scopeVars);
      if (expr.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) {
        extractStringTokens(expr.left, out, scopeVars);
      }
    } else {
      extractStringTokens(expr.left, out, scopeVars);
      extractStringTokens(expr.right, out, scopeVars);
    }
    return;
  }
  if (ts.isParenthesizedExpression(expr)) {
    extractStringTokens(expr.expression, out, scopeVars);
    return;
  }
  if (ts.isArrayLiteralExpression(expr)) {
    for (const el of expr.elements) extractStringTokens(el, out, scopeVars);
    return;
  }
  if (ts.isElementAccessExpression(expr)) {
    extractStringTokens(expr.expression, out, scopeVars);
    return;
  }
  if (ts.isObjectLiteralExpression(expr)) {
    for (const prop of expr.properties) {
      if (ts.isPropertyAssignment(prop)) extractStringTokens(prop.initializer, out, scopeVars);
    }
    return;
  }
  if (ts.isAsExpression(expr) || ts.isSatisfiesExpression?.(expr)) {
    extractStringTokens(expr.expression, out, scopeVars);
    return;
  }
  if (ts.isCallExpression(expr)) {
    if (ts.isPropertyAccessExpression(expr.expression)) {
      extractStringTokens(expr.expression.expression, out, scopeVars);
    } else {
      for (const arg of expr.arguments) extractStringTokens(arg, out, scopeVars);
    }
  }
}

function scanTsx() {
  const files = walk(
    WEB_SRC,
    (f) => (f.endsWith(".tsx") || f.endsWith(".ts")) && !f.endsWith(".test.ts") && !f.endsWith(".test.tsx") && !f.endsWith("test-setup.ts"),
  );
  const usedClasses = new Map();
  const buttonsMissingType = [];
  const linksMissingBtn = [];

  for (const file of files) {
    const rel = path.relative(ROOT, file);
    const src = fs.readFileSync(file, "utf8");
    const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, kind);
    const scopeVars = new Map();
    const collectVars = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const toks = new Set();
        extractStringTokens(node.initializer, toks, scopeVars);
        const isMap = ts.isObjectLiteralExpression(node.initializer) || (ts.isAsExpression(node.initializer) && ts.isObjectLiteralExpression(node.initializer.expression));
        if (toks.size > 0 && (toks.size <= 10 || isMap)) scopeVars.set(node.name.text, toks);
      }
      ts.forEachChild(node, collectVars);
    };
    collectVars(sf);

    const record = (cls, node) => {
      if (!usedClasses.has(cls)) usedClasses.set(cls, []);
      if (usedClasses.get(cls).length < 3) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        usedClasses.get(cls).push(`${rel}:${line + 1}`);
      }
    };

    const visit = (node) => {
      // Collect `className` attribute tokens on JSX elements
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        let hasType = false;
        const attrs = node.attributes.properties;
        const elClasses = new Set();
        for (const attr of attrs) {
          if (ts.isJsxSpreadAttribute(attr)) {
            hasType = true; // spread may provide type
            continue;
          }
          if (!ts.isJsxAttribute(attr)) continue;
          const name = attr.name.getText(sf);
          if (name === "type") hasType = true;
          if ((name === "className" || /ClassName$/.test(name)) && attr.initializer) {
            extractStringTokens(attr.initializer, elClasses, scopeVars);
          }
        }
        for (const cls of elClasses) record(cls, node);

        if (tag === "button" && !hasType) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          buttonsMissingType.push(`${rel}:${line + 1}`);
        }
        if ((tag === "a" || tag === "Link") && elClasses.size > 0) {
          const hasMod = [...elClasses].some((c) => BTN_MODIFIERS.has(c));
          const hasBase = [...elClasses].some((c) => BTN_BASES.has(c));
          if (hasMod && !hasBase) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            linksMissingBtn.push(`${rel}:${line + 1} (${[...elClasses].join(" ")})`);
          }
        }
      }

      // Collect `classList.add/remove/toggle/contains("...")` and `querySelector(".foo")`
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const fn = node.expression.name.text;
        if (fn === "add" || fn === "remove" || fn === "toggle" || fn === "contains") {
          for (const arg of node.arguments) {
            if (ts.isStringLiteral(arg)) record(arg.text, arg);
          }
        }
        if (fn === "querySelector" || fn === "querySelectorAll" || fn === "closest") {
          const arg = node.arguments[0];
          if (arg && ts.isStringLiteral(arg)) {
            for (const m of arg.text.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
              record(m[1], arg);
            }
          }
        }
      }

      // Collect `{ cls: "ready" }` lookup objects used in `STATUS_PILL` etc.
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "cls") {
        const toks = new Set();
        extractStringTokens(node.initializer, toks, scopeVars);
        for (const cls of toks) record(cls, node);
      }

      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { usedClasses, buttonsMissingType, linksMissingBtn };
}

const cssDefined = collectCssClasses();
const { usedClasses, buttonsMissingType, linksMissingBtn } = scanTsx();

const missing = [];
for (const [cls, locs] of usedClasses.entries()) {
  if (!cssDefined.has(cls) && !ALLOW_DYNAMIC_PREFIX.test(cls)) {
    missing.push({ cls, locs });
  }
}
missing.sort((a, b) => a.cls.localeCompare(b.cls));

const dead = [];
for (const [cls, file] of cssDefined.entries()) {
  if (!usedClasses.has(cls) && !ALLOW_DEAD.has(cls)) {
    dead.push({ cls, file });
  }
}
dead.sort((a, b) => a.cls.localeCompare(b.cls));

const ok = missing.length === 0 && dead.length === 0 && buttonsMissingType.length === 0 && linksMissingBtn.length === 0;
console.log(
  JSON.stringify(
    {
      event: ok ? "css_contract_passed" : "css_contract_failed",
      cssClasses: cssDefined.size,
      tsxClasses: usedClasses.size,
      missingCount: missing.length,
      deadCount: dead.length,
      buttonsMissingTypeCount: buttonsMissingType.length,
      linksMissingBtnCount: linksMissingBtn.length,
      missing: missing.map((m) => `${m.cls} (${m.locs.join(", ")})`),
      dead: dead.map((d) => `${d.cls} (${d.file})`),
      buttonsMissingType,
      linksMissingBtn,
    },
    null,
    2,
  ),
);
process.exit(ok ? 0 : 1);
