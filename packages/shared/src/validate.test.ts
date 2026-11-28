import { test } from "node:test";
import assert from "node:assert/strict";
import { validateBundle, parseFrontmatter, isSafeRelativePath, type BundleEntry } from "./validate.js";

const enc = (s: string) => new TextEncoder().encode(s);
const skillMd = (name: string, desc = "d") => enc(`---\nname: ${name}\ndescription: ${desc}\n---\n# x\n`);

test("parses frontmatter name/description", () => {
  const fm = parseFrontmatter("---\nname: pdf-tools\ndescription: \"work with pdfs\"\n---\nbody");
  assert.equal(fm.name, "pdf-tools");
  assert.equal(fm.description, "work with pdfs");
});

test("parseFrontmatter resists ReDoS on adversarial lines (js/polynomial-redos)", () => {
  const evilLine = "-:" + " ".repeat(200_000);
  const md = `---\n${evilLine}\nname: ok\n---\nbody`;
  const start = Date.now();
  const fm = parseFrontmatter(md);
  assert.ok(Date.now() - start < 1000, "parseFrontmatter must run in linear time on adversarial input");
  assert.equal(fm.name, "ok");
});

test("parseFrontmatter supports folded (>, >-) and literal (|, |-) YAML block scalars", () => {
  const md = [
    "---",
    "name: pdf-tools",
    "description: >- # folded description",
    "  Extract tables and text",
    "  Note: preserves column layout.",
    "",
    "  Works across scanned PDFs.",
    "usage_examples: |-",
    "  Extract all tables from report.pdf",
    "  Convert invoice.pdf to CSV",
    "---",
    "# PDF Tools",
  ].join("\n");
  const fm = parseFrontmatter(md);
  assert.equal(fm.name, "pdf-tools");
  assert.equal(
    fm.description,
    "Extract tables and text Note: preserves column layout.\nWorks across scanned PDFs.",
  );
  assert.equal(fm.usage_examples, "Extract all tables from report.pdf\nConvert invoice.pdf to CSV");
  assert.equal(fm.Note, undefined, "indented colon inside block scalar must not become a top-level key");
  assert.deepEqual(validateBundle([{ path: "SKILL.md", bytes: enc(md) }], { skillSlug: "pdf-tools" }), {
    ok: true,
    errors: [],
  });
});

test("parseFrontmatter returns empty string for empty block scalars so missing description still fails", () => {
  const md = "---\nname: pdf-tools\ndescription: >-\n\nversion: 1.0.0\n---\n";
  const fm = parseFrontmatter(md);
  assert.equal(fm.description, "");
  assert.equal(fm.version, "1.0.0");
  const r = validateBundle([{ path: "SKILL.md", bytes: enc(md) }], { skillSlug: "pdf-tools" });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /description/.test(e)));
});

test("parseFrontmatter ignores nested mappings so metadata keys do not overwrite top-level fields", () => {
  const md = [
    "---",
    "name: pdf-tools",
    "description: Work with PDFs",
    "version: 2.0.0",
    "metadata: # nested block",
    "  name: Internal PDF Helper",
    "  description: Nested helper description",
    "  version: 0.1.0",
    "tags:",
    "  - pdf",
    "  - name: nested-list-item",
    "---",
  ].join("\n");
  const fm = parseFrontmatter(md);
  assert.equal(fm.name, "pdf-tools");
  assert.equal(fm.description, "Work with PDFs");
  assert.equal(fm.version, "2.0.0");
  assert.deepEqual(validateBundle([{ path: "SKILL.md", bytes: enc(md) }], { skillSlug: "pdf-tools" }), {
    ok: true,
    errors: [],
  });

  const missingTopLevel = [
    "---",
    "description: Work with PDFs",
    "metadata:",
    "  name: pdf-tools",
    "---",
  ].join("\n");
  const rejected = validateBundle([{ path: "SKILL.md", bytes: enc(missingTopLevel) }], { skillSlug: "pdf-tools" });
  assert.equal(rejected.ok, false);
  assert.ok(rejected.errors.some((e) => /missing required 'name'/.test(e)));
});

test("parseFrontmatter tolerates leading UTF-8 BOM, CRLF, comments, and matched quotes", () => {
  const md = [
    "\uFEFF---",
    "# author: ignored comment line",
    "name: 'pdf-tools'",
    "description: 'Say \"hello\" to PDFs' # trailing comment ignored? preserved inside quotes",
    "version: 1.2.3 # inline comment",
    "icon: \"assets/icon.png",
    "---",
    "# Body",
  ].join("\r\n");
  const fm = parseFrontmatter(md);
  assert.equal(fm.author, undefined);
  assert.equal(fm.name, "pdf-tools");
  assert.equal(fm.version, "1.2.3");
  assert.equal(fm.icon, '"assets/icon.png', "unmatched leading quote must not be silently stripped");
  assert.deepEqual(validateBundle([{ path: "SKILL.md", bytes: enc(md) }], { skillSlug: "pdf-tools" }), {
    ok: true,
    errors: [],
  });

  const quoted = parseFrontmatter("---\nname: pdf-tools\ndescription: 'Say \"hello\" # keep'\n---\n");
  assert.equal(quoted.description, 'Say "hello" # keep');
});

test("parseFrontmatter handles large indented blocks and block scalars in linear time", () => {
  const nested = Array.from({ length: 10_000 }, (_, i) => `  key_${i}: val_${i}`).join("\n");
  const folded = Array.from({ length: 10_000 }, (_, i) => `  line ${i}: detail`).join("\n");
  const md = `---\nname: big\nmetadata:\n${nested}\ndescription: >-\n${folded}\n---\nbody`;
  const start = Date.now();
  const fm = parseFrontmatter(md);
  assert.ok(Date.now() - start < 1000, "large nested/multiline frontmatter must parse in linear time");
  assert.equal(fm.name, "big");
  assert.equal(fm.key_0, undefined);
  assert.ok(fm.description?.startsWith("line 0: detail"));
});

test("valid bundle passes", () => {
  const files: BundleEntry[] = [
    { path: "SKILL.md", bytes: skillMd("pdf") },
    { path: "scripts/run.sh", bytes: enc("echo hi\n") },
  ];
  assert.deepEqual(validateBundle(files, { skillSlug: "pdf" }), { ok: true, errors: [] });
});

test("missing SKILL.md fails", () => {
  const r = validateBundle([{ path: "readme.txt", bytes: enc("x") }], { skillSlug: "pdf" });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /SKILL\.md/.test(e)));
});

test("name must match slug", () => {
  const r = validateBundle([{ path: "SKILL.md", bytes: skillMd("other") }], { skillSlug: "pdf" });
  assert.ok(r.errors.some((e) => /must match the skill slug/.test(e)));
});

test("missing required frontmatter fields", () => {
  const r = validateBundle([{ path: "SKILL.md", bytes: enc("---\nname: pdf\n---\n") }], { skillSlug: "pdf" });
  assert.ok(r.errors.some((e) => /description/.test(e)));
});

test("disallowed binary + traversal + size", () => {
  const big = new Uint8Array(11 * 1024 * 1024);
  const r = validateBundle(
    [
      { path: "SKILL.md", bytes: skillMd("pdf") },
      { path: "evil.exe", bytes: enc("MZ") },
      { path: "../escape.txt", bytes: enc("x") },
      { path: "big.dat", bytes: big },
    ],
    { skillSlug: "pdf" },
  );
  assert.ok(r.errors.some((e) => /disallowed file type/.test(e)));
  assert.ok(r.errors.some((e) => /unsafe path/.test(e)));
  assert.ok(r.errors.some((e) => /size limit/.test(e)));
});

test("entry names that could inject git tree records are unsafe paths (§6 safe entry paths, §22)", () => {
  // The exact V2 shape: a newline ends the `git mktree` record and the rest reads as a 120000
  // symlink entry — refused at ingest, long before the worker ever writes a tree.
  const injected = "notes.md\n120000 blob e69de29bb2d1d6434b8b29ae775ad8c2e48c5391\tscripts";
  const r = validateBundle(
    [
      { path: "SKILL.md", bytes: skillMd("pdf") },
      { path: injected, bytes: enc("x") },
      { path: "docs\\notes.md", bytes: enc("x") },
      { path: "a\tb.md", bytes: enc("x") },
      { path: "/abs.md", bytes: enc("x") },
      { path: "./rel.md", bytes: enc("x") },
      { path: "a//b.md", bytes: enc("x") },
    ],
    { skillSlug: "pdf" },
  );
  assert.equal(r.ok, false);
  const unsafe = r.errors.filter((e) => /^unsafe path/.test(e));
  assert.equal(unsafe.length, 6, unsafe.join(" | "));
  assert.ok(unsafe.some((e) => e.includes("\\n120000")), "the control character is shown escaped, not raw");
});

test("isSafeRelativePath: plain nested names pass; control bytes, backslash, leading slash and dot segments fail", () => {
  for (const ok of ["SKILL.md", "scripts/run.sh", "docs/read me.md", "a.b/c-d_e.txt", "ünïcödé/файл.md"]) {
    assert.equal(isSafeRelativePath(ok), true, ok);
  }
  for (const bad of ["", "/x", "a\\b", "a\nb", "a\rb", "a\tb", "a\0b", "a\x7fb", ".", "..", "a/..", "a/./b", "a//b", "a/"]) {
    assert.equal(isSafeRelativePath(bad), false, JSON.stringify(bad));
  }
});
