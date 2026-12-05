/**
 * ast-grep runner: structural search and multi-file rewrite through the local `ast-grep` binary,
 * run directly (no shell), asking for compact JSON, with timeouts and truncated output. Ported
 * from opencode-ast-grep by Don Bowman (MIT): https://github.com/donbowman/opencode-ast-grep
 */

import { execFileSync, spawn } from "node:child_process"

export const MAX_OUTPUT_CHARS = 50_000
export const DEFAULT_SEARCH_LIMIT = 80
export const SEARCH_TIMEOUT_MS = 20_000
export const EDIT_TIMEOUT_MS = 30_000
export const STRICTNESS_VALUES = ["cst", "smart", "ast", "relaxed", "signature", "template"] as const

export interface Options {
  readonly lang?: string
  readonly paths?: readonly string[]
  readonly globs?: readonly string[]
  readonly strictness?: string
}

export interface SearchInput extends Options {
  readonly pattern: string
  readonly context?: number
  readonly limit?: number
}

export interface EditInput extends Options {
  readonly pattern: string
  readonly rewrite: string
  readonly apply?: boolean
}

// ---------------------------------------------------------------------------
// Binary discovery: AST_GREP_BIN, else `ast-grep`, else `sg` (only if it really is ast-grep:
// Linux also ships `sg` as setgroups(1)).
// ---------------------------------------------------------------------------

let binCache: string | null | undefined

export function findBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  if (binCache !== undefined) return binCache
  const explicit = (env.AST_GREP_BIN ?? "").trim()
  const candidates = explicit ? [{ command: explicit, verify: false }] : [{ command: "ast-grep", verify: true }, { command: "sg", verify: true }]
  for (const candidate of candidates) {
    try {
      const out = execFileSync(candidate.command, ["--version"], { encoding: "utf8", timeout: 5_000, windowsHide: true })
      if (!candidate.verify || /^ast-grep\s/i.test(String(out).trim())) return (binCache = candidate.command)
    } catch {
      // next candidate
    }
  }
  return (binCache = null)
}

export function binaryMissingMessage(): string {
  return (
    "ast-grep was not found on PATH. Install it (`pip install ast-grep-cli`, `npm i -g @ast-grep/cli`, " +
    "`cargo install ast-grep --locked`, or `brew install ast-grep`) or point AST_GREP_BIN at the binary."
  )
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export async function search(input: SearchInput, cwd: string, signal?: AbortSignal): Promise<string> {
  const pattern = input.pattern.trim()
  if (!pattern) return "ast_grep_search: `pattern` is required, e.g. `console.log($$$ARGS)` or `$A && $A()`."
  const bin = findBinary()
  if (!bin) return binaryMissingMessage()

  const contextLines = clamp(input.context, 0, 10, 0)
  const args = ["run", "-p", pattern, ...optionArgs(input)]
  if (contextLines > 0) args.push("--context", String(contextLines))
  args.push("--json=compact", ...targetArgs(input))

  const result = await run(bin, args, cwd, SEARCH_TIMEOUT_MS, signal)
  if (result.spawnError) return `ast-grep failed to start: ${result.spawnError}`
  if (result.timedOut) return `ast-grep search timed out after ${SEARCH_TIMEOUT_MS / 1000}s; narrow the paths or pattern.`
  if (result.code > 1) return `ast-grep exited with code ${result.code}.\n${truncate(result.stderr.trim() || result.stdout.trim(), 2_000)}`

  let matches: Array<Record<string, any>> = []
  try {
    const parsed = JSON.parse(result.stdout.trim() || "[]")
    if (Array.isArray(parsed)) matches = parsed
  } catch {
    return clampOutput(result.stdout.trim() || "ast-grep returned no parseable output.")
  }

  const warnings = result.stderr.trim()
  const scope = input.lang ? ` (lang: ${input.lang})` : ""
  if (matches.length === 0)
    return (
      `No matches for \`${pattern}\`${scope}.\n` +
      "ast-grep matches whole syntax nodes: try the bare and qualified forms, add `$$$` to absorb nodes, " +
      "or set `lang`." +
      (warnings ? `\nWarning: ${truncate(warnings, 500)}` : "")
    )

  const limit = clamp(input.limit, 1, 500, DEFAULT_SEARCH_LIMIT)
  const lines = matches.slice(0, limit).map(formatMatch)
  const more = matches.length > limit ? `\n… ${matches.length - limit} more match(es); narrow with paths/globs or raise limit.` : ""
  return clampOutput(
    `Found ${matches.length} match${matches.length === 1 ? "" : "es"} for \`${pattern}\`${scope}:\n${lines.join("\n")}${more}` +
      (warnings ? `\nWarning: ${truncate(warnings, 500)}` : ""),
  )
}

// ---------------------------------------------------------------------------
// Edit: dry run by default, apply=true writes
// ---------------------------------------------------------------------------

export async function edit(input: EditInput, cwd: string, signal?: AbortSignal): Promise<string> {
  const pattern = input.pattern.trim()
  const rewrite = input.rewrite.trim()
  if (!pattern || !rewrite)
    return "ast_grep_edit: both `pattern` and `rewrite` are required, e.g. pattern `console.log($$$ARGS)` with rewrite `logger.info($$$ARGS)`."
  const bin = findBinary()
  if (!bin) return binaryMissingMessage()

  const options = optionArgs(input)
  const targets = targetArgs(input)
  const preview = await run(bin, ["run", "-p", pattern, "-r", rewrite, ...options, ...targets], cwd, EDIT_TIMEOUT_MS, signal)
  if (preview.spawnError) return `ast-grep failed to start: ${preview.spawnError}`
  if (preview.timedOut) return `ast-grep edit preview timed out after ${EDIT_TIMEOUT_MS / 1000}s; narrow the paths or pattern.`
  if (preview.code > 1) return `ast-grep exited with code ${preview.code}.\n${truncate(preview.stderr.trim() || preview.stdout.trim(), 2_000)}`

  const diff = preview.stdout.trim()
  if (!diff) return `No matches for \`${pattern}\`; nothing to rewrite.${preview.stderr.trim() ? `\nWarning: ${truncate(preview.stderr.trim(), 500)}` : ""}`
  const files = countDiffFiles(preview.stdout)
  const summary = `${files} file${files === 1 ? "" : "s"} would change`
  if (input.apply !== true) return clampOutput(`${diff}\n\nDry run: ${summary}. Pass apply=true to write the changes.`)

  const applied = await run(bin, ["run", "-p", pattern, "-r", rewrite, ...options, "-U", ...targets], cwd, EDIT_TIMEOUT_MS, signal)
  if (applied.spawnError) return `ast-grep failed to start: ${applied.spawnError}`
  if (applied.timedOut) return `ast-grep edit timed out after ${EDIT_TIMEOUT_MS / 1000}s; some changes may or may not have been written.`
  if (applied.code > 1) return `ast-grep exited with code ${applied.code} while applying.\n${truncate(applied.stderr.trim(), 2_000)}`
  // ast-grep writes "Applied N changes" to stderr; stdout stays empty.
  const appliedLine = applied.stdout.match(/^Applied .*$/m)?.[0] ?? applied.stderr.match(/^Applied .*$/m)?.[0] ?? `Applied changes (${summary}).`
  return clampOutput(`${diff}\n\n${appliedLine}`)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function optionArgs(input: Options): string[] {
  const args: string[] = []
  const lang = input.lang?.trim()
  if (lang) args.push("--lang", lang)
  const strictness = input.strictness?.trim()
  if (strictness && (STRICTNESS_VALUES as readonly string[]).includes(strictness)) args.push("--strictness", strictness)
  for (const glob of input.globs ?? []) if (glob.trim()) args.push("--globs", glob.trim())
  return args
}

function targetArgs(input: Options): string[] {
  const paths = (input.paths ?? []).map((path) => path.trim()).filter(Boolean)
  return ["--", ...(paths.length > 0 ? paths : ["."])]
}

function formatMatch(match: Record<string, any>): string {
  const file = typeof match.file === "string" ? match.file : "?"
  const line = Number(match.range?.start?.line ?? 0) + 1
  const column = Number(match.range?.start?.column ?? 0) + 1
  const text = String(match.lines ?? match.text ?? "").split("\n")[0]!.trim()
  return `${file}:${line}:${column}: ${truncate(text, 160)}`
}

/**
 * Files in ast-grep's diff output. File headers are bare paths; every other line is a hunk
 * header (`@@`), a change (`+`/`-`), or a numbered context line (`N N│ ...`).
 */
export function countDiffFiles(diff: string): number {
  let files = 0
  for (const line of diff.split("\n")) {
    if (!line) continue
    if (line.startsWith("@@") || line.startsWith("+") || line.startsWith("-")) continue
    if (line.startsWith(" ") || line.startsWith("\\") || /^\d/.test(line)) continue
    if (line.includes("│")) continue
    files++
  }
  return files
}

interface RunResult {
  code: number
  stdout: string
  stderr: string
  spawnError?: string
  timedOut?: boolean
}

function run(bin: string, args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<RunResult> {
  if (signal?.aborted) return Promise.resolve({ code: -1, stdout: "", stderr: "", spawnError: "cancelled" })
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(bin, args, { cwd, windowsHide: true, signal })
    } catch (error) {
      return resolve({ code: -1, stdout: "", stderr: "", spawnError: String((error as Error)?.message ?? error) })
    }
    const out = new TextDecoder()
    const err = new TextDecoder()
    let stdout = ""
    let stderr = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)
    timer.unref()
    child.stdout?.on("data", (chunk: Uint8Array) => (stdout += out.decode(chunk, { stream: true })))
    child.stderr?.on("data", (chunk: Uint8Array) => (stderr += err.decode(chunk, { stream: true })))
    child.on("error", (error) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout: "", stderr: "", spawnError: error.message })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout: stdout + out.decode(), stderr: stderr + err.decode(), timedOut })
    })
  })
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function clampOutput(text: string): string {
  return text.length <= MAX_OUTPUT_CHARS
    ? text
    : `${text.slice(0, MAX_OUTPUT_CHARS)}\n… truncated (${text.length - MAX_OUTPUT_CHARS} more characters; narrow the search).`
}
