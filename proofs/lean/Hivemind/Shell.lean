import Hivemind.Str
/-!
# safeEchoCommand: no input string can end the quote or run a command

Source: `src/hooks/shared/safe-echo.ts`

```ts
export function safeEchoCommand(body: string): string {
  const escaped = body.replace(/'/g, `'\\''`);
  return `printf '%s\\n' '${escaped}'`;
}
```

Property, in plain words: for every string `body`, a POSIX shell reads the
command as exactly three words, `printf`, `%s\n` and `body`, with every
character literal: no operator (`;` `|` `&` `<` `>` `(` `)` newline), no
expansion (`$`, backquote, glob, `~`), no comment, and no open quote.
-/
namespace Hivemind.Shell

/-- The model of `body.replace(/'/g, "'\\''")`. -/
def escQ : JStr → JStr
  | [] => []
  | c :: cs => if c = 39 then 39 :: 92 :: 39 :: 39 :: escQ cs else c :: escQ cs

/-- The model of `safeEchoCommand`. -/
def safeEcho (body : JStr) : JStr :=
  s "printf '%s\\n' '" ++ escQ body ++ s "'"

/-! ## A POSIX shell word lexer

The model follows POSIX `Shell Command Language` 2.3 (token recognition) and
2.2 (quoting). A word carries `lit = true` when nothing in it is subject to
expansion. A construct that the model does not interpret (a double quote, a
backslash at the end of input, an unterminated single quote) makes the lexer
return `none`: the theorem below shows that `safeEcho` output never reaches
one. -/

inductive Tok where
  | word (chars : JStr) (lit : Bool)
  | op (c : Nat)
  deriving DecidableEq, Repr

def isBlank (c : Nat) : Bool := c == 32 || c == 9
/-- Newline, `;` `&` `|` `<` `>` `(` `)`: they end a word and start an operator. -/
def isOp (c : Nat) : Bool := c == 10 || c == 59 || c == 38 || c == 124 || c == 60 || c == 62 || c == 40 || c == 41
/-- `$` and backquote start an expansion; `*` `?` `[` are glob characters. -/
def isExpansion (c : Nat) : Bool := c == 36 || c == 96 || c == 42 || c == 63 || c == 91

/-- The word in progress: characters in reverse order, and its literal flag. -/
abbrev Cur := Option (JStr × Bool)

def addc (cur : Cur) (c : Nat) (lit : Bool) : Cur :=
  match cur with
  | none => some ([c], lit)
  | some (w, l) => some (c :: w, l && lit)

def flush (acc : List Tok) (cur : Cur) : List Tok :=
  match cur with
  | none => acc
  | some (w, l) => Tok.word w.reverse l :: acc

/-- `q = false`: unquoted; `q = true`: inside single quotes. -/
def lex (q : Bool) (acc : List Tok) (cur : Cur) : JStr → Option (List Tok)
  | [] => if q then none else some (flush acc cur).reverse
  | c :: cs =>
    if q then
      if c = 39 then lex false acc (some (cur.getD ([], true))) cs
      else lex true acc (some ((cur.getD ([], true)).1 |> (c :: ·), (cur.getD ([], true)).2)) cs
    else if c = 39 then lex true acc (some (cur.getD ([], true))) cs
    else if c = 34 then none
    else if c = 92 then
      match cs with
      | [] => none
      | d :: ds => if d = 10 then lex false acc cur ds else lex false acc (addc cur d true) ds
    else if isBlank c then lex false (flush acc cur) none cs
    else if isOp c then lex false (Tok.op c :: flush acc cur) none cs
    else if c = 35 && cur.isNone then lex false (Tok.op 35 :: acc) none cs  -- a comment starts
    else if c = 126 && cur.isNone then lex false acc (addc cur c false) cs  -- tilde expansion
    else lex false acc (addc cur c (!isExpansion c)) cs

def shellWords (cmd : JStr) : Option (List Tok) := lex false [] none cmd

/-! ## The proof -/

theorem lex_escQ (acc : List Tok) (w : JStr) (l : Bool) (body rest : JStr) :
    lex true acc (some (w, l)) (escQ body ++ 39 :: rest) =
      lex false acc (some (body.reverse ++ w, l)) rest := by
  induction body generalizing w l with
  | nil => rw [escQ, List.nil_append, lex.eq_def]; simp
  | cons c cs ih =>
    by_cases hc : c = 39
    · subst hc
      simp only [escQ, ite_true, List.cons_append]
      rw [lex.eq_def]; simp
      rw [lex.eq_def]; simp [addc]
      rw [lex.eq_def]; simp [ih]
    · rw [escQ, ite_eq_right_of_eq_false _ _ (by simp [hc])]
      simp only [List.cons_append]
      rw [lex.eq_def]; simp [hc, ih]

theorem safeEcho_words (body : JStr) :
    shellWords (safeEcho body) =
      some [Tok.word (s "printf") true, Tok.word (s "%s\\n") true, Tok.word body true] := by
  have h1 : s "printf '%s\\n' '" = [112,114,105,110,116,102,32,39,37,115,92,110,39,32,39] := by rfl
  have h2 : s "'" = [39] := by rfl
  have h3 : s "printf" = [112,114,105,110,116,102] := by rfl
  have h4 : s "%s\\n" = [37,115,92,110] := by rfl
  simp only [shellWords, safeEcho, h1, h2, h3, h4, List.cons_append, List.nil_append]
  iterate 15 (rw [lex.eq_def]; simp [addc, flush, isBlank, isOp, isExpansion])
  rw [lex_escQ]
  rw [lex.eq_def]; simp [flush]

/-- `printf '%s\n' x` writes `x` and a newline: `%s` never reads escapes in
its argument (only `%b` does). -/
def printfOut (args : List JStr) : Option JStr :=
  match args with
  | [f, x] => if f = s "%s\\n" then some (x ++ [10]) else none
  | _ => none

/-- The command prints exactly `body` and a newline. -/
theorem safeEcho_prints (body : JStr) :
    (match shellWords (safeEcho body) with
     | some [Tok.word p true, Tok.word f true, Tok.word x true] =>
        if p = s "printf" then printfOut [f, x] else none
     | _ => none) = some (body ++ [10]) := by
  rw [safeEcho_words]; simp [printfOut]

end Hivemind.Shell
