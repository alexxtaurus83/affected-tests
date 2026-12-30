# affected-tests

You changed three files. Which tests have to run? This script reads the changes from Git, follows the references between the projects and prints the tests, with a ready command. It works for Unity, .NET, JavaScript and TypeScript.

One file, no dependencies, only [Node.js](https://nodejs.org/) 22 or newer. I use it so that AI agents run the 20 tests that matter and not all 2,100, but it is just as handy for people and build servers.

The best part is the error: **if a changed code file leads to no test, the script exits with 1.** Untested code cannot slip by quietly.

## Start

1. Copy `affected-tests.mjs` anywhere, or clone the repository.
2. In your project create `.agents/affected-tests.json`. Take one of the [examples](examples): [Unity](examples/unity.json), [.NET](examples/dotnet.json), [JavaScript](examples/javascript.json).
3. Run it in the root of the project:

```shell
node affected-tests.mjs
```

```text
changed 1, selected 1, unmatched 0, ignored 0 (12 ms)
  tests/Lib.Tests/Lib.Tests.csproj :: Lib.Tests.CalcTests  <- src/Lib/Calc.cs
  run: dotnet test tests/Lib.Tests/Lib.Tests.csproj --filter FullyQualifiedName~Lib.Tests.CalcTests
```

| Option | Meaning |
|---|---|
| none | Everything that differs from the merge base with `origin/main` or `origin/master`, and new files |
| `--base <ref>` | Compare with another commit or branch |
| `--staged` | Only what is staged for the commit |
| `--files a b` | These files, without Git |
| `--run` | Run the tests too |
| `--json` | Output for scripts and agents |
| `--allow-unmatched` | With `--run`: run even if a file has no test |
| `--repo <path>` | Another project folder |
| `--cgc` | Also ask [CodeGraphContext](https://github.com/CodeGraphContext/CodeGraphContext) for callers, if it is installed |

| Exit code | Meaning |
|---|---|
| 0 | Every changed code file has a test |
| 1 | A changed code file has no test, or a test failed with `--run` |
| 2 | A mistake in the command or in the settings |

## How it chooses

For C#:

1. Find the project the file belongs to (`.csproj`, or `.asmdef` in Unity).
2. Follow the references backwards, to everything that depends on this project, until the test projects.
3. Among those tests keep the ones that mention a type from the changed file.
4. If no test mentions it, take the whole test project.

For JavaScript and TypeScript it follows the `import` lines backwards from the changed file to the test files.

Code does not mention a font or a data file. For them there is `map`, a list written by hand:

```json
"map": {
  "Assets/Fonts/**": ["Game.Tests.FontCoverageTests"],
  "scripts/*.py": ["cmd: python -m unittest"]
}
```

## Settings

| Key | Meaning |
|---|---|
| `providers` | How to look: `unity-asmdef`, `dotnet-csproj`, `js-imports`, `map`. Several can work together |
| `sources` | Your code. A changed file from here must reach a test |
| `tests` | Your test files |
| `ignore` | Files that never need a test |
| `map` | File pattern → tests. A target with `cmd: ` in front is a complete command |
| `run` | How to start the tests: `command`, `args`, `assemblyArgs` (for a whole test project), `join`, `prefix`, `separate` |

[affected-tests.schema.json](affected-tests.schema.json) describes every key.

## What it cannot do

The script reads names; it does not run the code. A test that reaches your class only through reflection or a scene is not found, and needs a line in `map`. A common name can select a few tests too many. Before a release, run everything.

## For Kilo Code

[kilo/affected-tests-tool.ts](kilo/affected-tests-tool.ts) gives agents in [Kilo Code](https://kilo.ai/) a tool called `affected_tests`. Run `npm install` in `kilo/` and add the file to `plugin` in the Kilo settings.

## Tests

```shell
npm test
```

## Thanks

The idea comes from [genex-desktop](https://github.com/genex-games/genex-desktop). The code is my own.

[MIT](LICENSE)
