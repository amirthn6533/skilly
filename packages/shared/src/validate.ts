// Bundle validation — BLOCKING checks run at ingest (hosted upload / pointer mirror).
// A failed validation rejects the bundle. SKILLY_SPEC.md §6, §9 (validation blocks;
// security scans are advisory). Pure + dependency-free so it runs anywhere.

export interface BundleEntry {
  path: string; // repo-relative, forward slashes
  bytes: Uint8Array;
}

export interface ValidateOptions {
  skillSlug: string;
  /** max total bundle size; default ~10 MB (§9) */
  maxBytes?: number;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

/** Minimum decompression headroom above the configured upload limit, so a within-limit bundle
 *  whose UNCOMPRESSED content is a little larger isn't pre-rejected (and small limits keep room). */
export const BUNDLE_CONTENT_FLOOR_BYTES = 20 * 1024 * 1024;

/**
 * The effective cumulative-content cap for extracting/validating a bundle, given the platform's
 * configured `max_bundle_bytes`. Used identically at upload (web), download (web), publish + mirror
 * (worker) so a bundle accepted at upload is never rejected by a stricter cap later. §6.
 */
export function bundleContentCap(configuredMaxBytes: number): number {
  return Math.max(configuredMaxBytes, BUNDLE_CONTENT_FLOOR_BYTES);
}

// Executables/binaries blocked by default (§9). Extension-based allowlist-by-exclusion.
const DISALLOWED_EXT = new Set([
  "exe", "dll", "so", "dylib", "bin", "o", "a", "class", "jar", "msi", "apk", "dmg", "deb", "rpm",
]);

/**
 * The ONE safe-relative-path rule for bundle entry names (SKILLY_SPEC.md §6 *Safe entry paths*,
 * §22): non-empty; no control bytes (0x00–0x1f, 0x7f — so no newline, tab or NUL); no backslash;
 * no leading `/`; no empty, `.` or `..` segment. Applied by `validateBundle` at every ingest, by the
 * worker's git tree writer (`writeTree`), and — plus a length cap — by the MCP resource path reader
 * (`isSafeBundlePath`). A name that fails it could otherwise terminate a `git mktree` record early
 * and inject a symlink/gitlink entry into a served repo.
 */
export function isSafeRelativePath(path: string): boolean {
  if (typeof path !== "string" || path === "") return false;
  if (path.startsWith("/") || path.includes("\\")) return false;
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  return !path.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}

function leadingIndent(line: string): number {
  let n = 0;
  while (n < line.length && (line[n] === " " || line[n] === "\t")) n++;
  return n;
}

function stripInlineComment(s: string): string {
  if (s.startsWith('"') || s.startsWith("'")) return s;
  if (s.startsWith("#")) return "";
  const hash = s.indexOf(" #");
  return hash >= 0 ? s.slice(0, hash).trim() : s;
}

function unquoteScalar(s: string): string {
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Extract top-level scalar fields from a SKILL.md YAML frontmatter block in linear time (§22).
 * Tolerates a leading UTF-8 BOM, supports YAML block scalars (`|` and `>`), strips unquoted
 * `#` comments and matching outer quotes, and skips nested indented mappings/lists so keys like
 * `metadata.name` never overwrite top-level fields.
 */
export function parseFrontmatter(md: string): Record<string, string> {
  const text = md.charCodeAt(0) === 0xfeff ? md.slice(1) : md;
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return {};
  const lines = text.split(/\r?\n/);
  let close = -1;
  for (let k = 1; k < lines.length; k++) {
    if (lines[k] === "---") {
      close = k;
      break;
    }
  }
  if (close < 0) return {};

  const out: Record<string, string> = {};
  let i = 1;
  while (i < close) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      i++;
      continue;
    }
    // Nested mappings/lists stay scoped beneath their parent key and never overwrite top-level keys.
    if (line[0] === " " || line[0] === "\t") {
      i++;
      continue;
    }
    const idx = line.indexOf(":");
    if (idx <= 0) {
      i++;
      continue;
    }
    const key = line.slice(0, idx).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(key)) {
      i++;
      continue;
    }
    const val = stripInlineComment(line.slice(idx + 1).trim());
    i++;

    if (/^[|>][+-]?$/.test(val)) {
      const folded = val[0] === ">";
      const parts: string[] = [];
      let blockIndent = -1;
      while (i < close) {
        const bl = lines[i]!;
        if (bl.trim() === "") {
          parts.push("");
          i++;
          continue;
        }
        const ind = leadingIndent(bl);
        if (ind === 0) break;
        if (blockIndent < 0) blockIndent = ind;
        parts.push(bl.slice(Math.min(ind, blockIndent)));
        i++;
      }
      while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
      if (!folded) {
        out[key] = parts.join("\n");
      } else {
        // Build folded output via an array so large block scalars stay strictly O(n) (§22).
        const foldedParts: string[] = [];
        let hasContent = false;
        let endsWithNewline = false;
        for (const p of parts) {
          if (p === "") {
            if (hasContent) {
              foldedParts.push("\n");
              endsWithNewline = true;
            }
          } else if (!hasContent || endsWithNewline) {
            foldedParts.push(p);
            hasContent = true;
            endsWithNewline = false;
          } else {
            foldedParts.push(" ", p);
            endsWithNewline = false;
          }
        }
        out[key] = foldedParts.join("");
      }
      continue;
    }

    out[key] = unquoteScalar(val);
  }
  return out;
}

export function validateBundle(files: BundleEntry[], opts: ValidateOptions): ValidationResult {
  const errors: string[] = [];
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;

  const skillMd = files.find((f) => f.path === "SKILL.md");
  if (!skillMd) {
    errors.push("bundle must contain a top-level SKILL.md");
  } else {
    const fm = parseFrontmatter(new TextDecoder().decode(skillMd.bytes));
    if (!fm.name) errors.push("SKILL.md frontmatter missing required 'name'");
    if (!fm.description) errors.push("SKILL.md frontmatter missing required 'description'");
    if (fm.name && fm.name !== opts.skillSlug) {
      errors.push(`SKILL.md name '${fm.name}' must match the skill slug '${opts.skillSlug}'`);
    }
  }

  let total = 0;
  for (const f of files) {
    total += f.bytes.byteLength;
    const ext = f.path.includes(".") ? f.path.split(".").pop()!.toLowerCase() : "";
    if (DISALLOWED_EXT.has(ext)) errors.push(`disallowed file type: ${f.path}`);
    // §6 *Safe entry paths*: the shared predicate, plus the historical "no `..` anywhere" rule.
    if (f.path.includes("..") || !isSafeRelativePath(f.path)) errors.push(`unsafe path: ${JSON.stringify(f.path)}`);
  }
  if (total > maxBytes) errors.push(`bundle exceeds size limit (${total} > ${maxBytes} bytes)`);

  return { ok: errors.length === 0, errors };
}
