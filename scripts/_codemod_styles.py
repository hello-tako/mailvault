#!/usr/bin/env python3
"""One-off codemod: static inline style={{...}} -> utility classes (neo-pop redesign)."""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent / "apps/web/src"
used = {}


def num(v):
    try:
        return float(v)
    except ValueError:
        return None


def px_key(n):
    n = float(n)
    return str(int(n)) if n.is_integer() else str(n).replace(".", "_")


def fs_class(n):
    if n <= 11.5:
        return "t-2xs"
    if n <= 12.5:
        return "t-xs"
    if n <= 13.5:
        return "t-sm"
    if n <= 14.5:
        return "t-base"
    if n <= 15.5:
        return "t-md"
    if n <= 17.5:
        return "t-lg"
    if n <= 22.5:
        return "t-h3"
    return "t-h2"


COLOR_VARS = {"accent", "muted", "faint", "ok", "danger", "ai", "text", "warn", "info"}
SPACE_PROPS = {
    "gap": ("g", "gap"),
    "marginTop": ("mt", "margin-top"),
    "marginBottom": ("mb", "margin-bottom"),
    "marginLeft": ("ml", "margin-left"),
    "marginRight": ("mr", "margin-right"),
    "padding": ("p", "padding"),
    "paddingTop": ("pt", "padding-top"),
    "paddingBottom": ("pb", "padding-bottom"),
    "paddingLeft": ("pl", "padding-left"),
    "paddingRight": ("pr", "padding-right"),
    "rowGap": ("rg", "row-gap"),
    "columnGap": ("cg", "column-gap"),
    "maxWidth": ("maxw", "max-width"),
    "minWidth": ("minw", "min-width"),
    "minHeight": ("minh", "min-height"),
}
KEYWORD = {
    ("width", "auto"): ("w-auto", "width: auto"),
    ("width", "100%"): ("w-full", "width: 100%"),
    ("width", "fit-content"): ("w-fit", "width: fit-content"),
    ("maxWidth", "100%"): ("maxw-full", "max-width: 100%"),
    ("wordBreak", "break-all"): ("break-all", "word-break: break-all"),
    ("wordBreak", "break-word"): ("break-word", "overflow-wrap: anywhere"),
    ("overflowWrap", "anywhere"): ("break-word", "overflow-wrap: anywhere"),
    ("whiteSpace", "pre-wrap"): ("pre-wrap", "white-space: pre-wrap"),
    ("whiteSpace", "nowrap"): ("nowrap", "white-space: nowrap"),
    ("whiteSpace", "pre-line"): ("pre-line", "white-space: pre-line"),
    ("alignItems", "center"): ("items-center", "align-items: center"),
    ("alignItems", "flex-start"): ("items-start", "align-items: flex-start"),
    ("alignItems", "start"): ("items-start", "align-items: flex-start"),
    ("alignItems", "flex-end"): ("items-end", "align-items: flex-end"),
    ("alignItems", "stretch"): ("items-stretch", "align-items: stretch"),
    ("alignItems", "baseline"): ("items-baseline", "align-items: baseline"),
    ("alignSelf", "flex-start"): ("self-start", "align-self: flex-start"),
    ("alignSelf", "start"): ("self-start", "align-self: flex-start"),
    ("alignSelf", "center"): ("self-center", "align-self: center"),
    ("alignSelf", "flex-end"): ("self-end", "align-self: flex-end"),
    ("alignSelf", "stretch"): ("self-stretch", "align-self: stretch"),
    ("flexDirection", "column"): ("col", "flex-direction: column"),
    ("flexWrap", "wrap"): ("flex-wrap", "flex-wrap: wrap"),
    ("justifyContent", "space-between"): ("justify-between", "justify-content: space-between"),
    ("justifyContent", "flex-end"): ("justify-end", "justify-content: flex-end"),
    ("justifyContent", "center"): ("justify-center", "justify-content: center"),
    ("justifyContent", "flex-start"): ("justify-start", "justify-content: flex-start"),
    ("textAlign", "center"): ("text-center", "text-align: center"),
    ("textAlign", "right"): ("text-right", "text-align: right"),
    ("textAlign", "left"): ("text-left", "text-align: left"),
    ("display", "block"): ("d-block", "display: block"),
    ("display", "flex"): ("d-flex", "display: flex"),
    ("display", "inline-flex"): ("d-iflex", "display: inline-flex"),
    ("display", "grid"): ("d-grid", "display: grid"),
    ("display", "inline-block"): ("d-iblock", "display: inline-block"),
    ("display", "none"): ("d-none", "display: none"),
    ("marginLeft", "auto"): ("ml-auto", "margin-left: auto"),
    ("marginTop", "auto"): ("mt-auto", "margin-top: auto"),
    ("overflow", "auto"): ("ov-auto", "overflow: auto"),
    ("overflow", "hidden"): ("ov-hidden", "overflow: hidden"),
    ("overflowX", "auto"): ("ovx-auto", "overflow-x: auto"),
    ("overflowY", "auto"): ("ovy-auto", "overflow-y: auto"),
    ("cursor", "pointer"): ("cursor-pointer", "cursor: pointer"),
    ("resize", "vertical"): ("resize-v", "resize: vertical"),
    ("verticalAlign", "middle"): ("va-middle", "vertical-align: middle"),
    ("textDecoration", "none"): ("no-underline", "text-decoration: none"),
    ("textDecoration", "underline"): ("underline", "text-decoration: underline"),
    ("listStyle", "none"): ("list-none", "list-style: none"),
    ("fontFamily", "var(--mono)"): ("mono", None),
    ("fontStyle", "italic"): ("italic", "font-style: italic"),
    ("textTransform", "uppercase"): ("uppercase", "text-transform: uppercase"),
    ("position", "relative"): ("relative", "position: relative"),
    ("flex", "1"): ("grow", "flex: 1 1 0%; min-width: 0"),
    ("flexGrow", "1"): ("grow", "flex: 1 1 0%; min-width: 0"),
    ("flex", "none"): ("shrink-0", "flex-shrink: 0"),
    ("flex", "0 0 auto"): ("shrink-0", "flex-shrink: 0"),
    ("flexShrink", "0"): ("shrink-0", "flex-shrink: 0"),
    ("minWidth", "0"): ("minw-0", "min-width: 0"),
    ("minHeight", "0"): ("minh-0", "min-height: 0"),
    ("margin", "0"): ("m-0", "margin: 0"),
    ("padding", "0"): ("p-0", "padding: 0"),
    ("opacity", "0.7"): ("dim", "opacity: 0.72"),
    ("opacity", "0.75"): ("dim", "opacity: 0.72"),
    ("opacity", "0.8"): ("dim", "opacity: 0.72"),
    ("opacity", "0.85"): ("dim", "opacity: 0.72"),
    ("opacity", "0.6"): ("dim", "opacity: 0.72"),
    ("opacity", "0.65"): ("dim", "opacity: 0.72"),
}


def expand(key, v):
    """Expand margin/padding shorthands into longhands."""
    if key in ("margin", "padding") and " " in v:
        parts = v.split()
        if len(parts) == 2:
            t, r, b, l = parts[0], parts[1], parts[0], parts[1]
        elif len(parts) == 3:
            t, r, b, l = parts[0], parts[1], parts[2], parts[1]
        elif len(parts) == 4:
            t, r, b, l = parts
        else:
            return None
        base = key
        out = []
        for side, val in (("Top", t), ("Bottom", b), ("Left", l), ("Right", r)):
            out.append((base + side, val.replace("px", "")))
        return out
    return [(key, v)]


def map_prop(key, raw):
    v = raw.strip()
    if v.startswith(("'", '"')) and v.endswith(("'", '"')):
        v = v[1:-1]
    exp = expand(key, v)
    if exp is None:
        return None
    if len(exp) > 1:
        res = []
        for k2, v2 in exp:
            r = map_prop(k2, v2)
            if r is None:
                return None
            res.append(r)
        return res
    n = num(v)
    if key.startswith("border") and key not in ("borderRadius",) and "var(--border" in v:
        side = key.replace("border", "").lower() or "all"
        return (f"rule-{side}", f"border-{side}: 1.5px dashed var(--rule-dash)" if side != "all" else "border: var(--line)")
    if key == "borderRadius":
        return ("rounded", "border-radius: var(--radius-sm)")
    if key == "gridTemplateColumns":
        m = re.search(r"minmax\((?:min\()?(\d+)px", v)
        if m:
            return (f"grid-auto-{m.group(1)}", f"grid-template-columns: repeat(auto-fit, minmax(min({m.group(1)}px, 100%), 1fr))")
        return None
    if key == "maxHeight" and n is not None:
        return (f"maxh-{px_key(n)}", f"max-height: {px_key(n)}px")
    if key == "maxHeight" and v.endswith("dvh"):
        return (f"maxh-{v[:-3]}vh", f"max-height: {v}")
    if key == "width" and n is not None:
        return (f"w-{px_key(n)}", f"width: {px_key(n)}px")
    if key == "height" and v == "auto":
        return ("h-auto", "height: auto")
    if key == "textOverflow" and v == "ellipsis":
        return ("ellipsis", "text-overflow: ellipsis; white-space: nowrap")
    if key == "flexBasis" and v == "100%":
        return ("basis-full", "flex-basis: 100%")
    if key == "flex" and re.fullmatch(r"2 1 \d+px", v):
        basis = int(re.findall(r"\d+", v.split()[-1])[0])
        return (f"fill2-{basis}", f"flex: 2 1 {basis}px; min-width: 0")
    if key == "cursor" and v == "default":
        return ("cursor-default", "cursor: default")
    if key in ("marginRight", "marginLeft", "marginTop", "marginBottom", "paddingRight", "paddingLeft", "paddingTop", "paddingBottom") and n == 0:
        pfx = {"marginRight": "mr", "marginLeft": "ml", "marginTop": "mt", "marginBottom": "mb", "paddingRight": "pr", "paddingLeft": "pl", "paddingTop": "pt", "paddingBottom": "pb"}[key]
        css = re.sub(r"([A-Z])", lambda mm: "-" + mm.group(1).lower(), key)
        return (f"{pfx}-0", f"{css}: 0")
    if (key, v) in KEYWORD:
        return KEYWORD[(key, v)]
    if key == "fontSize" and n is not None:
        c = fs_class(n)
        return (c, None)
    if key == "fontWeight" and n is not None:
        w = int(n)
        if w <= 550:
            return ("fw-5", "font-weight: 500")
        if w <= 680:
            return ("fw-6", "font-weight: 650")
        if w <= 750:
            return ("fw-7", "font-weight: 700")
        return ("fw-8", "font-weight: 800")
    if key == "lineHeight" and n is not None:
        if n < 1.35:
            return ("lh-tight", "line-height: 1.2")
        if n <= 1.58:
            return ("lh-body", "line-height: 1.5")
        return ("lh-relaxed", "line-height: 1.65")
    if key == "color":
        m = re.fullmatch(r"var\(--([a-z]+)\)", v)
        if m and m.group(1) in COLOR_VARS:
            return (f"c-{m.group(1)}", f"color: var(--{m.group(1)})")
        return None
    if key in ("flex",) and re.fullmatch(r"1 1 \d+px", v):
        basis = int(re.findall(r"\d+", v.split()[-1])[0])
        return (f"fill-{basis}", f"flex: 1 1 {basis}px; min-width: 0")
    if key in SPACE_PROPS and n is not None:
        prefix, css = SPACE_PROPS[key]
        k = px_key(n)
        return (f"{prefix}-{k}", f"{css}: {v if v.endswith('px') else str(n).rstrip('0').rstrip('.') + 'px'}" if n else f"{css}: 0")
    if key in SPACE_PROPS and re.fullmatch(r"\d+(\.\d+)?px", v):
        prefix, css = SPACE_PROPS[key]
        return (f"{prefix}-{px_key(v[:-2])}", f"{css}: {v}")
    return None


def split_props(body):
    parts, depth, cur, q = [], 0, "", None
    for ch in body:
        if q:
            cur += ch
            if ch == q:
                q = None
            continue
        if ch in "\"'`":
            q = ch
        elif ch in "([":
            depth += 1
        elif ch in ")]":
            depth -= 1
        if ch == "," and depth == 0:
            parts.append(cur)
            cur = ""
        else:
            cur += ch
    if cur.strip():
        parts.append(cur)
    return [p.strip() for p in parts if p.strip()]


def find_tag_start(src, i):
    depth = 0
    j = i - 1
    while j >= 0:
        ch = src[j]
        if ch == "}":
            depth += 1
        elif ch == "{":
            depth -= 1
            if depth < 0:
                return None
        elif ch == "<" and depth == 0 and j + 1 < len(src) and (src[j + 1].isalpha()):
            return j
        j -= 1
    return None


def find_tag_end(src, start):
    depth, q, j = 0, None, start + 1
    while j < len(src):
        ch = src[j]
        if q:
            if ch == q and src[j - 1] != "\\":
                q = None
        elif depth > 0 and ch in "\"'`":
            q = ch
        elif depth == 0 and ch in "\"'":
            q = ch
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
        elif ch == ">" and depth == 0:
            return j
        j += 1
    return None


def find_classname(src, start, end):
    depth, q, j = 0, None, start
    while j < end:
        ch = src[j]
        if q:
            if ch == q:
                q = None
        elif depth == 0 and ch in "\"'":
            q = ch
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
        elif depth == 0 and src.startswith("className=", j) and src[j - 1].isspace():
            return j
        j += 1
    return None


def attr_value_end(src, j):
    """j points at first char of value (quote or brace). Return index after value."""
    ch = src[j]
    if ch in "\"'":
        return src.index(ch, j + 1) + 1
    depth, q = 0, None
    k = j
    while k < len(src):
        c = src[k]
        if q:
            if c == q and src[k - 1] != "\\":
                q = None
        elif c in "\"'`":
            q = c
        elif c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return k + 1
        k += 1
    raise ValueError("unterminated")


STYLE_RE = re.compile(r"\s+style=\{\{([^{}]*)\}\}")


def process(path):
    src = path.read_text()
    out = src
    changed = 0
    skipped = []
    pos = 0
    while True:
        m = STYLE_RE.search(out, pos)
        if not m:
            break
        body = m.group(1)
        props = split_props(body)
        classes = []
        ok = True
        for p in props:
            if ":" not in p or p.startswith("..."):
                ok = False
                break
            k, v = p.split(":", 1)
            k = k.strip().strip('"')
            v = v.strip()
            if not re.fullmatch(r"-?\d+(\.\d+)?|\"[^\"]*\"|'[^']*'", v):
                ok = False
                break
            r = map_prop(k, v)
            if r is None:
                ok = False
                break
            for cls, css in (r if isinstance(r, list) else [r]):
                if css is not None or cls.startswith("t-"):
                    used[cls] = css
                classes.append(cls)
        if not ok or not classes:
            skipped.append(m.group(0).strip()[:90])
            pos = m.end()
            continue
        classes = list(dict.fromkeys(classes))
        tag_start = find_tag_start(out, m.start())
        tag_end = find_tag_end(out, tag_start) if tag_start is not None else None
        if tag_start is None or tag_end is None or not (tag_start < m.start() < tag_end):
            skipped.append("TAG?" + m.group(0).strip()[:80])
            pos = m.end()
            continue
        # remove style attr first
        out = out[: m.start()] + out[m.end():]
        tag_end -= m.end() - m.start()
        cn = find_classname(out, tag_start, tag_end)
        add = " ".join(classes)
        if cn is None:
            name_end = tag_start + 1
            while name_end < len(out) and (out[name_end].isalnum() or out[name_end] in "._"):
                name_end += 1
            out = out[:name_end] + f' className="{add}"' + out[name_end:]
        else:
            vstart = cn + len("className=")
            vend = attr_value_end(out, vstart)
            val = out[vstart:vend]
            if val[0] in "\"'":
                newval = val[:-1].rstrip() + " " + add + val[-1]
            elif val.startswith("{`") and val.endswith("`}"):
                newval = val[:-2] + " " + add + "`}"
            else:
                inner = val[1:-1].strip()
                newval = "{`${" + inner + "} " + add + "`}"
            out = out[:vstart] + newval + out[vend:]
        changed += 1
        pos = tag_start
    if out != src:
        path.write_text(out)
    return changed, skipped


def main():
    total = 0
    all_skipped = {}
    for path in sorted(ROOT.rglob("*.tsx")):
        if ".test." in path.name:
            continue
        c, sk = process(path)
        total += c
        if sk:
            all_skipped[str(path.relative_to(ROOT))] = sk
    prev = json.loads(Path("/tmp/codemod-used.json").read_text()) if Path("/tmp/codemod-used.json").exists() else {}
    prev.update(used)
    used.update(prev)
    Path("/tmp/codemod-used.json").write_text(json.dumps(used, indent=1, sort_keys=True))
    Path("/tmp/codemod-skipped.json").write_text(json.dumps(all_skipped, indent=1))
    print("converted", total, "skipped", sum(len(v) for v in all_skipped.values()))


if __name__ == "__main__":
    sys.exit(main())
