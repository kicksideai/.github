#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-KickSide-Community-1.0
"""Severity text takes an ink, never a fill.

A severity's own steps (--p-danger-500 and its neighbours) are fills: as text they fall under 4.5:1 in one
colour scheme or the other. The ui-kit derives one ink per severity from the app's own colour, readable on
every surface in both schemes: --kx-ink-<severity>, declared in @kickside/ui-kit/kx-tokens.css. A stylesheet
that uses an ink without those tokens draws the text in the inherited colour, so every entry must bring them.
A graphic needs 3:1 and may take a fill: a rule whose selectors all end in an svg or a class ending in "-ico"
or "-icon".
"""
from __future__ import annotations

import os
from pathlib import Path
import re
import subprocess
import sys

STYLED = {".css", ".vue", ".html", ".jet"}
SCRIPTS = {".ts", ".js", ".mjs", ".vue"}
KIT = "@kickside/ui-kit/"
TOKENS = KIT + "kx-tokens.css"
COMMENT = re.compile(r"/\*.*?\*/|<!--.*?-->", re.S)
SEVERITY = r"--p-(?:danger|success|warn|info|help)"
FILL = SEVERITY + r"(?:-(?:400|500|600|color|hover-color|active-color))?"
THEME_INK = SEVERITY + r"-700"
KIT_INK = r"--kx-ink-[a-z]+"
COLOR = re.compile(r"(?<![\w-])color\s*:\s*var\(\s*(--[\w-]+)\s*[,)]")
MIX = re.compile(r"(?<![\w-])color\s*:\s*color-mix\([^;{}]*?(" + SEVERITY + r"[\w-]*)\)[^;{}]*?var\(--p-text-color\)")
ALIAS = re.compile(r"(?<![\w-])(--(?!p-)[\w-]+)\s*:\s*var\(\s*(--p-[\w-]+)\s*[,)]")
GRAPHIC = re.compile(r"(?:^|[\s>+~])svg$|\.[\w-]*-(?:ico|icon)(?:\.[\w-]+)*$")
CSS_IMPORT = re.compile(r"^\s*@import\s+(?:url\(\s*)?[\"']([^\"']+)[\"']", re.M)
SCRIPT_IMPORT = re.compile(r"\bimport\s+(?:[\w$]+\s+from\s+)?[\"']([^\"']+\.css)(?:\?[\w&=]+)?[\"']")


def refused(page):
    """The tokens text may not take: the fills, and the ink of the other side. A page without the ui-kit has no
    --kx-ink-*; a module does not depend on the theme's 700 step."""
    return re.compile(f"(?:{FILL}|{KIT_INK if page else THEME_INK})")


def selectors_of(source, at):
    """The selectors of the rule around a declaration, or an empty list for an inline style."""
    opened = source.rfind("{", 0, at)
    if source.rfind('style="', 0, at) > opened:
        return []
    start = max(source.rfind(mark, 0, opened) for mark in "{};")
    return [part.strip() for part in source[start + 1:opened].rsplit(">\n", 1)[-1].split(",")]


def aliases_of(source, page=False):
    """A module's own names for a refused token; text that reads one takes that colour."""
    return {name for name, token in ALIAS.findall(COMMENT.sub("", source)) if refused(page).fullmatch(token)}


def text_colours(source, aliases=frozenset(), page=False):
    """Line and token of every text colour that is not an ink."""
    source = COMMENT.sub(lambda match: re.sub(r"[^\n]", " ", match[0]), source).replace("<style", "}style")
    for match in sorted([*COLOR.finditer(source), *MIX.finditer(source)], key=lambda found: found.start()):
        if match[1] not in aliases and not refused(page).fullmatch(match[1]):
            continue
        selectors = selectors_of(source, match.start())
        if selectors and all(GRAPHIC.search(selector) for selector in selectors):
            continue
        yield source.count("\n", 0, match.start()) + 1, match[1]


def listed(root, pathspecs):
    if not pathspecs:
        return []
    found = subprocess.run(["git", "ls-files", "-z", "--", *pathspecs], cwd=root, check=True, capture_output=True, text=True)
    return [name for name in found.stdout.split("\0") if name and (root / name).is_file()]


def module_of(name):
    """The files that share one set of aliases: everything beside or under the same src directory."""
    parts = Path(name).parts
    return parts[:len(parts) - parts[::-1].index("src")] if "src" in parts[:-1] else parts[:-1]


class Stylesheets:
    """The stylesheets an entry pulls in, followed through @import."""

    def __init__(self, root, aliases):
        self.root, self.aliases = root, aliases

    def locate(self, importer, target):
        for prefix, directory in self.aliases.items():
            if target.startswith(prefix):
                return self.root / directory / target[len(prefix):]
        if target.startswith("@/"):
            parts = importer.parts
            return Path(*parts[:len(parts) - parts[::-1].index("src")], target[2:]) if "src" in parts else None
        return Path(os.path.normpath(importer.parent / target)) if target.startswith(".") else None

    def closure(self, importer, targets, seen=None):
        """Files reached from the imports, and whether the ui-kit's tokens are among them."""
        seen = {} if seen is None else seen
        tokens = False
        for target in targets:
            tokens |= target == TOKENS
            path = self.locate(importer, target)
            if path is None or path in seen or not path.is_file():
                continue
            seen[path] = COMMENT.sub("", path.read_text(encoding="utf-8"))
            tokens |= self.closure(path, CSS_IMPORT.findall(seen[path]), seen)[1]
        return seen, tokens


def entries_without_tokens(root, names, aliases):
    """Scripts whose stylesheets use an ink while none of them imports the ui-kit's tokens."""
    sheets = Stylesheets(root, aliases)
    for name in names:
        path = root / name
        if path.suffix not in SCRIPTS or re.search(r"\.(?:spec|test)\.\w+$", name):
            continue
        targets = SCRIPT_IMPORT.findall(path.read_text(encoding="utf-8"))
        files, tokens = sheets.closure(path, targets)
        using = sorted(str(file.relative_to(root)) for file, source in files.items() if "var(--kx-ink-" in source)
        if using and not tokens:
            yield name, using


def check(root, sources, page_sources=(), aliases=None):
    problems = []
    modules = listed(root, sources)
    pages = set(listed(root, page_sources))
    groups = {}
    for name in sorted({*modules, *pages}):
        if Path(name).suffix in STYLED:
            groups.setdefault((module_of(name), name in pages), []).append((name, (root / name).read_text(encoding="utf-8")))
    for (_, page), files in groups.items():
        known = set().union(*(aliases_of(source, page) for _, source in files))
        ink = "--p-<severity>-700" if page else "--kx-ink-<severity>"
        for name, source in files:
            problems += [f"{name}:{line}: text takes {token}; use {ink}" for line, token in text_colours(source, known, page)]
    for name, using in entries_without_tokens(root, [name for name in modules if name not in pages], aliases or {}):
        problems.append(f"{name}: {', '.join(using)} use an ink; import \"{TOKENS}\" in the entry's stylesheet")
    return len(groups), problems


def lines(name):
    return [line.strip() for line in os.environ.get(name, "").splitlines() if line.strip()]


def main():
    aliases = dict(line.split("=", 1) for line in lines("INKS_ALIASES"))
    groups, problems = check(Path(os.environ.get("INKS_ROOT", ".")).resolve(), lines("INKS_SOURCES"), lines("INKS_PAGE_SOURCES"), aliases)
    if not groups:
        problems.append("no stylesheet matches the sources; correct the pathspecs")
    for problem in problems:
        print(problem, file=sys.stderr)
    print(f"text colours: {groups} modules, {len(problems)} problems")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
