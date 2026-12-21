# SPDX-License-Identifier: LicenseRef-KickSide-Community-1.0
from pathlib import Path
import subprocess
import tempfile
import unittest

import text_inks

SOURCES = [":(glob)**/ui/src/**"]


class TextColourTest(unittest.TestCase):
    def found(self, source, **options):
        return [token for _, token in text_inks.text_colours(source, text_inks.aliases_of(source, options.get("page", False)), **options)]

    def test_a_fill_on_text_is_named(self):
        for source in (".err { color: var(--p-danger-600, var(--p-danger-500)); }", ".a svg, .a strong { color: var(--p-warn-500) }",
                       '<p class="x" style="color: var(--p-danger-500)">', ".ok:hover { color: var(--p-success-hover-color); }",
                       ".ok { color: var(--p-success); }", ".err { color: var(--p-danger-700); }",
                       ".ok { color: color-mix(in srgb, var(--p-success-500) 50%, var(--p-text-color)); }"):
            self.assertEqual(1, len(self.found(source)), source)

    def test_an_ink_a_graphic_and_a_fill_pass(self):
        for source in (".err { color: var(--kx-ink-danger); }", ".a > svg { color: var(--p-warn-500); }", ".km-ico.error { color: var(--p-danger-500); }",
                       ".b { background-color: var(--p-danger-500); border-color: var(--p-danger-700); }",
                       ".b { color: var(--p-danger-contrast-color); }", "/* color: var(--p-danger-500) */"):
            self.assertEqual([], self.found(source), source)

    def test_a_fill_behind_a_module_alias_is_named(self):
        source = ":host { --rd: var(--p-danger-500); --ok: var(--kx-ink-success); } .a { color: var(--rd); } .b { color: var(--ok); }"
        self.assertEqual(["--rd"], self.found(source))

    def test_a_page_without_the_kit_takes_the_theme_ink(self):
        self.assertEqual([], self.found(".err { color: var(--p-danger-700); }", page=True))
        self.assertEqual(["--p-danger-600"], self.found(".err { color: var(--p-danger-600); }", page=True))
        self.assertEqual(["--kx-ink-danger"], self.found(".err { color: var(--kx-ink-danger); }", page=True))


class RepositoryTest(unittest.TestCase):
    def check(self, files, **options):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as directory:
            root = Path(directory).resolve()
            subprocess.run(["git", "init", "-q"], cwd=root, check=True)
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text, encoding="utf-8")
            subprocess.run(["git", "add", "-A"], cwd=root, check=True)
            return text_inks.check(root, SOURCES, **options)

    ENTRY = "import css from './styles.css?inline'\n"

    def test_the_line_and_the_ink_to_use_are_reported(self):
        _, problems = self.check({"mail/ui/src/styles.css": ".a { }\n.err { color: var(--p-danger-500); }\n"})
        self.assertEqual(["mail/ui/src/styles.css:2: text takes --p-danger-500; use --kx-ink-<severity>"], problems)

    def test_an_entry_that_uses_an_ink_brings_the_tokens(self):
        ink = ".err { color: var(--kx-ink-danger); }"
        _, problems = self.check({"mail/ui/src/index.ts": self.ENTRY, "mail/ui/src/styles.css": ink})
        self.assertEqual(1, len(problems))
        self.assertIn("mail/ui/src/index.ts: mail/ui/src/styles.css", problems[0])
        with_tokens = f'@import "{text_inks.TOKENS}";\n{ink}'
        self.assertEqual([], self.check({"mail/ui/src/index.ts": self.ENTRY, "mail/ui/src/styles.css": with_tokens})[1])

    def test_imports_are_followed_through_partials_and_aliases(self):
        files = {
            "mail/ui/src/index.ts": self.ENTRY,
            "mail/ui/src/styles.css": '@import "@shared/app/field.css";\n@import "./base.css";\n',
            "mail/ui/src/base.css": "/* @import \"@kickside/ui-kit/kx-tokens.css\"; */",
            "shared/ui/src/app/field.css": ".err { color: var(--kx-ink-danger); }",
        }
        aliases = {"@shared/": "shared/ui/src/"}
        self.assertEqual(1, len(self.check(files, aliases=aliases)[1]))
        files["mail/ui/src/base.css"] = f'@import "{text_inks.TOKENS}";'
        self.assertEqual([], self.check(files, aliases=aliases)[1])

    def test_an_alias_belongs_to_its_own_module(self):
        files = {"a/ui/src/styles.css": ":host { --tone: var(--p-danger-500); }", "b/ui/src/styles.css": ".x { color: var(--tone); }"}
        self.assertEqual([], self.check(files)[1])
        files["a/ui/src/app/list.css"] = ".x { color: var(--tone); }"
        self.assertEqual(1, len(self.check(files)[1]))

    def test_sources_that_match_nothing_are_counted_as_none(self):
        self.assertEqual((0, []), self.check({"README.md": "text"}))


if __name__ == "__main__":
    unittest.main()
