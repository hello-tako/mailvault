#!/usr/bin/env python3
"""One-off refactor helper: move top-level declarations out of a giant TSX module.

usage: _split_module.py SRC '{"Name": "target/relative/path.tsx", ...}'
Each named top-level declaration (function/const/type/interface, with its leading
comment block) moves to its target file, which receives a copy of the source imports
(pruned to what it uses) plus imports of sibling moved names. The source keeps the
rest and imports what it still needs from the new files.
"""
import json
import os
import re
import sys

src_path = sys.argv[1]
plan = json.loads(sys.argv[2])
src = open(src_path).read()
lines = src.split("\n")

DECL = re.compile(r"^(export )?(async )?(function|const|let|type|interface|class) ([A-Za-z_$][\w$]*)")

# import block = leading lines until first non-import top-level statement
imports_end = 0
i = 0
in_import = False
while i < len(lines):
    ln = lines[i]
    if ln.startswith("import ") or in_import:
        in_import = not (ln.rstrip().endswith(";"))
        imports_end = i + 1
        i += 1
        continue
    if ln.strip() == "" or ln.startswith("//"):
        i += 1
        continue
    break
import_block = "\n".join(lines[:imports_end])

# top-level declaration starts
starts = []
KIND = {}
for idx in range(imports_end, len(lines)):
    m = DECL.match(lines[idx])
    if m:
        # include leading comment / jsdoc lines
        s = idx
        while s - 1 >= imports_end and (lines[s - 1].startswith(("/**", " *", " */", "//")) or lines[s - 1].strip().startswith("*")):
            s -= 1
        starts.append((s, idx, m.group(4), bool(m.group(1))))
        KIND[m.group(4)] = m.group(3)

ranges = {}
for n, (s, idx, name, exported) in enumerate(starts):
    end = starts[n + 1][0] if n + 1 < len(starts) else len(lines)
    ranges[name] = (s, end, exported)

def parse_imports(block):
    """Return list of (names list[(local, original_text)], module, is_type_only, raw)."""
    out = []
    for m in re.finditer(r"import\s+(type\s+)?\{([^}]*)\}\s+from\s+(\"[^\"]+\");", block):
        names = [x.strip() for x in m.group(2).split(",") if x.strip()]
        out.append((names, m.group(3), bool(m.group(1))))
    return out

parsed = parse_imports(import_block)
other_imports = [m.group(0) for m in re.finditer(r"^import\s+[^{;]*?from\s+\"[^\"]+\";|^import\s+\"[^\"]+\";", import_block, re.M)]

def local_name(spec):
    spec = spec.replace("type ", "")
    return spec.split(" as ")[-1].strip()

def uses(body, name):
    return re.search(r"(?<![\w$.])" + re.escape(name) + r"(?![\w$])", body) is not None

def emit(names, mod):
    vals = [n for n in names if KIND.get(n) not in ("type", "interface")]
    types = [n for n in names if KIND.get(n) in ("type", "interface")]
    out = []
    if vals:
        out.append(f"import {{ {', '.join(sorted(vals))} }} from \"{mod}\";")
    if types:
        out.append(f"import type {{ {', '.join(sorted(types))} }} from \"{mod}\";")
    return out


def rel_module(from_file, to_file):
    r = os.path.relpath(os.path.splitext(to_file)[0], os.path.dirname(from_file))
    return r if r.startswith(".") else "./" + r

def adjust_module(mod, from_dir, to_dir):
    q = mod.strip('"')
    if not q.startswith("."):
        return mod
    absm = os.path.normpath(os.path.join(from_dir, q))
    r = os.path.relpath(absm, to_dir)
    return '"' + (r if r.startswith(".") else "./" + r) + '"'

src_dir = os.path.dirname(src_path)
moved = {}
for name, target in plan.items():
    s, e, exported = ranges[name]
    moved[name] = (target, "\n".join(lines[s:e]).rstrip() + "\n", exported)

by_target = {}
for name, (target, body, exported) in moved.items():
    by_target.setdefault(target, []).append((name, body))

remaining_lines = []
skip = set()
for name in moved:
    s, e, _ = ranges[name]
    skip.update(range(s, e))
for idx, ln in enumerate(lines):
    if idx >= imports_end and idx not in skip:
        remaining_lines.append(ln)
remaining_body = "\n".join(remaining_lines)

def build_imports(body, target_file):
    tdir = os.path.dirname(target_file)
    out = []
    for names, mod, type_only in parsed:
        keep = [n for n in names if uses(body, local_name(n))]
        if keep:
            out.append(f"import {'type ' if type_only else ''}{{ {', '.join(keep)} }} from {adjust_module(mod, src_dir, tdir)};")
    for raw in other_imports:
        m = re.match(r"import\s+(?:type\s+)?([\w$]+)\s+from\s+(\"[^\"]+\");", raw)
        if m and uses(body, m.group(1)):
            out.append(raw.replace(m.group(2), adjust_module(m.group(2), src_dir, tdir)))
    # lazy const imports etc are not handled; sibling moved names:
    sib = {}
    for name, (target, _, _) in moved.items():
        if target != target_file and uses(body, name):
            sib.setdefault(target, []).append(name)
    for target, names in sib.items():
        out.extend(emit(names, rel_module(target_file, target)))
    # names that stay in the source file
    stay = [n for n in ranges if n not in moved and uses(body, n)]
    if stay:
        out.extend(emit(stay, rel_module(target_file, src_path)))
    return "\n".join(out)

for target, items in by_target.items():
    body = "\n".join(b for _, b in items)
    body = re.sub(r"^(async )?(function|const|type|interface|class) ", lambda m: "export " + m.group(0), body, flags=re.M)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    open(target, "w").write(build_imports(body, target) + "\n\n" + body)

# rewrite source
new_imports = []
for names, mod, type_only in parsed:
    keep = [n for n in names if uses(remaining_body, local_name(n))]
    if keep:
        new_imports.append(f"import {'type ' if type_only else ''}{{ {', '.join(keep)} }} from {mod};")
for raw in other_imports:
    m = re.match(r"import\s+(?:type\s+)?([\w$]+)\s+from", raw)
    if (m and uses(remaining_body, m.group(1))) or raw.startswith('import "'):
        new_imports.append(raw)
need = {}
for name, (target, _, exported) in moved.items():
    if uses(remaining_body, name):
        need.setdefault(target, []).append(name)
for target, names in need.items():
    new_imports.extend(emit(names, rel_module(src_path, target)))
# re-export moved exported names so outside importers keep working
reexp = [(n, moved[n][0]) for n in moved if moved[n][2]]
for n, target in reexp:
    kw = "export type" if KIND.get(n) in ("type", "interface") else "export"
    new_imports.append(f"{kw} {{ {n} }} from \"{rel_module(src_path, target)}\";")
open(src_path, "w").write("\n".join(new_imports) + "\n" + remaining_body)
# names used in moved files that remain in source must be exported from source
src_new = open(src_path).read()
for target, items in by_target.items():
    body = "\n".join(b for _, b in items)
    for n in ranges:
        if n not in moved and uses(body, n):
            src_new = re.sub(r"^((?:async )?(?:function|const|type|interface|class) " + re.escape(n) + r"\b)", r"export \1", src_new, flags=re.M)
open(src_path, "w").write(src_new)
print("moved", list(moved))
