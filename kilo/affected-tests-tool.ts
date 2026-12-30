/**
 * Kilo plugin exposing the `affected_tests` tool. It only selects tests (read-only, via ../affected-tests.mjs);
 * it never runs them. The agent runs the `runs` entries it returns.
 * Load it with the `plugin` entry of the Kilo config; restart the client after adding it.
 */
import type { Plugin } from "@kilocode/plugin"
import { tool } from "@kilocode/plugin"
import { spawn } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "affected-tests.mjs")

function runScript(args: string[], cwd: string, abort: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd, signal: abort, windowsHide: true })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d) => (stdout += d))
    child.stderr.on("data", (d) => (stderr += d))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })
}

export const AffectedTests: Plugin = async () => ({
  tool: {
    affected_tests: tool({
      description:
        "Select the tests affected by changed files in the current repository (read-only; never runs tests). " +
        "Returns JSON { changed, selected, unmatched, ignored, runs, warnings }. A non-empty `unmatched` means a changed " +
        "source file reached no test: add a test or a map edge in .agents/affected-tests.json. " +
        "Then run the returned `runs` commands.",
      args: {
        files: tool.schema.array(tool.schema.string()).optional().describe("Explicit repo-relative files; omit to use the git diff"),
        base: tool.schema.string().optional().describe("Git ref to diff against; default is the merge base with origin/main"),
        staged: tool.schema.boolean().optional().describe("Use staged changes only"),
        cgc: tool.schema.boolean().optional().describe("Also add test callers found through the code graph (best effort)"),
      },
      async execute(args, ctx) {
        const argv = ["--json", "--repo", ctx.directory]
        if (args.files?.length) argv.push("--files", ...args.files)
        else if (args.staged) argv.push("--staged")
        else if (args.base) argv.push("--base", args.base)
        if (args.cgc) argv.push("--cgc")
        const r = await runScript(argv, ctx.directory, ctx.abort)
        if (r.code === 2 || !r.stdout.trim()) return `affected_tests failed (exit ${r.code}): ${r.stderr.trim() || "no output"}`
        return { title: r.code === 1 ? "unmatched changes" : "ok", output: r.stdout, metadata: { exitCode: r.code } }
      },
    }),
  },
})

export default { id: "affected-tests", server: AffectedTests }
