#!/usr/bin/env node
// slop-scan.mjs <repo> [--base <ref>] — cheap first-pass review of an implementer's uncommitted
// diff. Flags the cutting-corners patterns weak models produce so the orchestrator reads only
// the suspicious hunks instead of the whole diff. Exit 1 when any HIGH finding exists.
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

const repo = process.argv[2] || ".";
const bi = process.argv.indexOf("--base");
const base = bi > 0 ? process.argv[bi + 1] : "HEAD";
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", maxBuffer: 64 << 20 });

const isTest = (f) => /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[jt]sx?$|_test\.(py|go)$|test_.*\.py$/.test(f);
const isFixture = (f) => /(fixtures?|seed|mocks?|__mocks__|stories)\b/i.test(f);
const isCode = (f) => /\.(m?[jt]sx?|py|go|rs|vue|svelte|astro|java|kt|cs|php|rb)$/.test(f);

const RULES = [
  { sev: "HIGH", id: "skipped-test", re: /\b(it|test|describe)\.(skip|only)\(|\bx(it|describe)\(|@pytest\.mark\.skip|t\.Skip\(/, when: isTest },
  { sev: "HIGH", id: "tautology-assert", re: /expect\((true|false|1|0|null|undefined|['"][^'"]*['"])\)\.(toBe|toEqual)\(|assert\s+True\b|assertTrue\(True\)/, when: isTest },
  { sev: "HIGH", id: "special-case-input", re: /if\s*\(?.*(===?|==)\s*['"](test|demo|example|foo|bar|sample|mock)[^'"]*['"]/i, when: (f) => !isTest(f) },
  { sev: "HIGH", id: "empty-catch", re: /catch\s*(\([^)]*\))?\s*\{\s*\}|except[^:]*:\s*pass\b/ },
  { sev: "HIGH", id: "ts-suppress", re: /@ts-(ignore|nocheck)|eslint-disable(?!-next-line\s+\S+\s+--)/ },
  { sev: "MED", id: "any-type", re: /:\s*any\b|as\s+any\b|<any>/ },
  { sev: "MED", id: "stub-left", re: /\b(TODO|FIXME|XXX|HACK)\b|not implemented|lorem ipsum|placeholder/i, when: (f) => !isTest(f) },
  { sev: "MED", id: "hardcoded-url-secret", re: /https?:\/\/(localhost|127\.0\.0\.1)[:/]|(api[_-]?key|secret|password)\s*[:=]\s*['"][^'"]{6,}/i, when: (f) => !isTest(f) && !/\.env\.example$/.test(f) },
  { sev: "LOW", id: "console-log", re: /console\.(log|debug)\(|\bprint\(/, when: (f) => !isTest(f) },
];

const files = new Set();
const added = {};
const removedAsserts = {};
let cur = null;
const diff = git("diff", base, "--unified=0", "--no-color");
for (const line of diff.split("\n")) {
  if (line.startsWith("+++ b/")) { cur = line.slice(6); files.add(cur); continue; }
  if (line.startsWith("+++ ")) { cur = null; continue; }
  if (!cur) continue;
  if (line.startsWith("+") && !line.startsWith("+++")) (added[cur] ||= []).push(line.slice(1));
  if (line.startsWith("-") && isTest(cur) && /\b(expect|assert)/.test(line)) removedAsserts[cur] = (removedAsserts[cur] || 0) + 1;
}
for (const f of git("ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean)) {
  files.add(f);
  try { added[f] = readFileSync(join(repo, f), "utf8").split("\n"); } catch {}
}

const out = [];
for (const [f, lines] of Object.entries(added)) {
  if (!isCode(f)) continue;
  lines.forEach((l, i) => {
    for (const r of RULES) if ((!r.when || r.when(f)) && r.re.test(l)) out.push([r.sev, r.id, f, l.trim().slice(0, 110)]);
  });
  // inline static data: many object-literal rows with data-ish keys outside fixtures/tests
  const rows = lines.filter((l) => /^\s*\{\s*["']?(id|name|title|email|price|label|avatar|username)["']?\s*:/.test(l)).length;
  if (rows >= 4 && !isTest(f) && !isFixture(f)) out.push(["HIGH", "inline-static-data", f, `${rows} object-literal data rows in app code`]);
  const p = join(repo, f);
  if (existsSync(p) && statSync(p).isFile()) {
    const n = readFileSync(p, "utf8").split("\n").length;
    if (n > 300) out.push(["MED", "file-too-long", f, `${n} lines`]);
  }
}
for (const [f, n] of Object.entries(removedAsserts)) out.push(["HIGH", "assertions-removed", f, `${n} assertion lines deleted`]);
const testFiles = [...files].filter(isTest).length;
const codeFiles = [...files].filter((f) => isCode(f) && !isTest(f)).length;
if (codeFiles > 0 && testFiles === 0) out.push(["MED", "no-tests-touched", "-", `${codeFiles} code files changed, 0 test files`]);

const order = { HIGH: 0, MED: 1, LOW: 2 };
out.sort((a, b) => order[a[0]] - order[b[0]]);
console.log(`slop-scan: ${files.size} files, ${out.filter((o) => o[0] === "HIGH").length} HIGH, ${out.filter((o) => o[0] === "MED").length} MED, ${out.filter((o) => o[0] === "LOW").length} LOW`);
for (const o of out.slice(0, 60)) console.log(`${o[0].padEnd(4)} ${o[1].padEnd(20)} ${o[2]}  | ${o[3]}`);
if (out.length > 60) console.log(`… ${out.length - 60} more`);
process.exitCode = out.some((o) => o[0] === "HIGH") ? 1 : 0;
