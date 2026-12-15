# Proofs of the security boundary

Org members write text into shared tables (memory, docs, sessions, skills,
graphs). Hivemind turns that text into shell commands, SQL, SKILL.md headers
and file paths on another member's machine. The pure functions at that
boundary are proved here in Lean 4. The method follows the open parts of
Meta's code-proof work (Leanified Hoare Logic and ProofCert): a Lean model of
each function, its property in Lean, a kernel-checked proof, and a
conformance check that ties the model to the real TypeScript.

## What is proved

Each property is stated here in plain words. The Lean file holds the exact
statement.

| Function | Property | Lean |
|---|---|---|
| `safeEchoCommand` (`src/hooks/shared/safe-echo.ts`), used by the Claude, Cursor and Codex hooks | For every string `body`, a POSIX shell reads the command as exactly three literal words, `printf`, `%s\n` and `body`: no operator, no expansion, no comment, no open quote. The command prints `body` and a newline. | `Shell.safeEcho_words`, `Shell.safeEcho_prints` |
| `sqlStr` (`src/utils/sql.ts`) | For every string, in both PostgreSQL quoting modes (standard `'...'`, and backslash: `E'...'` or `standard_conforming_strings = off`), the quoted literal ends exactly at its closing quote, so no value can add SQL. In backslash mode the value is the input without control characters. | `Sql.sqlStr_backslash_mode`, `Sql.sqlStr_standard_mode` |
| `sqlLike` | In standard mode the literal ends at its quote and, as a `LIKE ... ESCAPE '\'` pattern, matches only the input text: no live `%` or `_`. | `Sql.sqlLike_standard_mode` |
| `sqlIdent` | It returns only non-empty names of `[A-Za-z0-9_]`, so `"name"` cannot end its quotes. | `Sql.sqlIdent_chars`, `Sql.identChar_not_quote` |
| `x.replace(/'/g, "''")` (JSONB payloads and summaries in the hooks) | Safe in standard mode. In backslash mode the input `\';--` ends the literal early (a proved counterexample). Every current use is a plain `'...'` literal, so this rests on `standard_conforming_strings = on`. | `Sql.quoteOnly_standard_mode`, `Sql.quoteOnly_backslash_mode_breaks` |
| `isSafeRepoRelPath` (`src/utils/repo-path.ts`), used by every docs read of a graph `source_file` | If it accepts `rel`, normalising `root/rel` keeps the whole root and adds at least one name, with `/` (POSIX) or `/` and `\` (Windows) as separators: the path is strictly inside the root. | `RepoPath.safe_inside_posix`, `RepoPath.safe_inside_windows` |
| `renderFrontmatter` (`src/skillify/skill-writer.ts`) | For every frontmatter, the header splits on `\n`/`\r` into exactly the expected lines, in order, each starting with its own key. A plain value holds no line terminator of any kind (LF, CR, NEL, U+2028, U+2029). A quoted value is one complete JSON string that closes at the end of its line. | `Frontmatter.render_lines`, `Frontmatter.oneLine_noLineTerm`, `Frontmatter.json_noBreak`, `Frontmatter.json_closed` |

## Why the models can be trusted

A proof is about the Lean model. Three checks tie it to the code:

1. **Conformance** (`conformance/run.ts`). The real TypeScript functions and
   the compiled Lean models (`lean/Conform.lean`) run on the same inputs, and
   every output must be equal, code unit for code unit. The inputs are fixed
   edge cases, seeded random strings over an alphabet that holds every
   character the properties treat specially (quotes, backslash, controls,
   NEL, U+2028/9, lone surrogates, `/`, `.`, `:`, `%`, `_`), and mutations of
   the edge cases. CI runs about 33,000 cases with a new seed each run; the
   seed is printed so a failure can be replayed with `--seed`.
2. **Mutation** (`mutation/run.ts`, `mutation/mutants.json`). Each mutant
   seeds one real bug (for example `\'` instead of `'\''`, a dropped `..`
   check, an unfolded U+2028). The TypeScript mutant must fail conformance,
   and the same bug in the Lean model must break a proof. All 30 are killed.
3. **Audit** (`check.sh`, `lean/Audit.lean`). No `sorry`, `admit`, new axiom,
   `native_decide` or `extern`; every main theorem uses only `propext`,
   `Classical.choice` and `Quot.sound`.

## Assumptions (what is NOT covered)

- **The shell** is POSIX `sh`/`bash`/`zsh` without `RC_QUOTES`, with `printf`
  not redefined by an alias or function. The lexer model covers quoting and
  token recognition (POSIX 2.2, 2.3); a NUL in the body is not modelled (a
  shell argument cannot hold one).
- **PostgreSQL** reads literals as modelled in `Sql.lean`. String-constant
  continuation (`'a'` newline `'b'`) is excluded by the theorems' condition
  that the text after the literal does not start with `'`.
- **YAML**: the header property is about lines and keys. How a YAML parser
  types an unquoted value (for example `{a: 1}` as a map under `name`) is not
  covered; it cannot add a top-level key.
- **Paths**: normalisation is modelled on segments. Symlinks inside the root,
  Windows device names (`CON`) and NTFS streams (`a:b`) are not covered.
- **`composeDescription`** is not modelled; the header theorems hold for every
  string it returns.
- **Conformance is testing, not proof**: the model-to-code link is as strong as
  the inputs. Mutation testing measures that strength.
- **Not yet proved**: `localDocPath` (docs pull) and `trustedSessionPath`
  (summary workers) are being changed in open PRs and are next.

## Run

```bash
npm ci
curl -sSfL https://raw.githubusercontent.com/leanprover/elan/master/elan-init.sh | bash -s -- -y --default-toolchain "$(cat proofs/lean/lean-toolchain)"
bash proofs/check.sh            # build, audit, conformance (3000 cases a function)
npx tsx proofs/mutation/run.ts  # every mutant must be killed
```

## Changing a proven function

Change the TypeScript, then the Lean model next to it, then the proof. If the
property no longer holds, the proof fails: that is the point. CI (`Proofs`
workflow, job `proofs`) runs all three checks on each pull request.

The workflow is kept at `proofs/ci/proofs.yml` until a maintainer copies it
to `.github/workflows/proofs.yml` (an app token cannot push workflow files).
Then make `proofs` a required check on `main`.
