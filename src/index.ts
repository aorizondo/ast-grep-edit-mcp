#!/usr/bin/env node
/**
 * ast-grep-edit-mcp: ast-grep structural search and rewrite as MCP tools, over stdio.
 *
 * Paths are relative to AST_GREP_ROOT, else the directory the client started the server in.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { McpServer } from "@modelcontextprotocol/server"
import { memorySkillFiles, SkillsExtension, type SkillCatalog } from "@modelcontextprotocol/server/ext/skills"
import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { z } from "zod"
import { DEFAULT_SEARCH_LIMIT, edit, search, STRICTNESS_VALUES } from "./astgrep.js"

export const NAME = "ast-grep"
export const VERSION = "0.1.0"

export const INSTRUCTIONS = `ast-grep searches and rewrites code by its syntax tree, not by text.
- ast_grep_search: when the question is about code shape (calls with certain arguments, JSX, declarations, nesting, missing guards, patterns over several lines). Use plain grep for text.
- ast_grep_edit: repo-wide mechanical changes (rename call sites, migrate an API). It returns a diff first; call it again with apply=true to write.
Patterns are code with metavariables: $A one node, $$$ many, $_ without capturing. Example: console.log($$$ARGS) → logger.info($$$ARGS). The skill ast-grep has more patterns.`

const root = () => process.env.AST_GREP_ROOT || process.cwd()

const options = {
  lang: z.string().optional().describe("Language id (ts, tsx, js, py, rust, go, java, csharp...). Inferred from file extensions when omitted."),
  paths: z.array(z.string()).optional().describe("Files or directories relative to the project. Defaults to the whole project."),
  globs: z.array(z.string()).optional().describe("Include/exclude patterns, e.g. `**/*.ts` or `!**/node_modules/**`."),
  strictness: z.enum(STRICTNESS_VALUES).optional().describe("How strictly the pattern must match an AST node (default: smart)."),
}

async function createServerFactory(): Promise<() => McpServer> {
  const skills = await loadSkills()
  return () => {
    const mcp = new McpServer({ name: NAME, version: VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS })
    mcp.registerTool(
      "ast_grep_search",
      {
        title: "Structural code search",
        description:
          "Structural (syntax-aware) code search with ast-grep. Use when the query is about code shape, not text: calls with " +
          "specific arguments, JSX, declarations, nesting, missing guards, or patterns that span lines. The pattern is code with " +
          "metavariables: `console.log($$$ARGS)`, `$A && $A()`, `async function $F($$$) { $$$ }`, `$X.method($A)`. Returns " +
          "matches as file:line:col. Use grep for plain text; use this for structure.",
        inputSchema: z.object({
          pattern: z.string().describe("AST pattern, e.g. `console.log($$$ARGS)`. `$A` one node, `$$$` many, `$_` without capturing."),
          ...options,
          context: z.number().int().min(0).max(10).optional().describe("Lines of context around each match (0-10)."),
          limit: z.number().int().min(1).max(500).optional().describe(`Maximum matches to print (default ${DEFAULT_SEARCH_LIMIT}).`),
        }),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async (args, ctx) => ({ content: [{ type: "text", text: await search(args, root(), ctx.mcpReq.signal) }] }),
    )
    mcp.registerTool(
      "ast_grep_edit",
      {
        title: "Structural multi-file rewrite",
        description:
          "Structural multi-file rewrite with ast-grep. Finds code matching a syntax pattern and replaces it with a rewrite " +
          "template, preserving surrounding formatting. Dry run by default (returns a diff); set apply=true to write. Use for " +
          "repo-wide mechanical refactors (call-site renames, API migrations such as `$A && $A()` -> `$A?.()`), not for " +
          "one-off single-file edits.",
        inputSchema: z.object({
          pattern: z.string().describe("AST pattern to find, e.g. `console.log($$$ARGS)`. Metavariables are reused in the rewrite."),
          rewrite: z.string().describe("Replacement template using the same metavariables, e.g. `logger.info($$$ARGS)`."),
          ...options,
          apply: z.boolean().optional().describe("Write the changes. Default false returns the dry-run diff only."),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
      async (args, ctx) => ({ content: [{ type: "text", text: await edit(args, root(), ctx.mcpReq.signal) }] }),
    )
    skills?.attach(mcp)
    return mcp
  }
}

async function loadSkills(): Promise<SkillCatalog | null> {
  let dir = dirname(fileURLToPath(import.meta.url))
  let skillsDir: string | null = null
  for (let i = 0; i < 4 && !skillsDir; i++) {
    if (existsSync(join(dir, "skills", NAME, "SKILL.md"))) skillsDir = join(dir, "skills")
    dir = dirname(dir)
  }
  if (!skillsDir) return null
  const files: Record<string, string> = {}
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name)
      if (statSync(path).isDirectory()) walk(path)
      else files[relative(skillsDir!, path).split("\\").join("/")] = readFileSync(path, "utf8")
    }
  }
  walk(skillsDir)
  try {
    return await SkillsExtension.load(memorySkillFiles(files), { onWarning: () => undefined })
  } catch {
    return null
  }
}

const handle = serveStdio(await createServerFactory(), {
  onerror: (error) => process.stderr.write(`ast-grep-edit-mcp: ${error.message}\n`),
})
const stop = async () => {
  await handle.close?.()
  process.exit(0)
}
process.on("SIGINT", () => void stop())
process.on("SIGTERM", () => void stop())
process.stdin.on("end", () => void stop())
