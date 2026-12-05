// The build under Node over stdio, against a temporary project: tools, instructions, skill,
// search (matches, no matches, bad pattern input), edit (dry run, then apply).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"

const root = new URL("..", import.meta.url).pathname
const project = mkdtempSync(join(tmpdir(), "astgrep-mcp-"))
writeFileSync(join(project, "a.ts"), "console.log('a', 1)\nconst f = (cb) => cb && cb()\n")
writeFileSync(join(project, "b.ts"), "export function g() {\n  console.log('b')\n}\n")
let failed = 0
const check = (name, ok, detail) => {
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 500)}`}`)
  if (!ok) failed++
}
const text = (result) => result.content.map((part) => part.text).join("\n")

for (const era of ["modern", "legacy"]) {
  console.log(era)
  const client = new Client({ name: "smoke", version: "1" }, { versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" } })
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, "dist/src/index.js")], cwd: project, stderr: "ignore" }))
    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort()
    check("tools and instructions", tools.join() === "ast_grep_edit,ast_grep_search" && /apply=true/.test(client.getInstructions() ?? ""), tools)
    if (era === "modern") check("skill ast-grep", JSON.stringify(await new SkillsClient(client).list()).includes("ast-grep"))
    const found = text(await client.callTool({ name: "ast_grep_search", arguments: { pattern: "console.log($$$ARGS)", lang: "ts" } }))
    check("search finds both calls", /Found 2 matches/.test(found) && found.includes("a.ts:1:1") && found.includes("b.ts:2:3"), found)
    const none = text(await client.callTool({ name: "ast_grep_search", arguments: { pattern: "notThere($A)", lang: "ts" } }))
    check("no matches is a normal answer", /^No matches/.test(none), none)
    if (era === "modern") {
      const preview = text(await client.callTool({ name: "ast_grep_edit", arguments: { pattern: "$A && $A()", rewrite: "$A?.()", lang: "ts" } }))
      check("edit previews without writing", /Dry run: 1 file would change/.test(preview) && readFileSync(join(project, "a.ts"), "utf8").includes("cb && cb()"), preview)
      const applied = text(await client.callTool({ name: "ast_grep_edit", arguments: { pattern: "$A && $A()", rewrite: "$A?.()", lang: "ts", apply: true } }))
      check("apply writes", readFileSync(join(project, "a.ts"), "utf8").includes("cb?.()"), applied)
    }
  } catch (error) {
    check(`no exceptions: ${error?.stack ?? error}`, false)
  } finally {
    await client.close().catch(() => undefined)
  }
}
rmSync(project, { recursive: true, force: true })
console.log(failed ? `${failed} failed` : "all ok")
process.exit(failed ? 1 : 0)
