import Hivemind
/-!
The Lean models as one executable, for the conformance check
(`proofs/conformance/run.ts`). Each input line is a function name and its
arguments, separated by tabs; an argument is a comma list of UTF-16 code
units (empty for the empty string) or `~` for `undefined`. Each output line
is the result in the same form, `~` for null / a thrown error, or
`true`/`false`.
-/
open Hivemind

def parseStr (f : String) : JStr :=
  if f.isEmpty then [] else (f.splitOn ",").map String.toNat!

def parseOpt (f : String) : Option JStr := if f == "~" then none else some (parseStr f)

def showStr (x : JStr) : String := ",".intercalate (x.map toString)

def showOpt : Option JStr → String
  | none => "~"
  | some x => showStr x

def run (fn : String) (a : Array String) : String :=
  let g (i : Nat) : JStr := parseStr (a.getD i "")
  match fn with
  | "safeEcho" => showStr (Shell.safeEcho (g 0))
  | "sqlStr" => showStr (Sql.sqlStr (g 0))
  | "sqlLike" => showStr (Sql.sqlLike (g 0))
  | "sqlIdent" => showOpt (Sql.sqlIdent (g 0))
  | "quoteOnly" => showStr (Sql.quoteOnly (g 0))
  | "isSafeRepoRelPath" => toString (RepoPath.isSafe (g 0))
  | "oneLine" => showStr (Frontmatter.oneLine (g 0))
  | "jsonStringify" => showStr (Frontmatter.json (g 0))
  | "renderFrontmatter" =>
    -- name desc trigger author version agent createdAt updatedAt nS s.. nC c..
    let nS := (a.getD 8 "0").toNat!
    let ss := (List.range nS).map fun i => g (9 + i)
    let nC := (a.getD (9 + nS) "0").toNat!
    let cs := (List.range nC).map fun i => g (10 + nS + i)
    showStr (Frontmatter.render {
      name := g 0, desc := g 1, trigger := parseOpt (a.getD 2 "~"), author := parseOpt (a.getD 3 "~"),
      sessions := ss, contributors := cs, version := g 4, agent := g 5, createdAt := g 6, updatedAt := g 7 })
  | _ => "ERROR unknown function " ++ fn

partial def loop (stdin : IO.FS.Stream) (stdout : IO.FS.Stream) : IO Unit := do
  let line ← stdin.getLine
  if line.isEmpty then return
  let parts := (String.ofList (line.toList.filter (· != (Char.ofNat 10)))).splitOn "\t"
  match parts with
  | fn :: args => stdout.putStrLn (run fn args.toArray)
  | [] => stdout.putStrLn "ERROR empty"
  loop stdin stdout

def main : IO Unit := do
  loop (← IO.getStdin) (← IO.getStdout)
